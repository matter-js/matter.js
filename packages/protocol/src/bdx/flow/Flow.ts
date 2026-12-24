/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { InternalError, Observable } from "@matter/general";
import { BdxStatusCode } from "@matter/types";
import { BdxError } from "../BdxError.js";
import type { BdxMessenger } from "../BdxMessenger.js";
import type { PersistedFileDesignator } from "../PersistedFileDesignator.js";

/** Base class for BDX transfer flows. */
export abstract class Flow {
    readonly #transferParameters: Flow.TransferOptions;
    readonly #messenger: BdxMessenger;
    #isClosed = false;
    #blockCounter = -1;
    #bytesLeft?: number;
    #finalBlockCounter?: number;
    readonly progressInfo = Observable<[bytesTransferred: number, totalBytesLength: number | undefined]>();
    readonly progressFinished = Observable<[totalBytesTransferred: number]>();
    readonly progressCancelled = Observable();
    #dataLength: number | undefined;
    #transferredBytes = 0;

    constructor(messenger: BdxMessenger, transferParameters: Flow.TransferOptions) {
        this.#messenger = messenger;
        this.#transferParameters = transferParameters;
        this.#bytesLeft = transferParameters.dataLength;
        this.#dataLength = transferParameters.dataLength; // Could be undefined when unknown; an outbound flow sets it to the bytes it sends
    }

    protected set dataLength(value: number) {
        this.#dataLength = value;
    }

    get dataLength(): number | undefined {
        return this.#dataLength;
    }

    protected set transferredBytes(value: number) {
        this.#transferredBytes = value;
    }

    get transferredBytes() {
        return this.#transferredBytes;
    }

    protected get transferParameters(): Flow.TransferOptions {
        return this.#transferParameters;
    }

    /**
     * What this flow settled on.  For a responder these are what its own *Accept message granted, except that a
     * receiving responder takes the data length from the SendInit, because a SendAccept carries none.
     *
     * A snapshot rather than the options themselves: the flow rereads those while it runs, so handing them out
     * would let an observer retarget a transfer in flight.
     */
    get negotiated(): Flow.NegotiatedParameters {
        const { transferMode, asynchronousTransfer, dataLength, startOffset, blockSize, isDriver } =
            this.#transferParameters;
        return Object.freeze({ transferMode, asynchronousTransfer, dataLength, startOffset, blockSize, isDriver });
    }

    protected get isClosed() {
        return this.#isClosed;
    }

    protected get messenger() {
        return this.#messenger;
    }

    protected get bytesLeft(): number | undefined {
        return this.#bytesLeft;
    }

    protected set bytesLeft(value: number) {
        this.#bytesLeft = value;
    }

    protected set finalBlockCounter(blockCounter: number) {
        if (this.#finalBlockCounter !== undefined) {
            throw new InternalError("Transfer already finalized. finalizeTransfer() should only be called once.");
        }
        this.#finalBlockCounter = blockCounter;
    }

    protected get finalBlockCounter() {
        if (this.#finalBlockCounter === undefined) {
            throw new InternalError("Transfer not finalized. Call finalizeTransfer() after completing the transfer.");
        }
        return this.#finalBlockCounter;
    }

    /** Advances the block counter to the one of the next block, wrapping at 2^32, and returns it. */
    protected advanceBlockCounter() {
        this.#blockCounter = (this.#blockCounter + 1) % 0x100000000;
        return this.#blockCounter;
    }

    /** Throws BAD_BLOCK_COUNTER when the block counter of a received message is not the expected one. */
    protected validateCounter(messageBlockCounter: number, expectedCounter: number) {
        if (messageBlockCounter !== expectedCounter) {
            throw new BdxError(
                `Received Block with unexpected block counter: ${messageBlockCounter}, expected: ${expectedCounter}`,
                BdxStatusCode.BadBlockCounter,
            );
        }
        return messageBlockCounter;
    }

    async close(_error?: unknown) {
        this.#isClosed = true;
    }

    /**
     * Main logic method to execute the flow.
     * The promise resolves when the flow is complete, or rejects on any error or unexpected conditions.
     */
    async processTransfer() {
        await this.initTransfer();

        // Emit initial progress info
        this.progressInfo.emit(0, this.dataLength);

        try {
            // Continue to transfer chunks until done or closed
            while (!this.isClosed) {
                if (await this.transferNextChunk()) {
                    break;
                }
                this.progressInfo.emit(this.transferredBytes, this.dataLength);
            }
            this.progressInfo.emit(this.transferredBytes, this.dataLength);

            if (this.isClosed) {
                this.progressCancelled.emit();
            } else {
                await this.finalizeTransfer();
                this.progressFinished.emit(this.transferredBytes);
            }
        } catch (error) {
            this.progressCancelled.emit();
            throw error;
        }
    }

    protected abstract initTransfer(): Promise<void>;

    protected abstract transferNextChunk(): Promise<boolean>;

    protected abstract finalizeTransfer(): Promise<void>;
}

export namespace Flow {
    export interface TransferOptions {
        transferMode: DriverMode;
        asynchronousTransfer: false; // Not supported currently, so always false
        dataLength?: number;
        startOffset: number;

        /** Max Block Size of the *Accept message, which also bounds every received Block and BlockEof. */
        blockSize: number;

        isDriver: boolean;
        fileDesignator: PersistedFileDesignator;

        /** Most bytes a receiver accepts when the transfer has no definite length. */
        maxTransferSize?: number;
    }

    /** {@link TransferOptions} as an observer may read them: no operational objects, and no writes. */
    export type NegotiatedParameters = Readonly<Omit<TransferOptions, "fileDesignator" | "maxTransferSize">>;

    export enum DriverMode {
        SenderDrive = "senderDrive",
        ReceiverDrive = "receiverDrive",
    }
}
