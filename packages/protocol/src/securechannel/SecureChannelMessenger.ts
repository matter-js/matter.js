/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { TransientPeerCommunicationError } from "#peer/PeerCommunicationError.js";
import {
    type Bytes,
    DataReader,
    DataWriter,
    Diagnostic,
    type Duration,
    Endian,
    Millis,
    Seconds,
    UnexpectedDataError,
} from "@matter/general";
import {
    GeneralStatusCode,
    SecureChannelStatusCode,
    SecureMessageType,
    type TlvSchema,
    ValidationError,
    type VendorId,
} from "@matter/types";
import type { Message, PayloadHeader } from "../codec/MessageCodec.js";
import type { ExchangeSendOptions, MessageExchange } from "../protocol/MessageExchange.js";
import { SecureChannelStatusMessage } from "./SecureChannelStatusMessageSchema.js";

/** Error base Class for all errors related to the status response messages. */
export class ChannelStatusResponseError extends TransientPeerCommunicationError {
    public busyDelay?: Duration;
    public constructor(
        message: string,
        public readonly generalStatusCode: GeneralStatusCode,
        public readonly protocolStatusCode: SecureChannelStatusCode,
        public readonly vendorId?: VendorId,
        public readonly protocolData?: Bytes,
    ) {
        super(
            `(${GeneralStatusCode[generalStatusCode]} (${generalStatusCode}) / ${SecureChannelStatusCode[protocolStatusCode]} (${protocolStatusCode})) ${message}`,
        );
        if (
            generalStatusCode === GeneralStatusCode.Busy &&
            protocolStatusCode === SecureChannelStatusCode.Busy &&
            protocolData?.byteLength === 2
        ) {
            this.busyDelay = Millis(new DataReader(protocolData, Endian.Little).readUInt16());
        }
    }
}

/** Chip SDK uses this value when performance wise heavy crypto operations are expected. */
export const EXPECTED_CRYPTO_PROCESSING_TIME = Seconds(35);

/** This value is used by chip SDK when normal processing time is expected. */
export const DEFAULT_NORMAL_PROCESSING_TIME = Seconds(2);

export class SecureChannelMessenger {
    #defaultExpectedProcessingTime: Duration;

    constructor(
        readonly exchange: MessageExchange,
        defaultExpectedProcessingTime = EXPECTED_CRYPTO_PROCESSING_TIME,
    ) {
        this.#defaultExpectedProcessingTime = defaultExpectedProcessingTime;
    }

    get channel() {
        return this.exchange.channel;
    }

    get via() {
        return this.exchange.via;
    }

    /**
     * Waits for the next message and returns it.
     *
     * {@link expectedProcessingTime} defaults to {@link EXPECTED_CRYPTO_PROCESSING_TIME}.
     */
    async nextMessage({
        type,
        expectedProcessingTime = this.#defaultExpectedProcessingTime,
        description,
        abort,
    }: SecureChannelMessenger.ReadOptions = {}) {
        const message = await this.exchange.nextMessage({ expectedProcessingTime, abort });
        const messageType = message.payloadHeader.messageType;
        if (type !== undefined && description === undefined) {
            description = SecureMessageType[type];
        }
        this.throwIfErrorStatusReport(message, description);
        if (type !== undefined && messageType !== type)
            throw new UnexpectedDataError(
                `Received unexpected message type: ${messageType}, expected: ${type} (${description})`,
            );
        return message;
    }

    /**
     * Waits for the next message and decodes it.
     *
     * When no expectedProcessingTimeMs is provided, the default value of EXPECTED_CRYPTO_PROCESSING_TIME is used.
     */
    async nextMessageDecoded<T>(schema: TlvSchema<T>, options?: SecureChannelMessenger.ReadOptions) {
        return this.decode(schema, await this.nextMessage(options));
    }

    /**
     * Decodes the payload of a message received from the peer.
     *
     * A payload that violates the schema is data the peer sent, so the error is an {@link UnexpectedDataError}
     * naming the message and field, with the {@link ValidationError} as cause.
     */
    protected decode<T>(
        schema: TlvSchema<T>,
        {
            payload,
            payloadHeader: { messageType },
        }: Pick<Message, "payload"> & { payloadHeader: Pick<PayloadHeader, "messageType"> },
    ): T {
        try {
            return schema.decode(payload);
        } catch (error) {
            if (!(error instanceof ValidationError)) {
                throw error;
            }
            const field = error.fieldName === undefined ? "" : ` field ${error.fieldName}`;
            // The cause carries the offending value; the message must not echo peer-supplied data into logs
            throw new UnexpectedDataError(
                `Malformed ${SecureMessageType[messageType] ?? messageType}${field} from peer`,
                {
                    cause: error,
                },
            );
        }
    }

    /**
     * Waits for the next message and returns it.
     *
     * When no expectedProcessingTimeMs is provided, the default value of EXPECTED_CRYPTO_PROCESSING_TIME is used.
     */
    async waitForSuccess(options?: Omit<SecureChannelMessenger.ReadOptions, "type">) {
        // If the status is not Success, this would throw an Error.
        await this.nextMessage({
            ...options,
            type: SecureMessageType.StatusReport,
        });
    }

    /**
     * Sends a message of the given type with the given payload.
     *
     * If no ExchangeSendOptions are provided, the expectedProcessingTimeMs will be set to
     * EXPECTED_CRYPTO_PROCESSING_TIME.
     */
    async send<T>(message: T, type: number, schema: TlvSchema<T>, options?: ExchangeSendOptions) {
        options = {
            ...options,
            expectedProcessingTime: options?.expectedProcessingTime ?? this.#defaultExpectedProcessingTime,
        };
        const payload = schema.encode(message);
        await this.exchange.send(type, payload, options);
        return payload;
    }

    sendError(code: SecureChannelStatusCode, abort?: AbortSignal) {
        return this.#sendStatusReport(GeneralStatusCode.Failure, code, { abort });
    }

    /**
     * Send the success status report, which ends a session establishment handshake.
     *
     * {@link onTransmitted} runs once the first transmission of the report went out, before the wait for its ack.
     */
    sendSuccess(abort?: AbortSignal, onTransmitted?: ExchangeSendOptions["onTransmitted"]) {
        return this.#sendStatusReport(GeneralStatusCode.Success, SecureChannelStatusCode.Success, {
            abort,
            onTransmitted,
        });
    }

    sendBusy(minimumRetryInterval: Duration, abort?: AbortSignal) {
        if (minimumRetryInterval <= 0) {
            throw new Error("Busy minimum retry interval must be greater than 0ms");
        }
        const writer = new DataWriter(Endian.Little);
        writer.writeUInt16(Math.min(minimumRetryInterval, 0xffff));
        return this.#sendStatusReport(GeneralStatusCode.Busy, SecureChannelStatusCode.Busy, {
            abort,
            suppressAck: true,
            protocolData: writer.toByteArray(),
        });
    }

    sendCloseSession(abort?: AbortSignal) {
        return this.#sendStatusReport(GeneralStatusCode.Success, SecureChannelStatusCode.CloseSession, {
            abort,
            suppressAck: true,
        });
    }

    get channelName() {
        return this.exchange.channel.transportChannel.name;
    }

    [Symbol.asyncDispose]() {
        return this.close();
    }

    /**
     * Close the exchange.  Without a cause the exchange waits for the peer to acknowledge a message still in flight;
     * with a cause it stops retransmitting and closes at once, and a send that waits for its acknowledgement returns.
     */
    async close(cause?: Error) {
        await this.exchange.close(cause);
    }

    async #sendStatusReport(
        generalStatus: GeneralStatusCode,
        protocolStatus: SecureChannelStatusCode,
        {
            abort,
            suppressAck,
            protocolData,
            onTransmitted,
        }: Pick<ExchangeSendOptions, "abort" | "suppressAck" | "onTransmitted"> & { protocolData?: Bytes } = {},
    ) {
        await this.exchange.send(
            SecureMessageType.StatusReport,
            SecureChannelStatusMessage.encode({
                generalStatus,
                protocolStatus,
                protocolData,
            }),
            {
                suppressAck,
                logContext: {
                    generalStatus: GeneralStatusCode[generalStatus] ?? Diagnostic.hex(generalStatus),
                    protocolStatus: SecureChannelStatusCode[protocolStatus] ?? Diagnostic.hex(protocolStatus),
                },
                abort,
                onTransmitted,
            },
        );
    }

    protected throwIfErrorStatusReport(message: Message, logHint?: string) {
        const {
            payloadHeader: { messageType },
            payload,
        } = message;
        if (messageType !== SecureMessageType.StatusReport) return;

        const { generalStatus, protocolId, protocolStatus, vendorId, protocolData } =
            SecureChannelStatusMessage.decode(payload);
        if (generalStatus !== GeneralStatusCode.Success) {
            throw new ChannelStatusResponseError(
                `Received general error status for protocol ${protocolId}${logHint ? ` (${logHint})` : ""}`,
                generalStatus,
                protocolStatus,
                vendorId,
                protocolData,
            );
        }
        if (protocolStatus !== SecureChannelStatusCode.Success) {
            throw new ChannelStatusResponseError(
                `Received general success status, but protocol status is not Success${logHint ? ` (${logHint})` : ""}`,
                generalStatus,
                protocolStatus,
            );
        }
    }
}

export namespace SecureChannelMessenger {
    /**
     * Controls message read.
     */
    export interface ReadOptions {
        /**
         * The expected type of the message.
         *
         * The messenger throws an error if a message arrives that is not of this type.
         */
        type?: SecureMessageType;

        /**
         * Processing time used as input to timeout algorithms.
         */
        expectedProcessingTime?: Duration;

        /**
         * Description of read operation used in diagnostic messages.
         */
        description?: string;

        /**
         * Aborts the read.
         */
        abort?: AbortSignal;
    }
}
