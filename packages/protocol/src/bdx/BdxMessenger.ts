/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Message } from "#codec/MessageCodec.js";
import { ExchangeProvider } from "#protocol/index.js";
import { MessageExchange } from "#protocol/MessageExchange.js";
import type { ExchangeLogContext } from "#protocol/MessageExchange.js";
import {
    Abort,
    AbortedError,
    Diagnostic,
    Duration,
    ImplementationError,
    InternalError,
    Logger,
    Minutes,
    UnexpectedDataError,
} from "@matter/general";
import { BDX_PROTOCOL_ID, BdxMessageType, BdxStatusCode, GeneralStatusCode, SecureMessageType } from "@matter/types";
import { BdxError, BdxStatusResponseError } from "./BdxError.js";
import { BdxReceiveAccept, BdxSendAccept } from "./schema/BdxAcceptMessagesSchema.js";
import {
    BdxBlock,
    BdxBlockAck,
    BdxBlockAckEof,
    BdxBlockEof,
    BdxBlockQuery,
    BdxBlockQueryWithSkip,
} from "./schema/BdxBlockMessagesSchema.js";
import { BdxInit } from "./schema/BdxInitMessagesSchema.js";
import { BdxMessage } from "./schema/BdxMessage.js";
import { BdxStatusMessage } from "./schema/BdxStatusMessageSchema.js";

const logger = Logger.get("BdxMessenger");

export const BDX_TRANSFER_IDLE_TIMEOUT = Minutes(5); // Minimum time according to Matter spec

/** Messenger class that contains all Bdx Messages */
export class BdxMessenger {
    #exchange: MessageExchange;
    #messageTimeout: Duration;
    readonly #cancel = new Abort();
    #cancelReason?: BdxError;
    #isLastBlockSent = false;

    /** Creates a new BdxMessenger instance by initiating a new MessageExchange from the given ExchangeProvider. */
    static async create(
        exchangeProvider: ExchangeProvider,
        messageTimeout = BDX_TRANSFER_IDLE_TIMEOUT,
        abort?: AbortSignal,
    ) {
        const exchange = await exchangeProvider.initiateExchange({ protocol: BDX_PROTOCOL_ID, abort });
        return new this(exchange, messageTimeout);
    }

    /**
     * Creates a new BdxMessenger instance.
     * @param exchange Exchange to use for the messaging
     * @param messageTimeout Communication Timeout for the Bdx Messages, defaults to 5 minutes as defined for Matter OTA transfers
     */
    constructor(exchange: MessageExchange, messageTimeout = BDX_TRANSFER_IDLE_TIMEOUT) {
        if (!exchange.session.isSecure) {
            throw new ImplementationError("Bdx Protocol requires a secure session");
        }
        this.#messageTimeout = messageTimeout;
        this.#exchange = exchange;
    }

    get channel() {
        return this.#exchange.channel;
    }

    get exchange() {
        return this.#exchange;
    }

    get maxPayloadSize() {
        return this.#exchange.maxPayloadSize;
    }

    /**
     * Ends the transfer on this exchange.  A read that waits for a message ends at once, and every later read or send
     * of a transfer message throws `reason`.  A send already under way is not interrupted.  {@link sendError} still
     * works, so the owner of the transfer can tell the peer why it ended.
     *
     * Does nothing once a BlockEof is sent: the peer then has all data, and only its BlockAckEof is outstanding.
     */
    cancel(reason: BdxError) {
        if (this.#cancelReason !== undefined || this.#isLastBlockSent) {
            return;
        }
        this.#cancelReason = reason;
        this.#cancel.abort(reason);
    }

    /** The reason given to {@link cancel}, undefined while the transfer is not cancelled. */
    get cancelReason() {
        return this.#cancelReason;
    }

    #throwIfCancelled() {
        if (this.#cancelReason !== undefined) {
            throw this.#cancelReason;
        }
    }

    /**
     * Waits for the next message and returns it.
     * A List of allowed expected message types can be provided.
     * If the message type is not in the list, an error will be thrown.
     */
    async nextMessage(
        expectedMessageTypes: BdxMessageType[],
        timeout = this.#messageTimeout,
        expectedMessageInfo?: string,
    ): Promise<BdxMessage<any>> {
        logger.debug(
            `Waiting for Bdx ${expectedMessageTypes.map(t => BdxMessageType[t]).join("/")} message with timeout ${Duration.format(timeout)}`,
        );

        this.#throwIfCancelled();
        let message: Message;
        try {
            message = await this.exchange.nextMessage({ timeout, abort: this.#cancel.signal });
        } catch (error) {
            if (this.#cancelReason !== undefined && (error === this.#cancelReason || AbortedError.is(error))) {
                throw this.#cancelReason;
            }
            throw error;
        }
        const messageType = message.payloadHeader.messageType as BdxMessageType;
        if (expectedMessageInfo === undefined) {
            expectedMessageInfo = expectedMessageTypes.map(t => `${BdxMessageType[t]}#${t}`).join(",");
        }
        this.throwIfErrorStatusReport(message, expectedMessageInfo);
        // A queued message ends the wait before the abort is seen; a peer's error status still wins
        this.#throwIfCancelled();
        if (!expectedMessageTypes.includes(messageType))
            throw new UnexpectedDataError(
                `Received unexpected message type: ${BdxMessageType[messageType] ?? "unknown"}#${messageType}, expected: ${expectedMessageInfo}`,
            );

        return BdxMessage.decode(messageType, message.payload);
    }

    async send(bdxMessage: BdxMessage<any>, logContext?: ExchangeLogContext) {
        this.#throwIfCancelled();
        if (bdxMessage.kind === BdxMessageType.BlockEof) {
            this.#isLastBlockSent = true;
        }
        await this.exchange.send(bdxMessage.kind, BdxMessage.encode(bdxMessage), {
            expectedProcessingTime: this.#messageTimeout,
            logContext,
        });
    }

    /** Sends a Bdx SendInit message and waits for the SendAccept message as a response and returns it decoded. */
    async sendSendInit(message: BdxInit): Promise<BdxSendAccept> {
        await this.send({ kind: BdxMessageType.SendInit, message });

        const response = await this.nextMessage([BdxMessageType.SendAccept]);
        BdxMessage.assert(response, BdxMessageType.SendAccept);
        return response.message;
    }

    /** Sends a ReceiveInit message and waits for the ReceiveAccept message as a response and returns it decoded. */
    async sendReceiveInit(message: BdxInit): Promise<BdxReceiveAccept> {
        await this.send({ kind: BdxMessageType.ReceiveInit, message });

        const response = await this.nextMessage([BdxMessageType.ReceiveAccept]);
        BdxMessage.assert(response, BdxMessageType.ReceiveAccept);
        return response.message;
    }

    /** Encodes and sends a Bdx SendAccept message. */
    async sendSendAccept(message: BdxSendAccept) {
        await this.send({ kind: BdxMessageType.SendAccept, message });
    }

    /** Encodes and sends a Bdx ReceiveAccept message. */
    async sendReceiveAccept(message: BdxReceiveAccept) {
        await this.send({ kind: BdxMessageType.ReceiveAccept, message });
    }

    /** Encodes and sends a Bdx Block message. */
    async sendBlock(message: BdxBlock) {
        await this.send(
            { kind: BdxMessageType.Block, message },
            { cnt: message.blockCounter, len: message.data.byteLength },
        );
    }

    /**
     * Encodes and sends a Bdx BlockQuery message.
     *
     * `received` names the Block this query follows.  A driving receiver acks nothing until the transfer ends, so
     * its next query is the only message that can carry what the last one delivered — and this query's own counter
     * is the block being asked for, not the one that arrived.
     */
    async sendBlockQuery(message: BdxBlockQuery, received?: { blockCounter: number; dataLength: number }) {
        await this.send(
            { kind: BdxMessageType.BlockQuery, message },
            { cnt: message.blockCounter, rcvdCnt: received?.blockCounter, rcvdLen: received?.dataLength },
        );
    }

    /** Encodes and sends a Bdx BlockQueryWithSkip message. */
    async sendBlockQueryWithSkip(message: BdxBlockQueryWithSkip) {
        await this.send(
            { kind: BdxMessageType.BlockQueryWithSkip, message },
            { cnt: message.blockCounter, skip: message.bytesToSkip },
        );
    }

    /** Encodes and sends a Bdx BlockEof message. */
    async sendBlockEof(message: BdxBlockEof) {
        await this.send(
            { kind: BdxMessageType.BlockEof, message },
            { cnt: message.blockCounter, len: message.data.byteLength },
        );
    }

    /**
     * Encodes and sends a Bdx BlockAck message.
     *
     * `acknowledgedLength` is the data length of the Block being acknowledged.  An inbound message is logged on
     * arrival, before BDX decodes it, so the receiver's own ack is where a reader learns what arrived.
     */
    async sendBlockAck(message: BdxBlockAck, acknowledgedLength?: number) {
        await this.send(
            { kind: BdxMessageType.BlockAck, message },
            { cnt: message.blockCounter, ackLen: acknowledgedLength },
        );
    }

    /** Encodes and sends a Bdx BlockAckEof message.  `acknowledgedLength` as for {@link sendBlockAck}. */
    async sendBlockAckEof(message: BdxBlockAckEof, acknowledgedLength?: number) {
        await this.send(
            { kind: BdxMessageType.BlockAckEof, message },
            { cnt: message.blockCounter, ackLen: acknowledgedLength },
        );
    }

    /** Read the next Block message, accepts Block and BlockEof messages. Returns the decoded message and it's type. */
    async readBlock(): Promise<BdxMessage<BdxMessageType.Block | BdxMessageType.BlockEof>> {
        const block = await this.nextMessage([BdxMessageType.Block, BdxMessageType.BlockEof]);
        if (BdxMessage.is(block, BdxMessageType.Block) && block.message.data.byteLength === 0) {
            // a Block message must not have empty data
            throw new BdxError("Received empty data in Block message", BdxStatusCode.BadMessageContent);
        }
        return block;
    }

    /**
     * Read the next BlockQuery message, accepts BlockQuery and BlockQueryWithSkip and BlockAck messages.
     * When a BlockAck is received, it will be validated and the next BlockQuery message will be read.
     * Returns the decoded message and it's type.
     */
    async readBlockQuery(): Promise<BdxMessage<BdxMessageType.BlockQuery | BdxMessageType.BlockQueryWithSkip>> {
        let response = await this.nextMessage([
            BdxMessageType.BlockQuery,
            BdxMessageType.BlockQueryWithSkip,
            BdxMessageType.BlockAck,
        ]);
        let expectedBlockMessageCounter: number | undefined = undefined;
        if (BdxMessage.is(response, BdxMessageType.BlockAck)) {
            expectedBlockMessageCounter = (response.message.blockCounter + 1) % 0x100000000; // wrap around at 2^32
            response = await this.nextMessage([BdxMessageType.BlockQuery, BdxMessageType.BlockQueryWithSkip]);
        }

        // Ensure that if we got an Ack Message that the blockCounter is as expected because this cannot be done outside
        if (
            expectedBlockMessageCounter !== undefined &&
            response.message.blockCounter !== expectedBlockMessageCounter
        ) {
            throw new BdxError(
                `Received BlockQuery with unexpected block counter: ${response.message.blockCounter}, expected: ${expectedBlockMessageCounter}`,
                BdxStatusCode.BadBlockCounter,
            );
        }

        return response;
    }

    /** Reads the next BlockAckEof message and returns the decoded message. */
    async readBlockAckEof(): Promise<BdxBlockAckEof> {
        const response = await this.nextMessage([BdxMessageType.BlockAckEof]);
        BdxMessage.assert(response, BdxMessageType.BlockAckEof);
        return response.message;
    }

    /** Reads the next BlockAck message and returns the decoded message. */
    async readBlockAck(): Promise<BdxBlockAck> {
        const response = await this.nextMessage([BdxMessageType.BlockAck]);
        BdxMessage.assert(response, BdxMessageType.BlockAck);
        return response.message;
    }

    /** Sends a Bdx Error StatusReport message with the given protocol status. */
    sendError(code: BdxStatusCode) {
        return this.#sendStatusReport(GeneralStatusCode.Failure, code);
    }

    /** Encodes and sends a Bdx StatusReport message with the given general and protocol status. */
    async #sendStatusReport(generalStatus: GeneralStatusCode, protocolStatus: BdxStatusCode) {
        await this.#exchange.send(
            SecureMessageType.StatusReport,
            BdxStatusMessage.encode({
                generalStatus,
                protocolStatus,
            }),
            {
                logContext: {
                    generalStatus: GeneralStatusCode[generalStatus] ?? Diagnostic.hex(generalStatus),
                    protocolStatus: BdxStatusCode[protocolStatus] ?? Diagnostic.hex(protocolStatus),
                },
            },
        );
    }

    protected throwIfErrorStatusReport(message: Message, logHint?: string) {
        const {
            payloadHeader: { messageType },
            payload,
        } = message;
        if (messageType !== SecureMessageType.StatusReport) return;

        const { generalStatus, protocolId, protocolStatus } = BdxStatusMessage.decode(payload);
        if (generalStatus !== GeneralStatusCode.Success) {
            throw new BdxStatusResponseError(
                `Received general error status for protocol ${protocolId}${logHint ? ` (${logHint})` : ""}`,
                generalStatus,
                protocolStatus,
            );
        }
        if (protocolStatus !== BdxStatusCode.Success) {
            throw new BdxStatusResponseError(
                `Received general success status, but protocol status is not Success${logHint ? ` (${logHint})` : ""}`,
                generalStatus,
                protocolStatus,
            );
        }
    }

    close() {
        return this.#exchange.close();
    }

    [Symbol.asyncDispose]() {
        return this.close();
    }

    /**
     * Ensure that the value is a safe JavaScript "number" type and that it is not too large. Matter spec allows also
     * 64bit values, but they make little sense for now, so make sure we handle them as too large. MAX_SAFE_INTEGER is
     * 2^53-1 and is enough for now.
     */
    static asSafeNumber(
        value: number | bigint | undefined,
        context = "",
        bdxErrorCode = BdxStatusCode.Unknown,
    ): number {
        if (typeof value !== "number" && typeof value !== "bigint") {
            throw new InternalError(`${context} ${value} is not a number`); // Should not happen
        }
        if (value > Number.MAX_SAFE_INTEGER) {
            throw new BdxError(`${context} ${value} exceeds maximum safe integer value`, bdxErrorCode);
        }
        return Number(value);
    }
}
