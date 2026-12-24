/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FileDesignator } from "#bdx/FileDesignator.js";
import { ImplementationError } from "@matter/general";
import type { BdxMessageType } from "@matter/types";
import { Flow } from "./flow/Flow.js";
import type { PersistedFileDesignator } from "./PersistedFileDesignator.js";
import type { BdxInit } from "./schema/BdxInitMessagesSchema.js";

export class BdxSessionConfiguration {
    #isSender: boolean;
    #initMessage?: BdxInit;
    #transferConfig: BdxSessionConfiguration.Config;
    #fileDesignator: PersistedFileDesignator;
    #transferFileDesignator: FileDesignator;

    constructor(options: BdxSessionConfiguration.Options) {
        const { isSender, fileDesignator, transferFileDesignator, initMessage } = options;
        this.#fileDesignator = fileDesignator;
        this.#transferFileDesignator = transferFileDesignator ?? fileDesignator;
        this.#isSender = isSender;
        this.#initMessage = initMessage;
        this.#transferConfig = { ...BdxSessionConfiguration.DefaultConfig, ...options };

        // Validate Config
        const {
            preferredDriverModes = [],
            maxBlockSize,
            maxTransferSize,
            asynchronousTransferAllowed,
            senderStartOffset,
            senderMaxLength,
        } = this.#transferConfig;
        if (preferredDriverModes.length === 0) {
            throw new ImplementationError("At least one preferred driver mode must be set.");
        }
        if (maxBlockSize !== undefined && (!Number.isInteger(maxBlockSize) || maxBlockSize <= 0)) {
            throw new ImplementationError(`Max block size must be a positive integer, got ${maxBlockSize}`);
        }
        if (maxTransferSize !== undefined && !(Number.isFinite(maxTransferSize) && maxTransferSize > 0)) {
            throw new ImplementationError(
                `Max transfer size must be a finite number greater than 0, got ${maxTransferSize}`,
            );
        }
        if (asynchronousTransferAllowed) {
            throw new ImplementationError("Asynchronous transfer is not supported");
        }
        if (!isSender && (senderStartOffset !== undefined || senderMaxLength !== undefined)) {
            throw new ImplementationError("Sender start offset and sender max length are only supported for senders");
        }
    }

    get isSender(): boolean {
        return this.#isSender;
    }

    get initMessage(): BdxInit | undefined {
        return this.#initMessage;
    }

    get isInitiator(): boolean {
        return this.#initMessage === undefined;
    }

    get fileDesignator(): PersistedFileDesignator {
        return this.#fileDesignator;
    }

    get transferFileDesignator(): FileDesignator {
        return this.#transferFileDesignator;
    }

    get transferConfig(): BdxSessionConfiguration.Config {
        return this.#transferConfig;
    }
}

export namespace BdxSessionConfiguration {
    export interface Config {
        /**
         * Array of preferred transfer driver modes, in order of preference. Use this to configure the proposed behavior.
         * Default is [SenderDrive, ReceiverDrive]
         */
        preferredDriverModes?: Flow.DriverMode[];

        /** Asynchronous transfer is not supported right now because provisional. */
        asynchronousTransferAllowed?: false; // not supported right now, so must be false

        /** Maximum block size to use for the session. This value is ignored if the transport only supports smaller blocks. */
        maxBlockSize?: number;

        /**
         * Most bytes one transfer may carry, for senders and receivers.  An initiating sender refuses to send a larger
         * blob.  A receiver refuses a larger definite length with LENGTH_TOO_LARGE, and ends a transfer without a
         * definite length with LENGTH_TOO_LARGE once it receives more.  Defaults to {@link DEFAULT_MAX_TRANSFER_SIZE}.
         */
        maxTransferSize?: number;

        /** The start offset of the data to send. When using this, you need to know what you are doing. */
        senderStartOffset?: number;

        /** The maximum length of the data to send. When using this, you need to know what you are doing. */
        senderMaxLength?: number;
    }

    /** Default of {@link Config.maxTransferSize} in bytes: 102,400,000. */
    export const DEFAULT_MAX_TRANSFER_SIZE = 1_024 * 100_000;

    export const DefaultConfig: BdxSessionConfiguration.Config = {
        preferredDriverModes: [
            Flow.DriverMode.SenderDrive, // Default if multiple is supported, so lets use this
            Flow.DriverMode.ReceiverDrive,
        ],
        asynchronousTransferAllowed: false, // Provisional, not supported
        maxTransferSize: DEFAULT_MAX_TRANSFER_SIZE,
    };

    export interface InitiatorOptions extends BdxSessionConfiguration.Config {
        /** FileDesignator to use for the session. The value is usually pre-determined with the peer. */
        fileDesignator: PersistedFileDesignator;

        /**
         * Optional file designator to use for the transfer. This can be used to separate the file designator used
         * in BDX messages from the persisted file. */
        transferFileDesignator?: FileDesignator;
    }

    export interface SenderInitiatorOptions extends InitiatorOptions {
        /** The start offset of the data to send. When using this, you need to know what you are doing. */
        senderStartOffset?: number;

        /** The maximum length of the data to send. When using this, you need to know what you are doing. */
        senderMaxLength?: number;
    }

    export interface ReceiverOptions extends BdxSessionConfiguration.Config {
        initMessageType: BdxMessageType;
        initMessage: BdxInit; // The initial message received to start the session
        fileDesignator: PersistedFileDesignator;
    }

    export interface Options extends BdxSessionConfiguration.Config {
        /** True if the session is initiated as a sender, false for receiver */
        isSender: boolean;

        /**
         * File designator to use for the session and read from or write to. It points to the persisted blob storage.
         */
        fileDesignator: PersistedFileDesignator;

        /**
         * Optional Transfer FileDesignator to use for the transfer, if different from the fileDesignator. This is
         * mainly useful when receiving data where the fileDesignator used in the BDX messages is defined by the file
         * sender and when the persisted file is stored under a different designator.
         */
        transferFileDesignator?: FileDesignator;

        /** The initial message received to start the session */
        initMessage?: BdxInit;
    }
}
