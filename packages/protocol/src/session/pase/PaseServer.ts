/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Mark } from "#common/Mark.js";
import type { SessionManager } from "#session/SessionManager.js";
import {
    asError,
    Bytes,
    causedBy,
    type Channel,
    ClosedError,
    type Crypto,
    Diagnostic,
    Logger,
    Observable,
    type PbkdfParameters,
    Seconds,
    Spake2p,
    Time,
    TimeoutError,
    type Timer,
    UnexpectedDataError,
} from "@matter/general";
import { NodeId, SECURE_CHANNEL_PROTOCOL_ID, SecureChannelStatusCode } from "@matter/types";
import type { MessageExchange } from "../../protocol/MessageExchange.js";
import type { ProtocolHandler } from "../../protocol/ProtocolHandler.js";
import { ChannelStatusResponseError } from "../../securechannel/SecureChannelMessenger.js";
import { DEFAULT_PASSCODE_ID, PaseServerMessenger, SPAKE_CONTEXT } from "./PaseMessenger.js";

const logger = Logger.get("PaseServer");

const PASE_PAIRING_TIMEOUT = Seconds(60);

export class PaseServer implements ProtocolHandler {
    readonly id = SECURE_CHANNEL_PROTOCOL_ID;
    readonly requiresSecureSession = false;

    /**
     * Emits after a pairing request failed before it established a session, once its exchange is cleaned up.  Such a
     * pairing is a failed commissioning attempt.  A pairing that fails after it established the session does not
     * emit, as the fail-safe of that session decides the attempt.
     */
    readonly pairingFailed = Observable<[error: Error]>();

    #pairingTimer?: Timer;
    #pairingMessenger?: PaseServerMessenger;
    #sessionEstablished = false;
    #closed = false;

    static async fromPin(sessions: SessionManager, setupPinCode: number, pbkdfParameters: PbkdfParameters) {
        const { w0, L } = await Spake2p.computeW0L(sessions.crypto, pbkdfParameters, setupPinCode);
        return new PaseServer(sessions, w0, L, pbkdfParameters);
    }

    static fromVerificationValue(
        sessions: SessionManager,
        verificationValue: Bytes,
        pbkdfParameters?: PbkdfParameters,
    ) {
        const verificationData = Bytes.of(verificationValue);
        const w0 = Bytes.asBigInt(verificationData.slice(0, 32));
        const L = verificationData.slice(32, 32 + 65);
        return new PaseServer(sessions, w0, L, pbkdfParameters);
    }

    constructor(
        private sessions: SessionManager,
        private readonly w0: bigint,
        private readonly L: Bytes,
        private readonly pbkdfParameters?: PbkdfParameters,
    ) {}

    async onNewExchange(exchange: MessageExchange) {
        if (this.#closed) {
            logger.warn("Received new exchange but server is closed, ignoring exchange");
            return;
        }

        // When a Commissioner is either in the process of establishing a PASE session with the Commissionee or has
        // successfully established a session, the Commissionee SHALL NOT accept any more requests for new PASE
        // sessions until session establishment fails or the successfully established PASE session is terminated on
        // the commissioning channel.
        const paseSession = this.sessions.getPaseSession();
        if (paseSession !== undefined && !paseSession.isClosing) {
            logger.info("Pairing already in progress (PASE session exists), ignoring new exchange");
        } else if (this.#pairingTimer?.isRunning) {
            logger.info("Pairing already in progress (PASE establishment timer running), ignoring new exchange");
        } else if (this.#pairingMessenger !== undefined) {
            logger.info("Already handling a pairing request, ignoring new exchange.");
        } else {
            const messenger = new PaseServerMessenger(exchange);
            let failure: Error | undefined;
            this.#sessionEstablished = false;
            // All checks done, we handle the pairing request
            try {
                this.#pairingMessenger = messenger;
                // Ok new pairing try, handle it
                await this.handlePairingRequest(this.sessions.crypto, messenger.channel.transportChannel);
            } catch (error) {
                failure = asError(error);
                logger.info("PASE pairing failed:", this.#pairingMessenger?.exchange.diagnostics, failure);

                // If we received a ChannelStatusResponseError we do not need to send one back, so just cancel pairing
                const sendError = !causedBy(error, ChannelStatusResponseError);
                await this.cancelPairing(messenger, sendError);
            } finally {
                this.#pairingTimer?.stop();
                this.#pairingTimer = undefined;
                this.#pairingMessenger = undefined;
                // Detach and Destroy the unsecure session used to establish the Pase session
                await exchange.session.detachChannel()?.release();
                await exchange.session.initiateClose();
            }

            if (failure !== undefined && !this.#sessionEstablished) {
                this.pairingFailed.emit(failure);
            }
        }
    }

    private async handlePairingRequest(crypto: Crypto, channel: Channel<Bytes>) {
        const messenger = this.#pairingMessenger!;

        logger.info("Received pairing request", Mark.INBOUND, Diagnostic.via(messenger.channelName));

        this.#pairingTimer = Time.getTimer("PASE pairing timeout", PASE_PAIRING_TIMEOUT, () =>
            messenger
                .close(new TimeoutError("PASE pairing timed out"))
                .catch(error =>
                    logger.warn(
                        "Error cancelling PASE pairing after timeout:",
                        Diagnostic.errorMessage(asError(error)),
                    ),
                ),
        ).start();

        // Read pbkdfRequest and send pbkdfResponse
        const {
            requestPayload,
            request: {
                initiatorRandom,
                initiatorSessionParams,
                passcodeId,
                hasPbkdfParameters,
                initiatorSessionId: peerSessionId,
            },
        } = await messenger.readPbkdfParamRequest();
        if (passcodeId !== DEFAULT_PASSCODE_ID) {
            throw new UnexpectedDataError(`Unsupported passcode ID ${passcodeId}.`);
        }

        const responderSessionId = await this.sessions.getNextAvailableSessionId(); // Responder Session Id
        const responderRandom = crypto.randomBytes(32);

        const responderSessionParams = this.sessions.sessionParameters;

        // Update the session timing parameters with the just received ones to optimize the session establishment
        if (initiatorSessionParams !== undefined) {
            messenger.channel.session.timingParameters = initiatorSessionParams;
        }

        const responsePayload = await messenger.sendPbkdfParamResponse({
            initiatorRandom,
            responderRandom,
            responderSessionId,
            pbkdfParameters: hasPbkdfParameters ? undefined : this.pbkdfParameters,
            responderSessionParams,
        });

        // Process pake1 and send pake2
        const spake2p = Spake2p.create(
            crypto,
            await crypto.computeHash([SPAKE_CONTEXT, requestPayload, responsePayload]),
            this.w0,
        );
        const { x: X } = await messenger.readPasePake1();
        const Y = spake2p.computeY();
        const { Ke, hAY, hBX } = await spake2p.computeSecretAndVerifiersFromX(this.L, X, Y);
        await messenger.sendPasePake2({ y: Y, verifier: hBX });

        // Read and process pake3
        const { verifier } = await messenger.readPasePake3();
        if (!Bytes.areEqual(verifier, hAY)) {
            throw new UnexpectedDataError("Received incorrect key confirmation from the initiator.");
        }

        // All good! Creating the secure PASE session
        const session = await this.sessions.createSecureSession({
            channel,
            id: responderSessionId,
            fabric: undefined,
            peerNodeId: NodeId.UNSPECIFIED_NODE_ID,
            peerSessionId,
            sharedSecret: Ke,
            salt: new Uint8Array(0),
            isInitiator: false,
            isResumption: false,
            reportedSessionParameters: initiatorSessionParams,
        });
        this.#sessionEstablished = true;
        logger.info(
            session.via,
            "New session with",
            Diagnostic.strong(messenger.channelName),
            messenger.exchange.diagnostics,
        );

        await messenger.sendSuccess();
        await messenger.close();
    }

    async cancelPairing(messenger: PaseServerMessenger, sendError = true) {
        // Skip the error report when a sent message is still unacked: the peer never acknowledged our prior message,
        // so the send would only fail with a flow error.
        if (sendError && !messenger.exchange.hasUnackedMessage) {
            try {
                await messenger.sendError(SecureChannelStatusCode.InvalidParam);
            } catch (error) {
                logger.info(
                    "Could not send pairing-cancellation status report to peer:",
                    Diagnostic.errorMessage(asError(error)),
                );
            }
        }
        await messenger.close();
    }

    async close() {
        this.#closed = true;
        await this.#pairingMessenger?.close(new ClosedError("PASE server closed"));
    }
}
