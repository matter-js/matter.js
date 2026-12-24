/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { SecureSession } from "#session/SecureSession.js";
import { AsyncObservable, Bytes, type ClassExtends, Diagnostic, Logger, Observable } from "@matter/general";
import { BdxMessageType, BdxStatusCode } from "@matter/types";
import { bdxSessionInitiator } from "./bdx-session-initiator.js";
import { BdxError } from "./BdxError.js";
import type { BdxMessenger } from "./BdxMessenger.js";
import { BdxSessionConfiguration } from "./BdxSessionConfiguration.js";
import { DrivenSendingFlow } from "./flow/DrivenSendingFlow.js";
import { DrivingReceivingFlow } from "./flow/DrivingReceivingFlow.js";
import { Flow } from "./flow/Flow.js";
import { FollowingReceivingFlow } from "./flow/FollowingReceivingFlow.js";
import { FollowingSendingFlow } from "./flow/FollowingSendingFlow.js";
import type { BdxInit } from "./schema/BdxInitMessagesSchema.js";

const logger = Logger.get("BdxSession");

/**
 * Class to manage one BDX session.
 *
 * Matter BDX protocol is used to transfer files between devices.
 *
 * Notes:
 * * Even though Matter allows 64bit values for size and offset, we do not use them, as they make no sense for now.
 *   We support up to MAX_SAFE_INTEGER for size and offset (which basically is 2^53 - 1 and so far enough for us).
 * * We support partial transfers (startOffset or shorter dataLength) only when we act as the sender. As a receiver,
 *   only full transfers are supported.
 * * We do not use BlockQueryWithSkip when requesting data ourselves
 */
export class BdxSession {
    #messenger: BdxMessenger;
    #started = false;
    #closed = AsyncObservable();
    #isClosed = false;
    #config: BdxSessionConfiguration;
    #transferFlow?: Flow;
    #progressInfo = Observable<[bytesTransferred: number, totalBytesLength: number | undefined]>();
    #progressFinished = Observable<[totalBytesTransferred: number]>();
    #progressCancelled = Observable();

    /** Initializes a BdxSession as a sender, means that we upload data to the peer. */
    static asSender(messenger: BdxMessenger, options: BdxSessionConfiguration.SenderInitiatorOptions): BdxSession {
        return new BdxSession(messenger, { isSender: true, ...options });
    }

    /** Initializes a BdxSession as a receiver, means that we download data from the peer. */
    static asReceiver(messenger: BdxMessenger, options: BdxSessionConfiguration.InitiatorOptions): BdxSession {
        return new BdxSession(messenger, { isSender: false, ...options });
    }

    /**
     * Initializes a BdxSession from an incoming *Init message. The message determines the direction of the transfer.
     * The provided storages allow to map the file designator to a storage context depending on the path prefix in the
     * file designator.
     */
    static fromMessage(messenger: BdxMessenger, options: BdxSessionConfiguration.ReceiverOptions): BdxSession {
        const { initMessageType } = options;
        if (initMessageType !== BdxMessageType.SendInit && initMessageType !== BdxMessageType.ReceiveInit) {
            throw new BdxError(
                `Invalid message type for BDX session initialization: ${BdxMessageType[initMessageType]} (${initMessageType})`,
                BdxStatusCode.UnexpectedMessage,
            );
        }

        return new BdxSession(messenger, {
            isSender: initMessageType === BdxMessageType.ReceiveInit,
            ...options,
        });
    }

    private constructor(messenger: BdxMessenger, options: BdxSessionConfiguration.Options) {
        this.#messenger = messenger;

        this.#config = new BdxSessionConfiguration(options);

        const exchange = messenger.exchange;
        if (!exchange.session.isSecure) {
            throw new BdxError("Bdx Protocol requires a secure session.");
        }
        exchange.closed.once(async () => {
            if (this.#isClosed) {
                return;
            }
            logger.debug(`Closing BDX session for exchange ${exchange.id}`);
            await this.close();
        });
    }

    get progressInfo() {
        return this.#progressInfo;
    }

    /**
     * Bytes transferred so far, 0 until the transfer flow is negotiated. Skipped ranges count as transferred, so a
     * transfer using BlockQueryWithSkip can report more than {@link dataLength}.
     */
    get transferredBytes() {
        return this.#transferFlow?.transferredBytes ?? 0;
    }

    /** Size of the transfer, undefined while unknown. */
    get dataLength() {
        return this.#transferFlow?.dataLength;
    }

    /**
     * The *Init this session received, for a responder; undefined for an initiator, whose own *Init
     * `bdxSessionInitiator` composes on the wire rather than recording here.
     *
     * A copy: `BdxProtocol` announces a session before it negotiates, and negotiation reads this message, so
     * handing out the live one would let an observer change what the responder goes on to accept.
     */
    get initMessage(): Readonly<BdxInit> | undefined {
        const initMessage = this.#config.initMessage;
        if (initMessage === undefined) {
            return undefined;
        }

        const { transferProtocol, maxBlockSize, startOffset, maxLength, fileDesignator, metaData } = initMessage;
        return Object.freeze({
            transferProtocol: Object.freeze({ ...transferProtocol }),
            maxBlockSize,
            startOffset,
            maxLength,
            fileDesignator: Bytes.of(fileDesignator).slice(),
            metaData: metaData === undefined ? undefined : Bytes.of(metaData).slice(),
        });
    }

    /**
     * What the transfer settled on, undefined until the *Accept has been exchanged.
     *
     * For a responder these are what its own *Accept granted, which is how an observer reads back what this node
     * answered without decoding the wire.
     */
    get transferParameters(): Flow.NegotiatedParameters | undefined {
        return this.#transferFlow?.negotiated;
    }

    get progressFinished() {
        return this.#progressFinished;
    }

    get progressCancelled() {
        return this.#progressCancelled;
    }

    /** Method called to start the session. It will end with a successful Transfer or with an error */
    async processTransfer() {
        if (this.#started) {
            throw new BdxError("BDX session already started", BdxStatusCode.UnexpectedMessage);
        }
        if (this.#isClosed) {
            throw new BdxError("BDX session already closed", BdxStatusCode.UnexpectedMessage);
        }

        const { isSender, isInitiator, fileDesignator } = this.#config;
        logger.info(
            `Starting BDX session`,
            Diagnostic.dict({
                exId: this.#messenger.exchange.id,
                isSender,
                isInitiator,
                blobName: fileDesignator?.text,
            }),
        );

        this.#started = true;
        let transferError: unknown;
        try {
            const { cancelReason } = this.#messenger;
            if (cancelReason !== undefined) {
                throw cancelReason;
            }
            this.#transferFlow = this.#initializeFlow(await bdxSessionInitiator(this.#messenger, this.#config));
            this.#transferFlow.progressInfo.on((bytesTransferred, totalBytesLength) =>
                this.#progressInfo.emit(bytesTransferred, totalBytesLength),
            );
            this.#transferFlow.progressFinished.on(totalBytesTransferred =>
                this.#progressFinished.emit(totalBytesTransferred),
            );
            this.#transferFlow.progressCancelled.on(() => this.#progressCancelled.emit());

            await this.#transferFlow.processTransfer();
        } catch (error) {
            transferError = error;
            if (BdxError.is(error)) {
                // A closed session has no peer left to tell
                if (!this.#isClosed) {
                    await this.#messenger.sendError(error.code).catch(sendError => {
                        logger.info(`Failed to send BDX error status to peer:`, Diagnostic.errorMessage(sendError));
                    });
                }

                error.bytesTransferred = this.#transferFlow?.transferredBytes ?? 0;
                error.totalBytesLength = this.#transferFlow?.dataLength;
            }
            throw error;
        } finally {
            await this.close(transferError);
        }
    }

    #initializeFlow(transferParameters: Flow.TransferOptions): Flow {
        const { transferMode, asynchronousTransfer, dataLength, startOffset, blockSize, isDriver, fileDesignator } =
            transferParameters;
        const isSenderDrive = transferMode === Flow.DriverMode.SenderDrive;

        const role = `${isSenderDrive ? `${asynchronousTransfer ? "async " : ""}sending` : "receiving"} ${isDriver ? "driver" : "follower"}`;
        logger.debug(
            `Starting transfer flow as ${role}`,
            Diagnostic.dict({
                exId: this.#messenger.exchange.id,
                maxBlockSize: blockSize,
                startOffset,
                dataLength,
                blobName: fileDesignator.text,
            }),
        );

        let FlowImpl: ClassExtends<Flow>;
        if (isDriver) {
            if (isSenderDrive || asynchronousTransfer) {
                FlowImpl = DrivenSendingFlow;
            } else {
                FlowImpl = DrivingReceivingFlow;
            }
        } else if (isSenderDrive || asynchronousTransfer) {
            FlowImpl = FollowingSendingFlow;
        } else {
            FlowImpl = FollowingReceivingFlow;
        }

        return new FlowImpl(this.#messenger, transferParameters);
    }

    get closed() {
        return this.#closed;
    }

    get peerAddress() {
        SecureSession.assert(this.#messenger.exchange.session);
        return this.#messenger.exchange.session.peerAddress;
    }

    get session() {
        SecureSession.assert(this.#messenger.exchange.session);
        return this.#messenger.exchange.session;
    }

    /**
     * Ends the transfer that {@link processTransfer} runs.  Returns at once; {@link closed} emits when the session
     * has ended.  Only the first call counts.
     *
     * | State when called                     | Effect                                                         |
     * |---------------------------------------|----------------------------------------------------------------|
     * | a message send is under way           | the send finishes, then the transfer ends as below             |
     * | waiting for a message                 | the wait ends at once                                          |
     * | we sent the BlockEof                  | none, the transfer finishes as the peer has all data           |
     * | any other state                       | ends with a StatusReport carrying the code of `reason`         |
     * | {@link processTransfer} not called    | {@link processTransfer} ends with the StatusReport before it   |
     * |                                       | opens the file; an initiator sends it without an Init          |
     *
     * @see {@link MatterSpecification.v161.Core} § 11.22.3.2
     */
    cancel(reason: BdxError) {
        this.#messenger.cancel(reason);
    }

    /**
     * Ends the session without a message to the peer.  A read that waits for a message ends only when the owner of
     * the exchange closes it on {@link closed}, as {@link BdxProtocol} does.
     */
    async close(error?: unknown) {
        if (this.#isClosed) {
            return;
        }
        this.#isClosed = true;
        await this.#transferFlow?.close(error);
        await this.#closed.emit();
    }
}

export namespace BdxSession {}
