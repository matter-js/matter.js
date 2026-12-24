/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Noc } from "#certificate/kinds/Noc.js";
import { Mark } from "#common/Mark.js";
import { PeerUnresponsiveError, TransientPeerCommunicationError } from "#peer/PeerCommunicationError.js";
import { NodeSession } from "#session/NodeSession.js";
import type { SessionParametersWithDurations } from "#session/pase/PaseMessages.js";
import { type ResumptionRecord, type SessionManager, ShutdownError } from "#session/SessionManager.js";
import {
    asError,
    Bytes,
    causedBy,
    type Channel,
    type Crypto,
    CryptoDecryptError,
    Diagnostic,
    EcdsaSignature,
    Logger,
    PublicKey,
    UnexpectedDataError,
} from "@matter/general";
import { SECURE_CHANNEL_PROTOCOL_ID, SecureChannelStatusCode } from "@matter/types";
import { type FabricManager, FabricNotFoundError } from "../../fabric/FabricManager.js";
import { SessionClosedError } from "../../protocol/errors.js";
import type { MessageExchange } from "../../protocol/MessageExchange.js";
import type { ProtocolHandler } from "../../protocol/ProtocolHandler.js";
import { ChannelStatusResponseError } from "../../securechannel/SecureChannelMessenger.js";
import {
    type CaseSigma1,
    KDFSR1_KEY_INFO,
    KDFSR2_INFO,
    KDFSR2_KEY_INFO,
    KDFSR3_INFO,
    RESUME1_MIC_NONCE,
    RESUME2_MIC_NONCE,
    TBE_DATA2_NONCE,
    TBE_DATA3_NONCE,
    TlvEncryptedDataSigma2,
    TlvEncryptedDataSigma3,
    TlvSignedData,
} from "./CaseMessages.js";
import { CaseServerMessenger } from "./CaseMessenger.js";

const logger = Logger.get("CaseServer");

export class CaseServer implements ProtocolHandler {
    readonly id = SECURE_CHANNEL_PROTOCOL_ID;
    readonly requiresSecureSession = false;

    #sessions: SessionManager;
    #fabrics: FabricManager;

    constructor(sessions: SessionManager, fabrics: FabricManager) {
        this.#sessions = sessions;
        this.#fabrics = fabrics;
    }

    async onNewExchange(exchange: MessageExchange) {
        const messenger = new CaseServerMessenger(exchange);
        try {
            await this.#handleSigma1(messenger);
        } catch (e) {
            const error = asError(e);

            if (
                causedBy(
                    error,
                    FabricNotFoundError,
                    ChannelStatusResponseError,
                    TransientPeerCommunicationError,
                    ShutdownError,
                    SessionClosedError,
                )
            ) {
                logger.info(messenger.via, "Error establishing CASE session:", Diagnostic.errorMessage(error));
            } else {
                logger.warn(messenger.via, "Error establishing CASE session:", error);
            }

            // Skip the error report when the exchange is closing or a sent message is still unacked: in either case
            // the send cannot reach the peer and would only fail with a flow error.
            if (exchange.considerClosed || exchange.hasUnackedMessage) {
                return;
            }

            if (causedBy(error, FabricNotFoundError)) {
                await messenger.sendError(SecureChannelStatusCode.NoSharedTrustRoots);
            }
            // If we received a ChannelStatusResponseError we do not need to send one back, so just cancel pairing
            else if (!causedBy(error, ChannelStatusResponseError, PeerUnresponsiveError)) {
                await messenger.sendError(SecureChannelStatusCode.InvalidParam);
            }
        } finally {
            // Destroy the unsecure session used to establish the secure Case session
            await exchange.session.detachChannel()?.release();
            await exchange.session.initiateClose();
        }
    }

    async #handleSigma1(messenger: CaseServerMessenger) {
        logger.info(messenger.via, "Pairing request", Mark.INBOUND, Diagnostic.via(messenger.channelName));

        // Initialize context with information from a peer
        const { sigma1Bytes, sigma1 } = await messenger.readSigma1();

        // Spec §4.14.2.3.4 step 1: resumptionID and initiatorResumeMIC are present together or not at all
        if ((sigma1.resumptionId === undefined) !== (sigma1.initiatorResumeMic === undefined)) {
            throw new UnexpectedDataError("Sigma1 must carry both resumptionId and initiatorResumeMic or neither.");
        }

        const resumptionRecord =
            sigma1.resumptionId !== undefined && sigma1.initiatorResumeMic !== undefined
                ? this.#sessions.findResumptionRecordById(sigma1.resumptionId)
                : undefined;

        const context = new Sigma1Context(this.#fabrics.crypto, messenger, sigma1Bytes, sigma1, resumptionRecord);

        // Attempt resumption
        if (await this.#resume(context, messenger.channel.transportChannel)) {
            return;
        }

        // Attempt sigma2 negotiation
        if (await this.#generateSigma2(context, messenger.channel.transportChannel)) {
            return;
        }

        logger.info(
            messenger.via,
            "Invalid resumption ID or resume MIC received from",
            messenger.channelName,
            Diagnostic.dict({
                resumptionId: context.peerResumptionId,
                resumeMic: context.peerResumeMic,
            }),
        );

        throw new UnexpectedDataError("Invalid resumption ID or resume MIC.");
    }

    /**
     * Use the initiator's session parameters for the MRP timing of the rest of the handshake.
     *
     * Call this only once Sigma1 names a local fabric or its resume MIC verified, so the error report for a rejected
     * Sigma1 uses the default timing.
     */
    #adoptPeerTimingParameters(cx: Sigma1Context) {
        if (cx.peerSessionParams !== undefined) {
            cx.messenger.channel.session.timingParameters = cx.peerSessionParams;
        }
    }

    async #resume(cx: Sigma1Context, channel: Channel<Bytes>) {
        if (cx.peerResumptionId === undefined || cx.peerResumeMic === undefined || cx.resumptionRecord === undefined) {
            return false;
        }

        const { sharedSecret, fabric, peerNodeId, caseAuthenticatedTags } = cx.resumptionRecord;
        const { crypto } = this.#fabrics;
        const peerResumeKey = await crypto.createHkdfKey(
            sharedSecret,
            Bytes.concat(cx.peerRandom, cx.peerResumptionId),
            KDFSR1_KEY_INFO,
        );

        try {
            crypto.decrypt(peerResumeKey, cx.peerResumeMic, RESUME1_MIC_NONCE);
        } catch (e) {
            CryptoDecryptError.accept(e);

            // Clear resumption and initiate negotiate new connection
            cx.peerResumptionId = cx.peerResumeMic = undefined;

            return false;
        }

        this.#adoptPeerTimingParameters(cx);

        // Create a secure session
        const responderSessionId = await this.#sessions.getNextAvailableSessionId();
        const secureSessionSalt = Bytes.concat(cx.peerRandom, cx.peerResumptionId);
        const secureSession = await this.#sessions.createSecureSession({
            channel,
            id: responderSessionId,
            fabric,
            peerNodeId,
            peerSessionId: cx.peerSessionId,
            sharedSecret,
            salt: secureSessionSalt,
            isInitiator: false,
            isResumption: true,
            reportedSessionParameters: cx.peerSessionParams,
            caseAuthenticatedTags,
            establishing: true,
        });

        try {
            const resumeSalt = Bytes.concat(cx.peerRandom, cx.localResumptionId);
            const resumeKey = await crypto.createHkdfKey(sharedSecret, resumeSalt, KDFSR2_KEY_INFO);
            const resumeMic = crypto.encrypt(resumeKey, new Uint8Array(0), RESUME2_MIC_NONCE);
            const responderSessionParams = this.#sessions.sessionParameters;
            await cx.messenger.sendSigma2Resume({
                resumptionId: cx.localResumptionId,
                resumeMic,
                responderSessionId,
                responderSessionParams,
            });

            // The responder of a resumption has an established session only once the peer's SigmaFinished arrives
            await cx.messenger.waitForSuccess({ description: "Sigma2Resume-Success" });
            completeEstablishmentOf(secureSession);
        } catch (error) {
            // Force close: the peer may not hold the session keys, so a CloseSession would only wait for its MRP window
            await secureSession.initiateForceClose({ cause: asError(error) });
            throw error;
        }
        NodeSession.logNew(logger, "Resumed", secureSession, cx.messenger, fabric, peerNodeId);

        cx.resumptionRecord.resumptionId = cx.localResumptionId;

        await cx.messenger.close();
        await this.#sessions.saveResumptionRecord(cx.resumptionRecord);

        return true;
    }

    async #generateSigma2(cx: Sigma1Context, channel: Channel<Bytes>) {
        if (
            // No resumption attempted is OK
            !(cx.peerResumptionId === undefined && cx.peerResumeMic === undefined) &&
            // Resumption attempted with no record on our side is OK
            !(cx.peerResumptionId !== undefined && cx.peerResumeMic !== undefined && cx.resumptionRecord === undefined)
        ) {
            return false;
        }

        // Generate pairing info
        const { crypto } = this.#fabrics;
        const responderRandom = crypto.randomBytes(32);

        // TODO: Pass through a group id?
        const fabric = await this.#fabrics.findFabricFromDestinationId(cx.destinationId, cx.peerRandom);
        this.#adoptPeerTimingParameters(cx);
        const { operationalCert: nodeOpCert, intermediateCACert, operationalIdentityProtectionKey } = fabric;
        const key = await crypto.createKeyPair();
        const responderEcdhPublicKey = key.publicBits;
        const sharedSecret = await crypto.generateDhSecret(key, PublicKey(cx.peerEcdhPublicKey));

        const sigma2Salt = Bytes.concat(
            operationalIdentityProtectionKey,
            responderRandom,
            responderEcdhPublicKey,
            await crypto.computeHash(cx.bytes),
        );
        const sigma2Key = await crypto.createHkdfKey(sharedSecret, sigma2Salt, KDFSR2_INFO);
        const signatureData = TlvSignedData.encode({
            responderNoc: nodeOpCert,
            responderIcac: intermediateCACert,
            responderPublicKey: responderEcdhPublicKey,
            initiatorPublicKey: cx.peerEcdhPublicKey,
        });
        const signature = await fabric.sign(signatureData);
        const encryptedData = TlvEncryptedDataSigma2.encode({
            responderNoc: nodeOpCert,
            responderIcac: intermediateCACert,
            signature: signature.bytes,
            resumptionId: cx.localResumptionId,
        });
        const encrypted = crypto.encrypt(sigma2Key, encryptedData, TBE_DATA2_NONCE);
        const responderSessionId = await this.#sessions.getNextAvailableSessionId();
        const sigma2Bytes = await cx.messenger.sendSigma2({
            responderRandom,
            responderSessionId,
            responderEcdhPublicKey,
            encrypted,
            responderSessionParams: this.#sessions.sessionParameters, // responder session parameters
        });

        // Read and process sigma 3
        const {
            sigma3Bytes,
            sigma3: { encrypted: peerEncrypted },
        } = await cx.messenger.readSigma3();
        const sigma3Salt = Bytes.concat(
            operationalIdentityProtectionKey,
            await crypto.computeHash([cx.bytes, sigma2Bytes]),
        );
        const sigma3Key = await crypto.createHkdfKey(sharedSecret, sigma3Salt, KDFSR3_INFO);
        const peerDecryptedData = crypto.decrypt(sigma3Key, peerEncrypted, TBE_DATA3_NONCE);
        const {
            responderNoc: peerNewOpCert,
            responderIcac: peerIntermediateCACert,
            signature: peerSignature,
        } = TlvEncryptedDataSigma3.decode(peerDecryptedData);

        await fabric.verifyCredentials(peerNewOpCert, peerIntermediateCACert);

        const peerSignatureData = TlvSignedData.encode({
            responderNoc: peerNewOpCert,
            responderIcac: peerIntermediateCACert,
            responderPublicKey: cx.peerEcdhPublicKey,
            initiatorPublicKey: responderEcdhPublicKey,
        });
        const {
            ellipticCurvePublicKey: peerPublicKey,
            subject: { fabricId: peerFabricId, nodeId: peerNodeId, caseAuthenticatedTags },
        } = Noc.fromTlv(peerNewOpCert).cert;

        if (fabric.fabricId !== peerFabricId) {
            throw new UnexpectedDataError(`Fabric ID mismatch: ${fabric.fabricId} !== ${peerFabricId}`);
        }

        await crypto.verifyEcdsa(PublicKey(peerPublicKey), peerSignatureData, new EcdsaSignature(peerSignature));

        // All good! Create a secure session
        const secureSessionSalt = Bytes.concat(
            operationalIdentityProtectionKey,
            await crypto.computeHash([cx.bytes, sigma2Bytes, sigma3Bytes]),
        );
        const secureSession = await this.#sessions.createSecureSession({
            channel,
            id: responderSessionId,
            fabric,
            peerNodeId,
            peerSessionId: cx.peerSessionId,
            sharedSecret,
            salt: secureSessionSalt,
            isInitiator: false,
            isResumption: false,
            reportedSessionParameters: cx.peerSessionParams,
            caseAuthenticatedTags,
            establishing: true,
        });

        // Established once SigmaFinished went out for the first time, as in the CHIP SDK
        try {
            await cx.messenger.sendSuccess(undefined, () => secureSession.completeEstablishment());
        } catch (error) {
            if (secureSession.isEstablishing) {
                await secureSession.initiateForceClose({ cause: asError(error) });
                throw error;
            }
            // Once SigmaFinished went out the initiator may use the session, so a later failure does not close it
            logger.debug(
                cx.messenger.via,
                "Sending SigmaFinished failed after it went out, session stays established:",
                Diagnostic.errorMessage(asError(error)),
            );
        }
        completeEstablishmentOf(secureSession);
        NodeSession.logNew(logger, "New", secureSession, cx.messenger, fabric, peerNodeId);

        const resumptionRecord = {
            peerNodeId,
            fabric,
            sharedSecret,
            resumptionId: cx.localResumptionId,
            sessionParameters: secureSession.parameters,
            caseAuthenticatedTags,
        };

        await cx.messenger.close();
        await this.#sessions.saveResumptionRecord(resumptionRecord);

        return true;
    }

    async close() {
        // Nothing to do
    }
}

/**
 * Complete the establishment of {@link session}.
 *
 * @throws SessionClosedError if the session closed during its handshake
 */
function completeEstablishmentOf(session: NodeSession) {
    if (!session.completeEstablishment()) {
        throw new SessionClosedError(`Session ${session.via} closed before its establishment completed`);
    }
}

class Sigma1Context {
    crypto: Crypto;
    messenger: CaseServerMessenger;
    bytes: Bytes;
    peerSessionId: number;
    peerResumptionId?: Bytes;
    peerResumeMic?: Bytes;
    destinationId: Bytes;
    peerRandom: Bytes;
    peerEcdhPublicKey: Bytes;
    peerSessionParams?: SessionParametersWithDurations;
    resumptionRecord?: ResumptionRecord;

    #localResumptionId?: Bytes;

    constructor(
        crypto: Crypto,
        messenger: CaseServerMessenger,
        bytes: Bytes,
        sigma1: CaseSigma1,
        resumptionRecord?: ResumptionRecord,
    ) {
        this.crypto = crypto;
        this.messenger = messenger;
        this.bytes = bytes;
        this.peerSessionId = sigma1.initiatorSessionId;
        this.peerResumptionId = sigma1.resumptionId;
        this.peerResumeMic = sigma1.initiatorResumeMic;
        this.destinationId = sigma1.destinationId;
        this.peerRandom = sigma1.initiatorRandom;
        this.peerEcdhPublicKey = sigma1.initiatorEcdhPublicKey;
        this.peerSessionParams = sigma1.initiatorSessionParams;
        this.resumptionRecord = resumptionRecord;
    }

    get localResumptionId() {
        return (this.#localResumptionId ??= this.crypto.randomBytes(16));
    }
}
