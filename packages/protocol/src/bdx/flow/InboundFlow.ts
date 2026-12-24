/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Bytes, InternalError, type MaybePromise } from "@matter/general";
import { BdxMessageType, BdxStatusCode } from "@matter/types";
import { BdxError } from "../BdxError.js";
import { Flow } from "./Flow.js";

/**
 * Base class for inbound BDX transfer flows where data is received from the peer and written to our node.
 */
export abstract class InboundFlow extends Flow {
    #lastDataLength?: number;
    #closeStreams?: (error?: unknown) => Promise<void>;
    #writeController?: ReadableStreamDefaultController<Bytes>;
    #writePromise?: MaybePromise<void>;

    /**
     * Returns initialized streams for the transfer and initializes the #closeStream class function
     */
    protected async initTransfer() {
        // Create a ReadableStream that we can write to and start to write the data into the blob
        let writeController!: ReadableStreamDefaultController<Bytes>; // variable is set on creation of the ReadableStream
        const stream = new ReadableStream<Bytes>({
            start: controller => {
                writeController = controller;
            },
        });
        const { fileDesignator } = this.transferParameters;
        const writePromise = fileDesignator.writeFromStream(stream);

        // Method to be used by main close() method to make sure all streams are correctly closed or cancelled
        this.#closeStreams = async (error?: unknown) => {
            if (writeController !== undefined) {
                if (error !== undefined) {
                    // When this is called, we are either done successfully or failed, error the write controller in error case
                    writeController.error(error);
                    try {
                        await writePromise;
                    } catch {
                        // Ignore the error because we generated it
                    }
                }
            }
            // When writing and errored the stream might stay locked, so we cannot cancel it without an exception
            if (!stream.locked) {
                await stream.cancel();
            }
        };

        this.#writeController = writeController;
        this.#writePromise = writePromise;
    }

    protected get stream() {
        if (!this.#writeController || !this.#writePromise) {
            throw new InternalError("Transfer not initialized. Call initTransfer() before starting the transfer.");
        }
        return { writeController: this.#writeController, writePromise: this.#writePromise };
    }

    protected async finalizeTransfer() {
        const { writePromise } = this.stream;
        const blockCounter = this.finalBlockCounter;
        await writePromise;
        await this.messenger.sendBlockAckEof({ blockCounter }, this.#lastDataLength);
    }

    /**
     * Validates a received Block or BlockEof and writes its data into the stream.  Returns true for the BlockEof.
     *
     * Every check runs before the data reaches the stream, so none of the data of an invalid block is written.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.22.6.4
     * @see {@link MatterSpecification.v161.Core} § 11.22.6.5
     */
    protected writeDataChunk(
        writeController: ReadableStreamDefaultController<Bytes>,
        data: Bytes,
        messageType: BdxMessageType,
    ) {
        const { blockSize, maxTransferSize } = this.transferParameters;
        const { byteLength } = data;
        if (byteLength === 0 && messageType === BdxMessageType.Block) {
            throw new BdxError("Received Block without data", BdxStatusCode.BadMessageContent);
        }
        if (byteLength > blockSize) {
            throw new BdxError(
                `Received ${BdxMessageType[messageType]} with ${byteLength}bytes, more than the negotiated max block size of ${blockSize}bytes`,
                BdxStatusCode.BadMessageContent,
            );
        }

        const { bytesLeft } = this;
        if (bytesLeft !== undefined) {
            if (byteLength > bytesLeft) {
                throw new BdxError(
                    `Received ${BdxMessageType[messageType]} with ${byteLength}bytes, but only ${bytesLeft}bytes of the definite length are left`,
                    BdxStatusCode.LengthMismatch,
                );
            }
            if (messageType === BdxMessageType.BlockEof && byteLength !== bytesLeft) {
                throw new BdxError(
                    `Received BlockEof with ${byteLength}bytes, but ${bytesLeft}bytes of the definite length are left`,
                    BdxStatusCode.LengthMismatch,
                );
            }
        } else if (maxTransferSize !== undefined && this.transferredBytes + byteLength > maxTransferSize) {
            throw new BdxError(
                `Received data exceeds the maximum transfer size of ${maxTransferSize}bytes`,
                BdxStatusCode.LengthTooLarge,
            );
        }

        writeController.enqueue(data);
        if (bytesLeft !== undefined) {
            this.bytesLeft = bytesLeft - byteLength;
        }
        this.transferredBytes += byteLength;
        this.#lastDataLength = byteLength;

        if (messageType === BdxMessageType.BlockEof) {
            writeController.close();
            return true;
        }
        return false;
    }

    override async close(error?: unknown) {
        await super.close(error);
        await this.#closeStreams?.(error);
    }
}
