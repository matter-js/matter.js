/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { FileDesignator } from "#bdx/FileDesignator.js";
import { ImplementationError, InternalError, Logger, UINT16_MAX } from "@matter/general";
import { BdxStatusCode, type TypeFromPartialBitSchema } from "@matter/types";
import { BdxError } from "./BdxError.js";
import { BdxMessenger } from "./BdxMessenger.js";
import type { BdxSessionConfiguration } from "./BdxSessionConfiguration.js";
import { Flow } from "./flow/Flow.js";
import type { BdxReceiveAccept, BdxSendAccept } from "./schema/BdxAcceptMessagesSchema.js";
import { BDX_VERSION, type BdxInit, type BdxTransferControlBitmap } from "./schema/BdxInitMessagesSchema.js";

const logger = Logger.get("bdxSessionInitiator");

/** Cap a negotiated block size to what the transport can carry (payload size minus the 4-byte block counter). */
function capBlockSizeToTransport(messenger: BdxMessenger, maxBlockSize: number): number {
    const transportMaxBlockSize = messenger.maxPayloadSize - 4;
    if (maxBlockSize > transportMaxBlockSize) {
        logger.info(`Capping maxBlockSize ${maxBlockSize} to transport max block size ${transportMaxBlockSize} bytes`);
        return transportMaxBlockSize;
    }
    return maxBlockSize;
}

/**
 * Handles the initiation of a BDX session by exchanging *Init and *Accept messages and negotiating the transfer
 * parameters.
 */
export async function bdxSessionInitiator(messenger: BdxMessenger, config: BdxSessionConfiguration) {
    if (config.isInitiator) {
        if (config.isSender) {
            // We are Sender and Initiator
            const initMessage = await buildInitMessage();
            const acceptMessage = await messenger.sendSendInit(initMessage);
            assertAcceptMatchesProposal(acceptMessage, initMessage);
            return collectAcceptParameters(
                acceptMessage,
                // We define the data, so we know it are numbers
                initMessage.startOffset !== undefined ? Number(initMessage.startOffset) : undefined,
                initMessage.maxLength !== undefined ? Number(initMessage.maxLength) : undefined,
            );
        }

        // We are Receiver and Initiator
        const initMessage = await buildInitMessage();
        const acceptMessage = await messenger.sendReceiveInit(initMessage);
        assertAcceptMatchesProposal(acceptMessage, initMessage);
        return collectAcceptParameters(acceptMessage);
    }

    // We are starting from an incoming *Init message
    const initMessage = config.initMessage;
    if (initMessage === undefined) {
        throw new InternalError("Initial message must be set before starting from initial message");
    }
    logger.debug(`Initialize BDX ${config.isSender ? "ReceiveInit" : "SendInit"} from incoming Message`, initMessage);

    const incomingFileDesignator = new FileDesignator(initMessage.fileDesignator);
    if (incomingFileDesignator.text !== config.transferFileDesignator.text) {
        throw new BdxError(
            `File designator in Init message (${incomingFileDesignator.text}) does not match the configured transfer file designator (${config.transferFileDesignator.text})`,
            BdxStatusCode.FileDesignatorUnknown,
        );
    }

    if (config.isSender) {
        // We are Sender and Responder
        if (!(await config.fileDesignator.exists())) {
            throw new BdxError(
                `File designator ${config.fileDesignator.text} does not point to an existing file in the storage to send data`,
                BdxStatusCode.FileDesignatorUnknown,
            );
        }

        let { startOffset } = initMessage;
        if (startOffset !== undefined) {
            startOffset = BdxMessenger.asSafeNumber(startOffset, "Start offset", BdxStatusCode.StartOffsetNotSupported);
        }

        const acceptMessage = await determineAcceptParameters(initMessage);

        const { length } = acceptMessage;

        const blobToRead = await config.fileDesignator.openBlob();

        if (startOffset !== undefined && startOffset > 0 && startOffset >= blobToRead.size) {
            throw new BdxError(
                `Start offset ${startOffset} is not below the size ${blobToRead.size} of blob ${config.fileDesignator.text}`,
                BdxStatusCode.StartOffsetNotSupported,
            );
        }

        if (length !== undefined) {
            const availableSize = blobToRead.size - (startOffset ?? 0);
            if (length > availableSize) {
                throw new BdxError(
                    `Requested maxLength ${length}bytes${startOffset ? ` with startOffset ${startOffset}` : ""} exceeds available size ${blobToRead.size} for blob ${config.fileDesignator.text}`,
                    BdxStatusCode.LengthTooLarge,
                );
            }
        }

        await messenger.sendReceiveAccept(acceptMessage);

        return collectAcceptParameters(acceptMessage, startOffset, length);
    }

    // We are Receiver and Responder
    const { length, ...acceptMessage } = await determineAcceptParameters(initMessage);
    const transferParameters = collectAcceptParameters(acceptMessage, 0, length);
    await messenger.sendSendAccept(acceptMessage);
    return transferParameters;

    /** These are the proposed data that we send out to the peer device which include anything we can support */
    async function buildInitMessage(): Promise<BdxInit> {
        const {
            senderStartOffset,
            maxTransferSize,
            senderMaxLength,
            preferredDriverModes,
            asynchronousTransferAllowed,
        } = config.transferConfig;
        const { isSender, fileDesignator, transferFileDesignator } = config;

        let startOffset: number | undefined;
        let maxLength: number | undefined;
        if (isSender) {
            maxLength = (await fileDesignator.openBlob()).size;
            if (senderStartOffset !== undefined) {
                if (maxLength <= senderStartOffset) {
                    throw new ImplementationError(
                        `Available data of ${maxLength}bytes are smaller than senderStartOffset ${senderStartOffset}bytes`,
                    );
                }
                startOffset = senderStartOffset;
                maxLength -= startOffset; // maxLength is the full file size we have, so subtract the start offset
            }
            if (maxTransferSize !== undefined) {
                if (maxLength > maxTransferSize) {
                    throw new ImplementationError(
                        `Requested maxLength ${maxLength}bytes exceeds maximum transfer size ${maxTransferSize}bytes`,
                    );
                }
            }
            if (senderMaxLength !== undefined) {
                if (maxLength >= senderMaxLength) {
                    maxLength = senderMaxLength;
                } else {
                    logger.info(
                        `Ignoring requested senderMaxLength ${senderMaxLength}bytes as it is larger then the relevant payload size of ${maxLength}bytes`,
                    );
                }
            }
        }

        let maxBlockSize = Math.min(messenger.maxPayloadSize - 4, UINT16_MAX); // 4 bytes for the block counter
        const requestedBlockSize = config.transferConfig.maxBlockSize;
        if (requestedBlockSize !== undefined) {
            if (maxBlockSize > requestedBlockSize) {
                maxBlockSize = requestedBlockSize;
            } else {
                logger.info(
                    `Ignoring requested maxBlockSize ${requestedBlockSize}, as it is larger then the transport max payload size ${maxBlockSize}bytes`,
                );
            }
        }

        return {
            transferProtocol: {
                version: BDX_VERSION,
                senderDrive: !!preferredDriverModes?.includes(Flow.DriverMode.SenderDrive),
                receiverDrive: !!preferredDriverModes?.includes(Flow.DriverMode.ReceiverDrive),
                asynchronousTransfer: asynchronousTransferAllowed, // always false for now
            },
            maxBlockSize,
            fileDesignator: transferFileDesignator.bytes,
            startOffset,
            maxLength,
        };
    }

    /** Determine *Accept response parameters from an *Init message */
    async function determineAcceptParameters(initMessage: BdxInit): Promise<BdxSendAccept & { length?: number }> {
        const { transferProtocol, maxLength: initMaxLength = 0 } = initMessage;
        let { maxBlockSize } = initMessage;

        // We use the first matching mode between the offered and preferred modes
        let finalDriverMode: Flow.DriverMode | undefined;
        for (const mode of config.transferConfig.preferredDriverModes!) {
            if (transferProtocol[mode]) {
                finalDriverMode = mode;
                break;
            }
        }
        if (finalDriverMode === undefined) {
            throw new BdxError("Can not determine a valid transfer mode", BdxStatusCode.TransferMethodNotSupported);
        }

        maxBlockSize = capBlockSizeToTransport(messenger, maxBlockSize);

        const requestedMaxBlockSize = config.transferConfig.maxBlockSize;
        if (requestedMaxBlockSize !== undefined && maxBlockSize > requestedMaxBlockSize) {
            maxBlockSize = requestedMaxBlockSize;
        }

        const maxLength = BdxMessenger.asSafeNumber(initMaxLength, "Max length", BdxStatusCode.LengthTooLarge);
        // TODO: How to handle custom metadata?

        const transferControl: TypeFromPartialBitSchema<typeof BdxTransferControlBitmap> = {
            version: BDX_VERSION, // We support the minimum version, so no need for further checks
            [finalDriverMode]: true, // this sets either senderDrive or receiveDriver property
            asynchronousTransfer: false, // Not supported so ignore if it was received
        };
        return {
            transferControl,
            maxBlockSize,
            length: maxLength > 0 ? maxLength : undefined,
        };
    }

    /**
     * Throws when a received *Accept does not choose one of the proposed transfer modes or raises the proposed max
     * block size.  The schema already ensures that the *Accept sets exactly one mode.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.22.5.4.1
     * @see {@link MatterSpecification.v161.Core} § 11.22.5.4.3
     */
    function assertAcceptMatchesProposal(acceptMessage: BdxSendAccept, proposal: BdxInit) {
        const { senderDrive, receiverDrive, asynchronousTransfer } = acceptMessage.transferControl;
        const { transferProtocol: proposed } = proposal;
        if (
            (senderDrive && !proposed.senderDrive) ||
            (receiverDrive && !proposed.receiverDrive) ||
            (asynchronousTransfer && !proposed.asynchronousTransfer)
        ) {
            throw new BdxError(
                "Accepted transfer mode was not proposed in the Init message",
                BdxStatusCode.TransferMethodNotSupported,
            );
        }
        if (acceptMessage.maxBlockSize > proposal.maxBlockSize) {
            throw new BdxError(
                `Accepted max block size ${acceptMessage.maxBlockSize} exceeds the proposed ${proposal.maxBlockSize}`,
                BdxStatusCode.BadMessageContent,
            );
        }
    }

    /**
     * Collects the negotiated details from the *Accept message into the Transfer parameters.
     * Also determines by the response if we are the driver or the peer.
     */
    function collectAcceptParameters(
        acceptMessage: BdxSendAccept | BdxReceiveAccept,
        startOffset = 0,
        maxLength?: number,
    ): Flow.TransferOptions {
        const {
            transferControl: { senderDrive },
            maxBlockSize,
        } = acceptMessage;

        const dataLength =
            "length" in acceptMessage && acceptMessage.length !== undefined
                ? BdxMessenger.asSafeNumber(
                      acceptMessage.length,
                      "Accept message length field",
                      BdxStatusCode.LengthTooLarge,
                  )
                : maxLength;

        const { maxTransferSize } = config.transferConfig;
        if (
            !config.isSender &&
            dataLength !== undefined &&
            maxTransferSize !== undefined &&
            dataLength > maxTransferSize
        ) {
            throw new BdxError(
                `Transfer length ${dataLength}bytes exceeds the maximum transfer size of ${maxTransferSize}bytes`,
                BdxStatusCode.LengthTooLarge,
            );
        }

        const transferParameters: Flow.TransferOptions = {
            transferMode: senderDrive ? Flow.DriverMode.SenderDrive : Flow.DriverMode.ReceiverDrive,
            asynchronousTransfer: false, // always false for now
            dataLength,
            startOffset,
            blockSize: maxBlockSize,
            isDriver: (config.isSender && senderDrive) || (!config.isSender && !senderDrive),
            fileDesignator: config.fileDesignator,
            maxTransferSize,
        };

        logger.debug(
            `${transferParameters.isDriver ? "We are" : "Peer is"} driving-${config.isSender ? "sender" : "receiver"} with negotiated transfer parameters`,
            transferParameters,
        );

        return transferParameters;
    }
}
