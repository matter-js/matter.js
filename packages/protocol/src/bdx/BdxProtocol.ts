/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { BdxError, BdxStatusResponseError } from "#bdx/BdxError.js";
import { FileDesignator } from "#bdx/FileDesignator.js";
import { PersistedFileDesignator } from "#bdx/PersistedFileDesignator.js";
import type { ScopedStorage } from "#bdx/ScopedStorage.js";
import { PeerAddress } from "#peer/PeerAddress.js";
import { ExchangeManager } from "#protocol/ExchangeManager.js";
import type { MessageExchange } from "#protocol/MessageExchange.js";
import type { ProtocolHandler } from "#protocol/ProtocolHandler.js";
import { SecureSession } from "#session/SecureSession.js";
import {
    AsyncObservable,
    type Duration,
    type Environment,
    Environmental,
    isDeepEqual,
    Logger,
    MatterError,
    Observable,
} from "@matter/general";
import { BDX_PROTOCOL_ID, BdxMessageType, BdxStatusCode } from "@matter/types";
import type { Message } from "../codec/MessageCodec.js";
import { BdxMessenger } from "./BdxMessenger.js";
import { BdxSession } from "./BdxSession.js";
import type { BdxSessionConfiguration } from "./BdxSessionConfiguration.js";
import { BdxInitMessageSchema } from "./schema/BdxInitMessagesSchema.js";

const logger = Logger.get("BdxProtocol");

interface PeerScope {
    storage: ScopedStorage;
    config?: BdxProtocol.Config;
}

/**
 * BDX protocol handler.
 *
 * One transfer runs per peer and scope. A second Init of that peer for that scope is answered with RESPONDER_BUSY while
 * the first transfer runs.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.22
 */
export class BdxProtocol implements ProtocolHandler {
    readonly id = BDX_PROTOCOL_ID;
    readonly requiresSecureSession = true;
    readonly #activeBdxSessions = new Map<MessageExchange, { session: BdxSession; scope: string }>();
    #peerScopes = new Map<string, PeerScope>();
    #sessionStarted = AsyncObservable<[session: BdxSession, scope: string]>();
    #sessionClosed = Observable<[session: BdxSession, scope: string]>();

    static [Environmental.create](env: Environment) {
        const instance = new BdxProtocol();
        env.get(ExchangeManager).addProtocolHandler(instance);
        env.set(BdxProtocol, instance);
        return instance;
    }

    /**
     * Emits when a responder session starts, before it negotiates the transfer. The transfer waits for all listeners.
     *
     * A listener that throws or rejects cancels the transfer; an open session sends TRANSFER_FAILED_UNKNOWN_ERROR.
     * Listeners after the failing one do not see the session start, but {@link sessionClosed} still emits for it.
     */
    get sessionStarted() {
        return this.#sessionStarted;
    }

    /** Emits for every session that {@link sessionStarted} emitted for, after its exchange is closed. */
    get sessionClosed() {
        return this.#sessionClosed;
    }

    #peerScopeKey(peer: PeerAddress, scope?: string) {
        if (scope === undefined) {
            throw new MatterError("StorageContext must have a defined scope to be used with enableScope");
        }
        return `${peer.toString()}-${scope}`;
    }

    /**
     * Allows `peer` to start BDX transfers on files in the scope of `storage`, until {@link BdxProtocol.Registration.release}
     * or {@link disablePeerForScope} ends this.
     *
     * By default the peer may only read files, and every file in the scope.  Set
     * {@link BdxProtocol.Config.allowedInitMessages} to let it write, and {@link BdxProtocol.Config.fileDesignators}
     * to limit it to some files, for example the one image an OTA requestor was offered.
     *
     * Returns undefined when `storage` or `config` differ from the registration of a transfer of this peer in this
     * scope that is still running. Otherwise the new registration replaces the old one.
     */
    enablePeerForScope(
        peer: PeerAddress,
        storage: ScopedStorage,
        config?: BdxProtocol.Config,
    ): BdxProtocol.Registration | undefined {
        const key = this.#peerScopeKey(peer, storage.scope);
        const existing = this.#peerScopes.get(key);
        if (existing !== undefined && this.#hasActiveSessionFor(peer, storage.scope)) {
            // Only a transfer already under way is entitled to the config it started with
            const { storage: existingStorage, config: existingConfig } = existing;
            if (existingStorage !== storage || !isDeepEqual(config, existingConfig)) {
                logger.warn(
                    "Cannot enable BDX for peer",
                    peer,
                    "with different storage or config while a transfer is active:",
                    config,
                    "vs",
                    existingConfig,
                );
                return undefined;
            }
        }

        const peerScope: PeerScope = { storage, config };
        this.#peerScopes.set(key, peerScope);
        return {
            release: () => {
                if (this.#peerScopes.get(key) !== peerScope) {
                    return false;
                }
                this.#peerScopes.delete(key);
                this.sessionFor(peer, storage.scope)?.cancel(
                    new BdxError("BDX registration released", BdxStatusCode.TransferFailedUnknownError),
                );
                return true;
            },
        };
    }

    #hasActiveSessionFor(peer: PeerAddress, scope: string) {
        for (const { session, scope: sessionScope } of this.#activeBdxSessions.values()) {
            if (sessionScope === scope && PeerAddress.is(peer, session.peerAddress)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Removes the registration of `peer` for the scope of `storage`, whichever {@link enablePeerForScope} made it.
     * Throws while the peer runs a transfer in that scope, unless `force` is set.  `force` ends that transfer with
     * {@link BdxSession.close} and closes its exchange: at once and without a StatusReport, because the peer may be gone.
     */
    async disablePeerForScope(peer: PeerAddress, storage: ScopedStorage, force = false) {
        if (this.#activeBdxSessions.size > 0) {
            for (const { session, scope } of this.#activeBdxSessions.values()) {
                if (storage.scope === scope && PeerAddress.is(peer, session.peerAddress)) {
                    if (force) {
                        await session.close(new MatterError("BDX protocol scope disabled"));
                        break;
                    }
                    throw new MatterError(
                        `Cannot disable BDX for peer "${peer}" (scope: ${scope}) because there are active BDX sessions using it`,
                    );
                }
            }
        }
        this.#peerScopes.delete(this.#peerScopeKey(peer, storage.scope));
    }

    async onNewExchange(exchange: MessageExchange, message: Message) {
        const initMessageType = message.payloadHeader.messageType;
        SecureSession.assert(exchange.session);

        switch (initMessageType) {
            case BdxMessageType.SendInit:
            case BdxMessageType.ReceiveInit:
                let messenger: BdxMessenger | undefined = undefined;
                try {
                    logger.debug(
                        `Initialize Session for ${BdxMessageType[initMessageType]} message on BDX protocol for exchange ${exchange.id}`,
                    );
                    await exchange.nextMessage(); // Read the message we just know

                    const { payload } = message;

                    const initMessage = new BdxInitMessageSchema().decode(payload);
                    const { fileDesignator: messageFileDesignator } = initMessage;
                    const fd = new FileDesignator(messageFileDesignator);
                    const [storageScope, fileDesignator, ...rest] = fd.text.split("/");
                    const { storage, config } =
                        this.#peerScopes.get(this.#peerScopeKey(exchange.session.peerAddress, storageScope)) ?? {};
                    // The name maps to storage contexts at each "."; an empty part would address another context
                    if (
                        storage === undefined ||
                        fileDesignator === undefined ||
                        rest.length > 0 ||
                        fileDesignator.split(".").includes("")
                    ) {
                        throw new BdxError(
                            `No storage context found for BDX file designator "${fd.text}"`,
                            BdxStatusCode.FileDesignatorUnknown,
                        );
                    }

                    const {
                        messageTimeout,
                        additionalMrpDelay,
                        allowedInitMessages = [BdxMessageType.ReceiveInit],
                        fileDesignators,
                        ...sessionConfig
                    } = config ?? {};
                    if (!allowedInitMessages.includes(initMessageType)) {
                        throw new BdxError(
                            `${BdxMessageType[initMessageType]} is not allowed for BDX file designator "${fd.text}"`,
                            BdxStatusCode.UnexpectedMessage,
                        );
                    }
                    if (fileDesignators !== undefined && !fileDesignators.includes(fd.text)) {
                        throw new BdxError(
                            `BDX file designator "${fd.text}" is not enabled for this peer`,
                            BdxStatusCode.FileDesignatorUnknown,
                        );
                    }
                    // No await from here until #registerSession stores the session, so two Inits cannot both pass
                    if (this.#hasActiveSessionFor(exchange.session.peerAddress, storageScope)) {
                        throw new BdxError(
                            `A BDX transfer for peer ${exchange.session.peerAddress} in scope "${storageScope}" is already running`,
                            BdxStatusCode.ResponderBusy,
                        );
                    }
                    if (additionalMrpDelay !== undefined) {
                        exchange.peerAdditionalMrpDelay = additionalMrpDelay;
                    }

                    messenger = new BdxMessenger(exchange, messageTimeout);

                    const bdxSession = BdxSession.fromMessage(messenger, {
                        initMessageType,
                        initMessage,
                        fileDesignator: new PersistedFileDesignator(fileDesignator, storage),
                        ...sessionConfig,
                    });
                    if (!(await this.#registerSession(messenger, bdxSession, storageScope))) {
                        return;
                    }

                    try {
                        await bdxSession.processTransfer();
                    } catch (error) {
                        if (error === messenger.cancelReason) {
                            logger.info(`BDX transfer cancelled:`, error);
                        } else if (error instanceof BdxError || error instanceof BdxStatusResponseError) {
                            // A peer can repeat a transfer that fails on its input or that it ends itself
                            logger.debug(`BDX transfer failed:`, error);
                        } else {
                            logger.warn(`Error processing BDX transfer:`, error);
                        }
                    }
                } catch (error) {
                    BdxError.accept(error);
                    await (messenger ?? new BdxMessenger(exchange)).sendError(error.code);

                    // A peer can repeat a refused transfer, so this does not log at warn
                    logger.info(`BDX session failed with error:`, error);
                    return;
                }
                break;
            default:
                logger.warn(
                    `Unexpected BDX message type ${BdxMessageType[initMessageType]} on new exchange ${exchange.id}`,
                );
                await new BdxMessenger(exchange).sendError(BdxStatusCode.UnexpectedMessage);
        }
    }

    /**
     * Make sure only one BDX session can be active per exchange and that the exchange is closed with the BDX session.
     *
     * Stores the session before its first await, so {@link onNewExchange} can check for a running transfer first.
     * Returns false when the session must not run: its exchange has a session already, or it closed while the
     * {@link sessionStarted} listeners ran.
     */
    async #registerSession(messenger: BdxMessenger, bdxSession: BdxSession, scope: string) {
        const exchange = messenger.exchange;
        if (this.#activeBdxSessions.has(exchange)) {
            logger.warn(`BDX session for exchange ${exchange.id} already exists, sending error`);
            await messenger.sendError(BdxStatusCode.UnexpectedMessage);
            return false;
        }
        this.#activeBdxSessions.set(exchange, { session: bdxSession, scope });

        bdxSession.closed.once(async () => {
            logger.debug(`BDX session for exchange ${exchange.id} closed`);
            this.#activeBdxSessions.delete(exchange);
            await exchange.close();

            this.#sessionClosed.emit(bdxSession, scope);
        });

        try {
            await this.#sessionStarted.emit(bdxSession, scope);
        } catch (error) {
            logger.warn(
                `BDX sessionStarted listener failed for exchange ${exchange.id}, cancelling the transfer:`,
                error,
            );
            bdxSession.cancel(
                new BdxError("BDX sessionStarted listener failed", BdxStatusCode.TransferFailedUnknownError),
            );
        }

        if (this.#activeBdxSessions.get(exchange)?.session !== bdxSession) {
            logger.debug(`BDX session for exchange ${exchange.id} closed before its transfer started`);
            return false;
        }
        return true;
    }

    async close() {
        logger.debug(`Closing BDX protocol handler with ${this.#activeBdxSessions.size} active sessions`);
        for (const { session } of this.#activeBdxSessions.values()) {
            await session.close(new MatterError("BDX protocol handler closed"));
        }
        this.#activeBdxSessions.clear();
    }

    sessionFor(peerAddress: PeerAddress, scope: string) {
        for (const { session, scope: activeScope } of this.#activeBdxSessions.values()) {
            if (PeerAddress.is(peerAddress, session.peerAddress) && activeScope === scope) {
                return session;
            }
        }
        return undefined;
    }
}

export namespace BdxProtocol {
    /** A registration that {@link BdxProtocol.enablePeerForScope} made. */
    export interface Registration {
        /**
         * Removes this registration and cancels the transfer of its peer in its scope with {@link BdxSession.cancel}.
         * Returns true when it removed the registration.  Does nothing and returns false when this registration is no
         * longer the current one: already released, replaced by a later registration that keeps its transfer, or
         * removed by {@link BdxProtocol.disablePeerForScope}.
         */
        release(): boolean;
    }

    export interface Config extends BdxSessionConfiguration.Config {
        messageTimeout?: Duration;

        /**
         * Additive MRP retransmission margin for this peer's transfers, overriding the one its medium implies.
         *
         * Applies for the life of the exchange only, so it needs no teardown when the transfer ends.
         */
        additionalMrpDelay?: Duration;

        /**
         * Init messages the peer may start a transfer with: {@link BdxMessageType.ReceiveInit} to read a file,
         * {@link BdxMessageType.SendInit} to write one. Any other Init message is answered with UNEXPECTED_MESSAGE.
         * Only {@link BdxMessageType.ReceiveInit} is allowed when not set.
         *
         * @see {@link MatterSpecification.v161.Core} § 11.22.5.1, § 11.22.3.2
         */
        allowedInitMessages?: (BdxMessageType.SendInit | BdxMessageType.ReceiveInit)[];

        /**
         * Complete file designators (`<scope>/<name>`, as {@link FileDesignator.text} renders them) the peer may
         * transfer. Any other designator is answered with FILE_DESIGNATOR_UNKNOWN. Every file in the scope is allowed
         * when not set.
         *
         * @see {@link MatterSpecification.v161.Core} § 11.22.3.2
         */
        fileDesignators?: string[];
    }
}
