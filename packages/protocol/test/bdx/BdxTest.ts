import {
    BdxBlockEofMessage,
    BdxBlockQueryMessage,
    type BdxBlockQueryWithSkip,
    BdxBlockQueryWithSkipMessage,
    BdxClient,
    BdxError,
    BdxMessage,
    BdxMessenger,
    type BdxProtocol,
    BdxReceiveInitMessage,
    type BdxSession,
    BdxSessionConfiguration,
    BdxStatusResponseError,
    FileDesignator,
    Flow,
} from "#bdx/index.js";
import { PersistedFileDesignator } from "#bdx/PersistedFileDesignator.js";
import type { BdxInit } from "#bdx/schema/BdxInitMessagesSchema.js";
import { ScopedStorage } from "#bdx/ScopedStorage.js";
import type { Message } from "#codec/MessageCodec.js";
import { ProtocolMocks } from "#protocol/ProtocolMocks.js";
import { Bytes, ImplementationError, InternalError, MemoryBlobStorageDriver, StandardCrypto } from "@matter/general";
import { BDX_PROTOCOL_ID, BdxMessageType, BdxStatusCode, GeneralStatusCode, SecureMessageType } from "@matter/types";
import {
    bdxTransfer,
    captureLogs,
    type MessageRecords,
    type ResponderContext,
    type SentMessageLog,
} from "./bdx-helpers.js";

/** Write raw bytes into blob storage under a ScopedStorage's context hierarchy using synchronous set. */
function writeBlob(storage: ScopedStorage, key: string, data: Bytes) {
    const driver = storage.blobDriver as MemoryBlobStorageDriver;
    driver.setBytes(storage.baseContexts, key, Bytes.of(data));
}

/** Read blob bytes from a ScopedStorage via the MemoryBlobStorageDriver. */
function readBlob(storage: ScopedStorage, key: string): Uint8Array | undefined {
    const driver = storage.blobDriver as MemoryBlobStorageDriver;
    return driver.getBytes(storage.baseContexts, key);
}

/** Every message of the named kinds a flow sent, as `<name> <field>: <value>…` from what it asked to be logged. */
function sentBdxLines(sent: SentMessageLog[], kinds: BdxMessageType[]) {
    return sent
        .filter(({ type }) => kinds.includes(type))
        .map(({ type, logContext }) => {
            const fields = Object.entries(logContext ?? {})
                .filter(([, value]) => value !== undefined) // as the log renderer itself suppresses them
                .map(([key, value]) => `${key}: ${value}`);
            return [BdxMessageType[type], ...fields].join(" ");
        });
}

describe("BdxTest", () => {
    const crypto = new StandardCrypto(); // For random data generation

    describe("Successful transfers", () => {
        describe("2048bytes (3 packages)", () => {
            it("Using SendInit as Sender-Driver (no limits)", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(4);
                        expect(serverExchangeData.length).equals(4);
                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 2048,
                            metaData: undefined,
                            startOffset: undefined,
                        });
                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: false,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        expect(clientExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(966);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockAck);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.Block);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);
                        expect(clientExchangeData[2].data.data.length).equals(966);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockAck);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);

                        expect(clientExchangeData[3].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[3].data.blockCounter).equals(2);
                        expect(clientExchangeData[3].data.data.length).equals(116);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[3].data.blockCounter).equals(2);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using SendInit as Receiver-Driver (by Initiator)", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(4);
                        expect(serverExchangeData.length).equals(5);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 2048,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(966);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.Block);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);
                        expect(clientExchangeData[2].data.data.length).equals(966);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[3].data.blockCounter).equals(2);

                        expect(clientExchangeData[3].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[3].data.blockCounter).equals(2);
                        expect(clientExchangeData[3].data.data.length).equals(116);

                        expect(serverExchangeData[4].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[4].data.blockCounter).equals(2);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using SendInit as Receiver-Driver (by Responder and custom transfer designator)", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                let transferFd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data2", clientStorage);
                        transferFd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data2", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                transferFileDesignator: transferFd,
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                            serverLimits: {
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            },
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(4);
                        expect(serverExchangeData.length).equals(5);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: transferFd.bytes,
                            maxLength: 2048,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        // No need to test all details again because tested with former test already

                        const receivedData = readBlob(serverStorage, transferFd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using ReceiveInit as Sender-Driver (no limits and custom transfer File Designator)", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                let transferFd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        transferFd = new PersistedFileDesignator("data2", clientStorage);
                        writeBlob(serverStorage, "data2", data);

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, {
                                fileDesignator: fd,
                                transferFileDesignator: transferFd,
                            }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(4);
                        expect(serverExchangeData.length).equals(4);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: transferFd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: false,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);
                        expect(serverExchangeData[1].data.data.length).equals(966);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockAck);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);
                        expect(serverExchangeData[2].data.data.length).equals(966);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockAck);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockEof);
                        expect(serverExchangeData[3].data.blockCounter).equals(2);
                        expect(serverExchangeData[3].data.data.length).equals(116);

                        expect(clientExchangeData[3].type).equals(BdxMessageType.BlockAckEof);
                        expect(clientExchangeData[3].data.blockCounter).equals(2);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Proposes at most a 16-bit maxBlockSize on a channel with a larger payload size", async () => {
                const data = crypto.randomBytes(2048);

                await bdxTransfer({
                    maxPayloadSize: 100_000,
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, clientError }) => {
                        expect(clientError).undefined;
                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data.maxBlockSize).equals(0xffff);
                        expect(readBlob(serverStorage, "data")).deep.equals(data);
                    },
                });
            });

            it("Caps a peer-proposed maxBlockSize larger than the transport payload size", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    // Simulate a non-compliant peer that proposes a 4096 byte block on a transport whose negotiated
                    // block size caps at 966 bytes. The recorded clientExchangeData still shows the original message
                    // because it is captured before this manipulator runs.
                    clientExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.ReceiveInit) {
                            const { message: init } = BdxMessage.decode(BdxMessageType.ReceiveInit, message.payload);
                            message.payload = BdxMessage.encode({
                                kind: BdxMessageType.ReceiveInit,
                                message: { ...init, maxBlockSize: 4096 },
                            });
                        }
                        return message;
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data.maxBlockSize).equals(966);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[1].data.data.length).equals(966);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                        expect(clientExchangeData[clientExchangeData.length - 1].type).equals(
                            BdxMessageType.BlockAckEof,
                        );
                    },
                });
            });

            it("Using ReceiveInit as Receiver-Driver (by Initiator)", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(5);
                        expect(serverExchangeData.length).equals(4);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);
                        expect(serverExchangeData[1].data.data.length).equals(966);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);
                        expect(serverExchangeData[2].data.data.length).equals(966);

                        expect(clientExchangeData[3].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[3].data.blockCounter).equals(2);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockEof);
                        expect(serverExchangeData[3].data.blockCounter).equals(2);
                        expect(serverExchangeData[3].data.data.length).equals(116);

                        expect(clientExchangeData[4].type).equals(BdxMessageType.BlockAckEof);
                        expect(clientExchangeData[4].data.blockCounter).equals(2);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using ReceiveInit as Receiver-Driver (by Responder)", async () => {
                const data = crypto.randomBytes(2048);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                            serverLimits: {
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            },
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(5);
                        expect(serverExchangeData.length).equals(4);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        // No need to test details here again

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });
        });

        describe("1932bytes (exactly 2 packages)", () => {
            it("Using SendInit as Sender-Driver (no limits)", async () => {
                const data = crypto.randomBytes(1932);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(3);
                        expect(serverExchangeData.length).equals(3);
                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 1932,
                            metaData: undefined,
                            startOffset: undefined,
                        });
                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: false,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });
                        expect(clientExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(966);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockAck);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);
                        expect(clientExchangeData[2].data.data.length).equals(966);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using SendInit as Receiver-Driver (by Initiator)", async () => {
                const data = crypto.randomBytes(1932);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(3);
                        expect(serverExchangeData.length).equals(4);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 1932,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(966);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);
                        expect(clientExchangeData[2].data.data.length).equals(966);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[3].data.blockCounter).equals(1);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using ReceiveInit as Sender-Driver (no limits)", async () => {
                const data = crypto.randomBytes(1932);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(4);
                        expect(serverExchangeData.length).equals(4);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: false,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);
                        expect(serverExchangeData[1].data.data.length).equals(966);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockAck);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);
                        expect(serverExchangeData[2].data.data.length).equals(966);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockAck);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockEof);
                        expect(serverExchangeData[3].data.blockCounter).equals(2);
                        expect(serverExchangeData[3].data.data.length).equals(0);

                        expect(clientExchangeData[3].type).equals(BdxMessageType.BlockAckEof);
                        expect(clientExchangeData[3].data.blockCounter).equals(2);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using ReceiveInit as Receiver-Driver (by Initiator)", async () => {
                const data = crypto.randomBytes(1932);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(5);
                        expect(serverExchangeData.length).equals(4);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);
                        expect(serverExchangeData[1].data.data.length).equals(966);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[2].data.blockCounter).equals(1);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.Block);
                        expect(serverExchangeData[2].data.blockCounter).equals(1);
                        expect(serverExchangeData[2].data.data.length).equals(966);

                        expect(clientExchangeData[3].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[3].data.blockCounter).equals(2);

                        expect(serverExchangeData[3].type).equals(BdxMessageType.BlockEof);
                        expect(serverExchangeData[3].data.blockCounter).equals(2);
                        expect(serverExchangeData[3].data.data.length).equals(0);

                        expect(clientExchangeData[4].type).equals(BdxMessageType.BlockAckEof);
                        expect(clientExchangeData[4].data.blockCounter).equals(2);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });
        });

        describe("256bytes (1 package)", () => {
            it("Using SendInit as Sender-Driver (no limits)", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(2);
                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 256,
                            metaData: undefined,
                            startOffset: undefined,
                        });
                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: false,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });
                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(256);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using SendInit as Receiver-Driver (by Initiator)", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(3);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 256,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(256);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[2].data.blockCounter).equals(0);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using ReceiveInit as Sender-Driver (no limits)", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(2);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: false,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);
                        expect(serverExchangeData[1].data.data.length).equals(256);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockAckEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });

            it("Using ReceiveInit as Receiver-Driver (by Initiator)", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(3);
                        expect(serverExchangeData.length).equals(2);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.ReceiveInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: undefined,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                            length: undefined,
                        });

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);
                        expect(serverExchangeData[1].data.data.length).equals(256);

                        expect(clientExchangeData[2].type).equals(BdxMessageType.BlockAckEof);
                        expect(clientExchangeData[2].data.blockCounter).equals(0);

                        const receivedData = readBlob(clientStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(data);
                    },
                });
            });
        });

        describe("partial transfers", () => {
            it("Send first 100 bytes as sender drive", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd, senderMaxLength: 100 }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(2);
                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 100,
                            metaData: undefined,
                            startOffset: undefined,
                        });
                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(100);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(Bytes.of(data).slice(0, 100));
                    },
                });
            });

            it("Send first 100 bytes as Receiver-Driver", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                                senderMaxLength: 100,
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(3);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 100,
                            metaData: undefined,
                            startOffset: undefined,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(100);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[2].data.blockCounter).equals(0);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(Bytes.of(data).slice(0, 100));
                    },
                });
            });

            it("Send 100 bytes with startOffset 50 as sender drive", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                senderMaxLength: 100,
                                senderStartOffset: 50,
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(2);
                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: true,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 100,
                            metaData: undefined,
                            startOffset: 50,
                        });
                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(100);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(Bytes.of(data).slice(50, 150));
                    },
                });
            });

            it("Send first 100 bytes with startOffset 50 as Receiver-Driver", async () => {
                const data = crypto.randomBytes(256);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                                senderMaxLength: 100,
                                senderStartOffset: 50,
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientExchangeData, serverExchangeData }) => {
                        expect(clientExchangeData.length).equals(2);
                        expect(serverExchangeData.length).equals(3);

                        expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                        expect(clientExchangeData[0].data).deep.equals({
                            transferProtocol: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            fileDesignator: fd.bytes,
                            maxLength: 100,
                            metaData: undefined,
                            startOffset: 50,
                        });

                        expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                        expect(serverExchangeData[0].data).deep.equals({
                            transferControl: {
                                version: 0,
                                senderDrive: false,
                                receiverDrive: true,
                                asynchronousTransfer: false,
                            },
                            maxBlockSize: 966,
                            metaData: undefined,
                        });

                        expect(serverExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                        expect(serverExchangeData[1].data.blockCounter).equals(0);

                        expect(clientExchangeData[1].type).equals(BdxMessageType.BlockEof);
                        expect(clientExchangeData[1].data.blockCounter).equals(0);
                        expect(clientExchangeData[1].data.data.length).equals(100);

                        expect(serverExchangeData[2].type).equals(BdxMessageType.BlockAckEof);
                        expect(serverExchangeData[2].data.blockCounter).equals(0);

                        const receivedData = readBlob(serverStorage, fd.blobName);
                        expect(receivedData).to.deep.equal(Bytes.of(data).slice(50, 150));
                    },
                });
            });

            describe("ReceiveInit with a start offset, as an OTA requestor resuming a download", () => {
                const data = crypto.randomBytes(3000);

                /**
                 * Downloads `blob` (default `data`) from a responder that allows only ReceiveInit, as the OTA
                 * provider's scope does, with `startOffset` and `maxLength` (default none) set in the ReceiveInit.
                 * `init` receives the ReceiveInit as the client built it, without the start offset.
                 */
                function resume(
                    { startOffset, maxLength, blob = data }: { startOffset: number; maxLength?: number; blob?: Bytes },
                    validate: Parameters<typeof bdxTransfer>[0]["validate"],
                    observe?: {
                        init?: (init: Message) => void;
                        responder?: (session: BdxSession, context: ResponderContext) => void;
                    },
                ) {
                    let fd: PersistedFileDesignator;
                    return bdxTransfer({
                        prepare: async (clientStorage, serverStorage, messenger) => {
                            fd = new PersistedFileDesignator("data", clientStorage);
                            writeBlob(serverStorage, "data", blob);
                            return {
                                bdxClient: BdxClient.asReceiver(messenger, {
                                    fileDesignator: fd,
                                    preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                                }),
                                expectedInitialMessageType: BdxMessageType.ReceiveInit,
                                serverLimits: { allowedInitMessages: [BdxMessageType.ReceiveInit] },
                            };
                        },
                        clientExchangeManipulator: message => {
                            if (message.payloadHeader.messageType === BdxMessageType.ReceiveInit) {
                                observe?.init?.({ ...message });
                                const init = BdxReceiveInitMessage.decode(message.payload);
                                init.startOffset = startOffset;
                                init.maxLength = maxLength;
                                message.payload = BdxReceiveInitMessage.encode(init);
                            }
                            return message;
                        },
                        observeResponder: (session, context) => observe?.responder?.(session, context),
                        validate,
                    });
                }

                it("sends the data from the start offset and reports the remaining length as total", async () => {
                    const totals = new Set<number | undefined>();
                    await resume(
                        { startOffset: 1000 },
                        async (clientStorage, _serverStorage, { clientError, serverExchangeData }) => {
                            expect(clientError).equals(undefined);
                            expect(serverExchangeData[0].type).equals(BdxMessageType.ReceiveAccept);
                            expect(readBlob(clientStorage, "data")).deep.equals(Bytes.of(data).slice(1000));
                            expect([...totals]).deep.equals([2000]);
                        },
                        {
                            responder: session => session.progressInfo.on((_bytes, total) => void totals.add(total)),
                        },
                    );
                });

                it("sends the last byte for the highest start offset inside the blob", async () => {
                    await resume({ startOffset: 2999 }, async (clientStorage, _serverStorage, { clientError }) => {
                        expect(clientError).equals(undefined);
                        expect(readBlob(clientStorage, "data")).deep.equals(Bytes.of(data).slice(2999));
                    });
                });

                it("sends an empty blob for start offset 0", async () => {
                    await resume(
                        { startOffset: 0, blob: new Uint8Array() },
                        async (clientStorage, _serverStorage, { clientError }) => {
                            expect(clientError).equals(undefined);
                            expect(readBlob(clientStorage, "data")).deep.equals(new Uint8Array());
                        },
                    );
                });

                it("rejects a start offset at the end of the blob with START_OFFSET_NOT_SUPPORTED also with a length", async () => {
                    await resume(
                        { startOffset: 3000, maxLength: 100 },
                        async (_clientStorage, _serverStorage, { clientError }) => {
                            expect(clientError).instanceOf(BdxStatusResponseError);
                            expect(clientError.protocolStatusCode).equals(BdxStatusCode.StartOffsetNotSupported);
                        },
                    );
                });

                for (const startOffset of [3000, 3001]) {
                    it(`rejects start offset ${startOffset} of a 3000 byte blob with START_OFFSET_NOT_SUPPORTED`, async () => {
                        await resume({ startOffset }, async (clientStorage, _serverStorage, { clientError }) => {
                            expect(clientError).instanceOf(BdxStatusResponseError);
                            expect(clientError.protocolStatusCode).equals(BdxStatusCode.StartOffsetNotSupported);
                            expect(clientStorage.blobDriver.has(clientStorage.baseContexts, "data")).equals(false);
                        });
                    });
                }

                it("accepts a ReceiveInit from offset 0 on a new exchange after it rejected the start offset", async () => {
                    let original: Message | undefined;
                    let responder: ResponderContext | undefined;
                    await resume(
                        { startOffset: 5000 },
                        async (_clientStorage, _serverStorage, { clientError }) => {
                            expect(clientError.protocolStatusCode).equals(BdxStatusCode.StartOffsetNotSupported);
                            const answer = await responder?.repeatInit(original);
                            expect(answer?.type).equals(BdxMessageType.ReceiveAccept);
                        },
                        {
                            init: init => (original = init),
                            responder: (_session, context) => (responder = context),
                        },
                    );
                    expect(responder).not.equals(undefined);
                });
            });
        });
    });

    describe("Per-block debug logging", () => {
        // Requested explicitly so the expected lines below do not depend on the transport's payload size
        const blockSize = 500;
        const tailSize = 116;

        it("Block/BlockEof/BlockAck/BlockAckEof count blocks from zero (Sender-Driver)", async () => {
            const data = crypto.randomBytes(2 * blockSize + tailSize);
            let fd: PersistedFileDesignator;
            let sender!: SentMessageLog[];
            let receiver!: SentMessageLog[];

            const logs = await captureLogs(() =>
                bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd, maxBlockSize: blockSize }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    validate: async (_c, _s, { clientSent, serverSent }) => {
                        sender = clientSent;
                        receiver = serverSent;
                    },
                }),
            );

            expect(sentBdxLines(sender, [BdxMessageType.Block, BdxMessageType.BlockEof])).deep.equals([
                `Block cnt: 0 len: ${blockSize}`,
                `Block cnt: 1 len: ${blockSize}`,
                `BlockEof cnt: 2 len: ${tailSize}`,
            ]);

            expect(sentBdxLines(receiver, [BdxMessageType.BlockAck, BdxMessageType.BlockAckEof])).deep.equals([
                `BlockAck cnt: 0 ackLen: ${blockSize}`,
                `BlockAck cnt: 1 ackLen: ${blockSize}`,
                `BlockAckEof cnt: 2 ackLen: ${tailSize}`,
            ]);

            const flowStarted = logs.filter(
                ({ facility, values }) =>
                    facility === "BdxSession" && `${values[0]}`.startsWith("Starting transfer flow"),
            );
            expect(flowStarted).to.have.length(2);
            for (const { text } of flowStarted) {
                expect(text).to.include(`maxBlockSize: ${blockSize}`);
                expect(text).to.include("startOffset: 0");
            }
        });

        it("a responder reports what it received and granted, and an observer cannot alter either", async () => {
            const data = crypto.randomBytes(2 * blockSize + tailSize);
            let fd: PersistedFileDesignator;
            let responder!: BdxSession;
            let announced: Readonly<BdxInit> | undefined;

            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(clientStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd, maxBlockSize: blockSize }),
                        expectedInitialMessageType: BdxMessageType.SendInit,
                    };
                },
                // A session is announced before it negotiates, so what an observer gets here is what negotiation
                // goes on to read; assertions run after the transfer so a failure cannot stall it
                observeResponder: session => {
                    responder = session;
                    announced = session.initMessage;
                },
                validate: async () => {},
            });

            expect(announced?.maxBlockSize).equals(blockSize);
            expect(() => ((announced as BdxInit).maxBlockSize = 1)).to.throw();
            expect(() => ((announced as BdxInit).fileDesignator = new Uint8Array(0))).to.throw();
            expect(() => ((announced as BdxInit).transferProtocol.senderDrive = false)).to.throw();

            const negotiated = responder.transferParameters;
            expect(negotiated?.transferMode).equals(Flow.DriverMode.SenderDrive);
            expect(negotiated?.blockSize).equals(blockSize);
            expect(negotiated?.startOffset).equals(0);
            expect(negotiated).to.not.have.property("fileDesignator");
            expect(() => ((negotiated as Flow.TransferOptions).blockSize = 1)).to.throw();
        });

        it("BlockQuery carries an ascending block counter starting at 0 (Receiver-Driver)", async () => {
            const data = crypto.randomBytes(2 * blockSize + tailSize);
            let fd: PersistedFileDesignator;
            let sender!: SentMessageLog[];
            let receiver!: SentMessageLog[];

            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(clientStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asSender(messenger, {
                            fileDesignator: fd,
                            maxBlockSize: blockSize,
                            preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                        }),
                        expectedInitialMessageType: BdxMessageType.SendInit,
                    };
                },
                validate: async (_c, _s, { clientSent, serverSent }) => {
                    sender = clientSent;
                    receiver = serverSent;
                },
            });

            expect(sentBdxLines(receiver, [BdxMessageType.BlockQuery])).deep.equals([
                "BlockQuery cnt: 0",
                `BlockQuery cnt: 1 rcvdCnt: 0 rcvdLen: ${blockSize}`,
                `BlockQuery cnt: 2 rcvdCnt: 1 rcvdLen: ${blockSize}`,
            ]);

            expect(sentBdxLines(sender, [BdxMessageType.Block, BdxMessageType.BlockEof])).deep.equals([
                `Block cnt: 0 len: ${blockSize}`,
                `Block cnt: 1 len: ${blockSize}`,
                `BlockEof cnt: 2 len: ${tailSize}`,
            ]);

            expect(sentBdxLines(receiver, [BdxMessageType.BlockAckEof])).deep.equals([
                `BlockAckEof cnt: 2 ackLen: ${tailSize}`,
            ]);
        });
    });

    describe("Error cases", () => {
        it("No matching driver modes", async () => {
            const data = crypto.randomBytes(256);

            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(clientStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asSender(messenger, {
                            fileDesignator: fd,
                            preferredDriverModes: [Flow.DriverMode.SenderDrive],
                        }),
                        expectedInitialMessageType: BdxMessageType.SendInit,
                        serverLimits: {
                            preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                        },
                    };
                },
                validate: async (_clientStorage, serverStorage, { serverExchangeData, clientError }) => {
                    expect(clientError instanceof BdxStatusResponseError).equals(true);
                    expect(clientError.protocolStatusCode).equals(BdxStatusCode.TransferMethodNotSupported);

                    expect(serverExchangeData[0].type).equals(SecureMessageType.StatusReport);
                    expect(serverExchangeData[0].data.generalStatus).equals(GeneralStatusCode.Failure);
                    expect(serverExchangeData[0].data.protocolStatus).equals(BdxStatusCode.TransferMethodNotSupported);

                    expect(serverStorage.blobDriver.has(serverStorage.baseContexts, fd.text)).equals(false);
                },
            });
        });

        it("Unknown FileDesignator", async () => {
            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    return {
                        bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                        expectedInitialMessageType: BdxMessageType.ReceiveInit,
                    };
                },
                validate: async (_clientStorage, _serverStorage, { serverExchangeData, clientError }) => {
                    expect(clientError instanceof BdxStatusResponseError).equals(true);
                    expect(clientError.protocolStatusCode).equals(BdxStatusCode.FileDesignatorUnknown);

                    expect(serverExchangeData[0].type).equals(SecureMessageType.StatusReport);
                    expect(serverExchangeData[0].data.generalStatus).equals(GeneralStatusCode.Failure);
                    expect(serverExchangeData[0].data.protocolStatus).equals(BdxStatusCode.FileDesignatorUnknown);
                },
            });
        });

        describe("scope restrictions", () => {
            it("rejects a SendInit on a scope that allows only ReceiveInit", async () => {
                const data = crypto.randomBytes(100);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                            serverLimits: { allowedInitMessages: [BdxMessageType.ReceiveInit] },
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { serverExchangeData, clientError }) => {
                        expect(clientError instanceof BdxStatusResponseError).equals(true);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.UnexpectedMessage);

                        expect(serverExchangeData).length(1);
                        expect(serverExchangeData[0].type).equals(SecureMessageType.StatusReport);
                        expect(serverExchangeData[0].data.protocolStatus).equals(BdxStatusCode.UnexpectedMessage);

                        expect(serverStorage.blobDriver.has(serverStorage.baseContexts, fd.blobName)).equals(false);
                    },
                });
            });

            it("rejects a SendInit when the registration does not allow writes", async () => {
                const data = crypto.randomBytes(100);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);

                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                            serverLimits: { allowedInitMessages: undefined },
                        };
                    },
                    validate: async (_clientStorage, serverStorage, { clientError }) => {
                        expect(clientError).instanceOf(BdxStatusResponseError);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.UnexpectedMessage);
                        expect(serverStorage.blobDriver.has(serverStorage.baseContexts, fd.blobName)).equals(false);
                    },
                });
            });

            // "data" exists, so the first designator fails on its extra path part; the storage refuses empty
            // context names, so the others fail on the check instead of with an error the peer never hears of
            for (const designator of ["ota/data/other", "ota/.data", "ota/x..data"]) {
                it(`rejects a ReceiveInit for the malformed designator "${designator}"`, async () => {
                    let sessions = 0;
                    await bdxTransfer({
                        prepare: async (clientStorage, serverStorage, messenger) => {
                            writeBlob(serverStorage, "data", crypto.randomBytes(100));

                            return {
                                bdxClient: BdxClient.asReceiver(messenger, {
                                    fileDesignator: new PersistedFileDesignator("data", clientStorage),
                                    transferFileDesignator: new FileDesignator(designator),
                                }),
                                expectedInitialMessageType: BdxMessageType.ReceiveInit,
                            };
                        },
                        observeResponder: () => {
                            sessions++;
                        },
                        validate: async (_clientStorage, _serverStorage, { clientError }) => {
                            expect(clientError).instanceOf(BdxStatusResponseError);
                            expect(clientError.protocolStatusCode).equals(BdxStatusCode.FileDesignatorUnknown);
                            // Refused before a session starts, so no listener sees a transfer begin and fail
                            expect(sessions).equals(0);
                        },
                    });
                });
            }

            it("rejects a ReceiveInit for an existing file that is not in the enabled file designators", async () => {
                const data = crypto.randomBytes(100);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                            serverLimits: { fileDesignators: ["ota/other"] },
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { serverExchangeData, clientError }) => {
                        expect(clientError instanceof BdxStatusResponseError).equals(true);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.FileDesignatorUnknown);

                        expect(serverExchangeData).length(1);
                        expect(serverExchangeData[0].data.protocolStatus).equals(BdxStatusCode.FileDesignatorUnknown);

                        expect(clientStorage.blobDriver.has(clientStorage.baseContexts, fd.blobName)).equals(false);
                    },
                });
            });

            /**
             * A transfer that downloads `data` from the responder as an OTA requestor does, with the client messenger
             * handed to `client`.
             */
            /** Without `data` the server has no file for the requested designator. */
            function download(data: Bytes | undefined, client?: (messenger: BdxMessenger) => void) {
                let fd: PersistedFileDesignator | undefined;
                const serverLimits: BdxProtocol.Config = {
                    allowedInitMessages: [BdxMessageType.ReceiveInit],
                    preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                };
                return {
                    prepare: async (
                        clientStorage: ScopedStorage,
                        serverStorage: ScopedStorage,
                        messenger: BdxMessenger,
                    ) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }
                        client?.(messenger);
                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                            serverLimits,
                        };
                    },
                    downloaded: (clientStorage: ScopedStorage) => readBlob(clientStorage, fd?.blobName ?? ""),
                };
            }

            function expectCancelStatus(clientError: unknown) {
                expect(clientError).instanceOf(BdxStatusResponseError);
                expect(clientError instanceof BdxStatusResponseError && clientError.protocolStatusCode).equals(
                    BdxStatusCode.TransferFailedUnknownError,
                );
            }

            const sentTypes = (sent: SentMessageLog[]) => sent.map(({ type }) => type);

            it("cancels the running transfer and removes its registration when it is released", async () => {
                let released: boolean | undefined;
                let responder: ResponderContext | undefined;
                await bdxTransfer({
                    prepare: download(crypto.randomBytes(5000)).prepare,
                    observeResponder: (session, context) => {
                        responder = context;
                        session.progressInfo.on(bytesTransferred => {
                            if (bytesTransferred > 0) {
                                released ??= context.registration.release();
                            }
                        });
                    },
                    validate: async (_clientStorage, _serverStorage, { clientError, serverSent }) => {
                        expect(released).equals(true);
                        expectCancelStatus(clientError);
                        expect(sentTypes(serverSent).at(-1)).equals(SecureMessageType.StatusReport);
                        expect(responder?.registration.release()).equals(false);
                        const answer = await responder?.repeatInit();
                        expect(answer?.type).equals(SecureMessageType.StatusReport);
                        expect(answer?.data.protocolStatus).equals(BdxStatusCode.FileDesignatorUnknown);
                    },
                });
            });

            it("cancels a transfer that is still negotiating before it accepts it", async () => {
                let session: BdxSession | undefined;
                await bdxTransfer({
                    prepare: download(crypto.randomBytes(100)).prepare,
                    observeResponder: (started, { registration }) => {
                        session = started;
                        registration.release();
                    },
                    validate: async (_clientStorage, _serverStorage, { clientError, serverSent }) => {
                        expectCancelStatus(clientError);
                        expect(sentTypes(serverSent)).deep.equals([SecureMessageType.StatusReport]);
                        expect(session?.transferParameters).equals(undefined);
                    },
                });
            });

            for (const { failure, fail } of [
                {
                    failure: "throws",
                    fail: () => {
                        throw new InternalError("Listener failed");
                    },
                },
                {
                    failure: "rejects",
                    fail: async () => {
                        throw new InternalError("Listener failed");
                    },
                },
            ]) {
                it(`cancels the transfer and accepts a new one when a sessionStarted listener ${failure}`, async () => {
                    let responder: ResponderContext | undefined;
                    await bdxTransfer({
                        prepare: download(crypto.randomBytes(100)).prepare,
                        observeResponder: (_session, context) => {
                            if (responder === undefined) {
                                responder = context;
                                return fail();
                            }
                        },
                        validate: async (_clientStorage, _serverStorage, { clientError, serverError, serverSent }) => {
                            expectCancelStatus(clientError);
                            expect(serverError).equals(undefined);
                            expect(sentTypes(serverSent)).deep.equals([SecureMessageType.StatusReport]);
                            const answer = await responder?.repeatInit();
                            expect(answer?.type).equals(BdxMessageType.ReceiveAccept);
                        },
                    });
                });
            }

            it("does not start a transfer that a sessionStarted listener closed", async () => {
                let clientMessenger: BdxMessenger | undefined;
                let serverSent: SentMessageLog[] | undefined;
                const logs = await captureLogs(() =>
                    bdxTransfer({
                        prepare: download(crypto.randomBytes(100), messenger => {
                            clientMessenger = messenger;
                        }).prepare,
                        observeResponder: (_session, { bdxProtocol, peer, storage }) =>
                            bdxProtocol
                                .disablePeerForScope(peer, storage, true)
                                .then(() =>
                                    clientMessenger?.cancel(
                                        new BdxError("Client gave up", BdxStatusCode.TransferFailedUnknownError),
                                    ),
                                ),
                        validate: async (_clientStorage, _serverStorage, meta) => {
                            serverSent = meta.serverSent;
                            expect(meta.serverError).equals(undefined);
                        },
                    }),
                );
                expect(serverSent).deep.equals([]);
                expect(
                    logs.map(({ text }) => text).filter(text => text.includes("Error processing BDX transfer")),
                ).deep.equals([]);
            });

            it("sends the cancel status and not a file error when it cancels a transfer for a missing file", async () => {
                await bdxTransfer({
                    prepare: download(undefined).prepare,
                    observeResponder: () => {
                        throw new InternalError("Listener failed");
                    },
                    validate: async (_clientStorage, _serverStorage, { clientError, serverError, serverSent }) => {
                        expectCancelStatus(clientError);
                        expect(serverError).equals(undefined);
                        expect(sentTypes(serverSent)).deep.equals([SecureMessageType.StatusReport]);
                    },
                });
            });

            it("sends no further Block after it cancels the transfer", async () => {
                let registration: BdxProtocol.Registration | undefined;
                await bdxTransfer({
                    prepare: download(crypto.randomBytes(5000)).prepare,
                    beforeInit: context => {
                        registration = context.registration;
                    },
                    clientExchangeManipulator: message => {
                        const { payloadHeader, payload } = message;
                        if (
                            payloadHeader.messageType === BdxMessageType.BlockQuery &&
                            BdxMessage.decode(BdxMessageType.BlockQuery, payload).message.blockCounter === 1
                        ) {
                            registration?.release();
                        }
                        return message;
                    },
                    validate: async (_clientStorage, _serverStorage, { clientError, serverSent }) => {
                        expectCancelStatus(clientError);
                        expect(sentTypes(serverSent)).deep.equals([
                            BdxMessageType.ReceiveAccept,
                            BdxMessageType.Block,
                            SecureMessageType.StatusReport,
                        ]);
                    },
                });
            });

            it("finishes a transfer whose BlockEof is already sent when it is cancelled", async () => {
                const data = crypto.randomBytes(5000);
                const { prepare, downloaded } = download(data);
                let released: boolean | undefined;
                let finished = false;
                await bdxTransfer({
                    prepare,
                    observeResponder: (session, { registration }) => {
                        session.progressFinished.on(() => {
                            finished = true;
                        });
                        session.progressInfo.on(bytesTransferred => {
                            if (bytesTransferred === data.byteLength) {
                                released ??= registration.release();
                            }
                        });
                    },
                    validate: async (clientStorage, _serverStorage, { clientError, serverSent }) => {
                        expect(released).equals(true);
                        expect(finished).equals(true);
                        expect(sentTypes(serverSent)).not.includes(SecureMessageType.StatusReport);
                        expect(clientError).equals(undefined);
                        expect(downloaded(clientStorage)).deep.equals(data);
                    },
                });
            });

            it("sends a status when it cancels a received transfer after its BlockEof arrived", async () => {
                const data = crypto.randomBytes(100);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: new PersistedFileDesignator("data", clientStorage),
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    observeResponder: (session, { registration }) => {
                        session.progressInfo.on(bytesTransferred => {
                            if (bytesTransferred === data.byteLength) {
                                registration.release();
                            }
                        });
                    },
                    validate: async (_clientStorage, _serverStorage, { clientError, serverSent }) => {
                        expectCancelStatus(clientError);
                        expect(sentTypes(serverSent)).deep.equals([
                            BdxMessageType.SendAccept,
                            SecureMessageType.StatusReport,
                        ]);
                    },
                });
            });

            it("closes a transfer without a status when its scope is disabled with force", async () => {
                let clientMessenger: BdxMessenger | undefined;
                let forced: Promise<void> | undefined;
                let responder: ResponderContext | undefined;
                await bdxTransfer({
                    prepare: download(crypto.randomBytes(5000), messenger => {
                        clientMessenger = messenger;
                    }).prepare,
                    observeResponder: (session, context) => {
                        responder = context;
                        const { bdxProtocol, peer, storage } = context;
                        session.progressInfo.on(bytesTransferred => {
                            if (bytesTransferred > 0) {
                                // The client waits for a Block that never comes, so it gives up here
                                forced ??= bdxProtocol
                                    .disablePeerForScope(peer, storage, true)
                                    .then(() =>
                                        clientMessenger?.cancel(
                                            new BdxError("Client gave up", BdxStatusCode.TransferFailedUnknownError),
                                        ),
                                    );
                            }
                        });
                    },
                    validate: async (_clientStorage, _serverStorage, { serverSent }) => {
                        await forced;
                        expect(sentTypes(serverSent)).not.includes(SecureMessageType.StatusReport);
                        expect(
                            responder?.bdxProtocol.enablePeerForScope(
                                responder.peer,
                                responder.storage,
                                responder.config,
                            ),
                        ).not.equals(undefined);
                        const answer = await responder?.repeatInit();
                        expect(answer?.type).equals(BdxMessageType.ReceiveAccept);
                    },
                });
            });

            it("sends no status when a forced disable follows the release of a running transfer", async () => {
                let clientMessenger: BdxMessenger | undefined;
                let forced: Promise<void> | undefined;
                let responder: ResponderContext | undefined;
                await bdxTransfer({
                    prepare: download(crypto.randomBytes(5000), messenger => {
                        clientMessenger = messenger;
                    }).prepare,
                    beforeInit: context => {
                        responder = context;
                    },
                    clientExchangeManipulator: message => {
                        const { payloadHeader, payload } = message;
                        if (
                            responder !== undefined &&
                            forced === undefined &&
                            payloadHeader.messageType === BdxMessageType.BlockQuery &&
                            BdxMessage.decode(BdxMessageType.BlockQuery, payload).message.blockCounter === 1
                        ) {
                            // As when the node is forgotten: its attempt ends, then its transfer is closed
                            const { bdxProtocol, peer, storage, registration } = responder;
                            registration.release();
                            forced = bdxProtocol
                                .disablePeerForScope(peer, storage, true)
                                .then(() =>
                                    clientMessenger?.cancel(
                                        new BdxError("Client gave up", BdxStatusCode.TransferFailedUnknownError),
                                    ),
                                );
                        }
                        return message;
                    },
                    validate: async (_clientStorage, _serverStorage, { serverSent }) => {
                        await forced;
                        expect(sentTypes(serverSent)).deep.equals([BdxMessageType.ReceiveAccept, BdxMessageType.Block]);
                    },
                });
            });

            it("answers a second Init of the peer for the scope with RESPONDER_BUSY while a transfer runs", async () => {
                const data = crypto.randomBytes(100);
                const { prepare, downloaded } = download(data);
                let secondAnswer: Promise<MessageRecords> | undefined;
                await bdxTransfer({
                    prepare,
                    observeResponder: (_session, { repeatInit }) => {
                        secondAnswer ??= repeatInit();
                    },
                    validate: async (clientStorage, _serverStorage, { clientError }) => {
                        const answer = await secondAnswer;
                        expect(answer?.type).equals(SecureMessageType.StatusReport);
                        expect(answer?.data.protocolStatus).equals(BdxStatusCode.ResponderBusy);
                        expect(clientError).equals(undefined);
                        expect(downloaded(clientStorage)).deep.equals(data);
                    },
                });
            });

            it("refuses a transfer after the registration was released", async () => {
                await bdxTransfer({
                    prepare: download(crypto.randomBytes(100)).prepare,
                    beforeInit: ({ registration }) => {
                        expect(registration.release()).equals(true);
                        expect(registration.release()).equals(false);
                    },
                    validate: async (_clientStorage, _serverStorage, { clientError }) => {
                        expect(clientError).instanceOf(BdxStatusResponseError);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.FileDesignatorUnknown);
                    },
                });
            });

            it("keeps a later registration when an earlier one is released", async () => {
                const data = crypto.randomBytes(100);
                const { prepare, downloaded } = download(data);
                await bdxTransfer({
                    prepare,
                    beforeInit: ({ bdxProtocol, peer, storage, config, registration }) => {
                        expect(bdxProtocol.enablePeerForScope(peer, storage, config)).not.equals(undefined);
                        expect(registration.release()).equals(false);
                    },
                    validate: async (clientStorage, _serverStorage, { clientError }) => {
                        expect(clientError).equals(undefined);
                        expect(downloaded(clientStorage)).deep.equals(data);
                    },
                });
            });

            it("keeps the transfer of a registration made during it when the earlier one is released", async () => {
                const data = crypto.randomBytes(100);
                const { prepare, downloaded } = download(data);
                let releasedEarlier: boolean | undefined;
                let later: BdxProtocol.Registration | undefined;
                await bdxTransfer({
                    prepare,
                    observeResponder: (_session, { bdxProtocol, peer, storage, config, registration }) => {
                        later = bdxProtocol.enablePeerForScope(peer, storage, config);
                        releasedEarlier = registration.release();
                    },
                    validate: async (clientStorage, _serverStorage, { clientError }) => {
                        expect(releasedEarlier).equals(false);
                        expect(clientError).equals(undefined);
                        expect(downloaded(clientStorage)).deep.equals(data);
                        expect(later?.release()).equals(true);
                    },
                });
            });

            it("transfers an enabled file with an allowed Init message", async () => {
                const data = crypto.randomBytes(100);

                let fd: PersistedFileDesignator;
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        fd = new PersistedFileDesignator("data", clientStorage);
                        if (data !== undefined) {
                            writeBlob(serverStorage, "data", data);
                        }

                        return {
                            bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                            serverLimits: {
                                allowedInitMessages: [BdxMessageType.ReceiveInit],
                                fileDesignators: [fd.text],
                            },
                        };
                    },
                    validate: async (clientStorage, _serverStorage, { clientError }) => {
                        expect(clientError).equals(undefined);
                        expect(readBlob(clientStorage, fd.blobName)).deep.equals(data);
                    },
                });
            });
        });

        it("Request a file from peer that is larger than the data", async () => {
            const data = crypto.randomBytes(100);

            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(serverStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                        expectedInitialMessageType: BdxMessageType.ReceiveInit,
                    };
                },
                clientExchangeManipulator: message => {
                    if (message.payloadHeader.messageType === BdxMessageType.ReceiveInit) {
                        const data = BdxReceiveInitMessage.decode(message.payload);
                        data.maxLength = 300;
                        message.payload = BdxReceiveInitMessage.encode(data);
                    }
                    return message;
                },
                validate: async (clientStorage, _serverStorage, { clientError }) => {
                    expect(clientError instanceof BdxStatusResponseError).equals(true);
                    expect(clientError.protocolStatusCode).equals(BdxStatusCode.LengthTooLarge);

                    expect(clientStorage.blobDriver.has(clientStorage.baseContexts, fd.text)).equals(false);
                },
            });
        });

        it("Request a file from peer that is larger than the data using startOffset", async () => {
            const data = crypto.randomBytes(100);

            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(serverStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asReceiver(messenger, { fileDesignator: fd }),
                        expectedInitialMessageType: BdxMessageType.ReceiveInit,
                    };
                },
                clientExchangeManipulator: message => {
                    if (message.payloadHeader.messageType === BdxMessageType.ReceiveInit) {
                        const data = BdxReceiveInitMessage.decode(message.payload);
                        data.maxLength = 100;
                        data.startOffset = 50;
                        message.payload = BdxReceiveInitMessage.encode(data);
                    }
                    return message;
                },
                validate: async (clientStorage, _serverStorage, { clientError }) => {
                    expect(clientError instanceof BdxStatusResponseError).equals(true);
                    expect(clientError.protocolStatusCode).equals(BdxStatusCode.LengthTooLarge);

                    expect(clientStorage.blobDriver.has(clientStorage.baseContexts, fd.text)).equals(false);
                },
            });
        });

        it("Unexpected Blockcounter in request with SenderDriver", async () => {
            const data = crypto.randomBytes(256);

            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(clientStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                        expectedInitialMessageType: BdxMessageType.SendInit,
                    };
                },
                clientExchangeManipulator: message => {
                    if (message.payloadHeader.messageType === BdxMessageType.BlockEof) {
                        const data = BdxBlockEofMessage.decode(message.payload);
                        data.blockCounter++;
                        message.payload = BdxBlockEofMessage.encode(data);
                    }
                    return message;
                },
                validate: async (_clientStorage, serverStorage, { serverExchangeData, clientError }) => {
                    expect(clientError instanceof BdxStatusResponseError).equals(true);
                    expect(clientError.protocolStatusCode).equals(BdxStatusCode.BadBlockCounter);

                    expect(serverExchangeData[1].type).equals(SecureMessageType.StatusReport);
                    expect(serverExchangeData[1].data.generalStatus).equals(GeneralStatusCode.Failure);
                    expect(serverExchangeData[1].data.protocolStatus).equals(BdxStatusCode.BadBlockCounter);

                    expect(serverStorage.blobDriver.has(serverStorage.baseContexts, fd.text)).equals(false);
                },
            });
        });

        it("BlockQueryWithSkip skipping bytes but end errors because of too less data", async () => {
            const data = crypto.randomBytes(2048);

            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(clientStorage, "data", data);

                    return {
                        bdxClient: BdxClient.asSender(messenger, {
                            fileDesignator: fd,
                            preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                        }),
                        expectedInitialMessageType: BdxMessageType.SendInit,
                    };
                },
                serverExchangeManipulator: message => {
                    if (message.payloadHeader.messageType === BdxMessageType.BlockQuery) {
                        const data = BdxBlockQueryMessage.decode(message.payload);
                        // Manipulate the second BlockQuery to also Skip over bytes
                        if (data.blockCounter === 1) {
                            const skipQuery: BdxBlockQueryWithSkip = {
                                blockCounter: data.blockCounter,
                                bytesToSkip: 100,
                            };
                            message.payload = BdxBlockQueryWithSkipMessage.encode(skipQuery);
                            message.payloadHeader.messageType = BdxMessageType.BlockQueryWithSkip;
                        }
                    }
                    return message;
                },
                validate: async (
                    _clientStorage,
                    serverStorage,
                    { clientExchangeData, serverExchangeData, clientError },
                ) => {
                    expect(clientError instanceof BdxError).equals(true);
                    expect(clientError.code).equals(BdxStatusCode.LengthTooShort);

                    expect(clientExchangeData.length).equals(4);
                    expect(serverExchangeData.length).equals(4);

                    expect(clientExchangeData[0].type).equals(BdxMessageType.SendInit);
                    expect(clientExchangeData[0].data).deep.equals({
                        transferProtocol: {
                            version: 0,
                            senderDrive: false,
                            receiverDrive: true,
                            asynchronousTransfer: false,
                        },
                        maxBlockSize: 966,
                        fileDesignator: fd.bytes,
                        maxLength: 2048,
                        metaData: undefined,
                        startOffset: undefined,
                    });

                    expect(serverExchangeData[0].type).equals(BdxMessageType.SendAccept);
                    expect(serverExchangeData[0].data).deep.equals({
                        transferControl: {
                            version: 0,
                            senderDrive: false,
                            receiverDrive: true,
                            asynchronousTransfer: false,
                        },
                        maxBlockSize: 966,
                        metaData: undefined,
                    });

                    expect(serverExchangeData[1].type).equals(BdxMessageType.BlockQuery);
                    expect(serverExchangeData[1].data.blockCounter).equals(0);

                    expect(clientExchangeData[1].type).equals(BdxMessageType.Block);
                    expect(clientExchangeData[1].data.blockCounter).equals(0);
                    expect(clientExchangeData[1].data.data.length).equals(966);
                    expect(clientExchangeData[1].data.data).deep.equals(Bytes.of(data).slice(0, 966));

                    expect(serverExchangeData[2].type).equals(BdxMessageType.BlockQuery); // Original is stored, so not manipulated type
                    expect(serverExchangeData[2].data.blockCounter).equals(1);

                    expect(clientExchangeData[2].type).equals(BdxMessageType.Block);
                    expect(clientExchangeData[2].data.blockCounter).equals(1);
                    expect(clientExchangeData[2].data.data.length).equals(966);
                    expect(clientExchangeData[2].data.data).deep.equals(Bytes.of(data).slice(1066, 1066 + 966));

                    expect(serverExchangeData[3].type).equals(BdxMessageType.BlockQuery);
                    expect(serverExchangeData[3].data.blockCounter).equals(2);

                    expect(clientExchangeData[3].type).equals(SecureMessageType.StatusReport);
                    expect(clientExchangeData[3].data.generalStatus).equals(GeneralStatusCode.Failure);
                    expect(clientExchangeData[3].data.protocolStatus).equals(BdxStatusCode.LengthTooShort);

                    expect(serverStorage.blobDriver.has(serverStorage.baseContexts, fd.text)).equals(false);
                },
            });
        });
    });

    describe("Peer input validation", () => {
        /** Receives 2048 bytes as Receiver-Driver, like an OTA requestor, from a responder whose messages are changed. */
        async function receiveFromManipulatedPeer(params: {
            serverExchangeManipulator: (message: Message) => Message;
            validate: (meta: {
                clientExchangeData: MessageRecords[];
                clientError?: any;
                received?: Uint8Array;
            }) => void;
            maxBlockSize?: number;
            maxTransferSize?: number;
        }) {
            const data = crypto.randomBytes(2048);
            let fd: PersistedFileDesignator;
            await bdxTransfer({
                prepare: async (clientStorage, serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(serverStorage, "data", data);
                    return {
                        bdxClient: BdxClient.asReceiver(messenger, {
                            fileDesignator: fd,
                            preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            maxBlockSize: params.maxBlockSize,
                            maxTransferSize: params.maxTransferSize,
                        }),
                        expectedInitialMessageType: BdxMessageType.ReceiveInit,
                    };
                },
                serverExchangeManipulator: params.serverExchangeManipulator,
                validate: (clientStorage, _serverStorage, { clientExchangeData, clientError }) =>
                    params.validate({
                        clientExchangeData,
                        clientError,
                        received: readBlob(clientStorage, fd.blobName),
                    }),
            });
        }

        function withReceiveAcceptLength(length: number) {
            return (message: Message) => {
                if (message.payloadHeader.messageType === BdxMessageType.ReceiveAccept) {
                    const { message: accept } = BdxMessage.decode(BdxMessageType.ReceiveAccept, message.payload);
                    message.payload = BdxMessage.encode({
                        kind: BdxMessageType.ReceiveAccept,
                        message: { ...accept, length },
                    });
                }
                return message;
            };
        }

        function expectStatusSent(records: MessageRecords[], code: BdxStatusCode) {
            const last = records[records.length - 1];
            expect(last.type).equals(SecureMessageType.StatusReport);
            expect(last.data.generalStatus).equals(GeneralStatusCode.Failure);
            expect(last.data.protocolStatus).equals(code);
        }

        describe("transfer length", () => {
            it("rejects a Block that overruns the definite length before writing it", async () => {
                await receiveFromManipulatedPeer({
                    serverExchangeManipulator: withReceiveAcceptLength(1000),
                    validate: ({ clientExchangeData, clientError, received }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.LengthMismatch);
                        // Only the first block of 966 bytes fits into the 1000 bytes and reaches the stream
                        expect(clientError.bytesTransferred).equals(966);
                        expect(clientExchangeData.map(({ type }) => type)).deep.equals([
                            BdxMessageType.ReceiveInit,
                            BdxMessageType.BlockQuery,
                            BdxMessageType.BlockQuery,
                            SecureMessageType.StatusReport,
                        ]);
                        expectStatusSent(clientExchangeData, BdxStatusCode.LengthMismatch);
                        expect(received).undefined;
                    },
                });
            });

            it("rejects a BlockEof that ends before the definite length", async () => {
                await receiveFromManipulatedPeer({
                    serverExchangeManipulator: withReceiveAcceptLength(3000),
                    validate: ({ clientExchangeData, clientError, received }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.LengthMismatch);
                        expectStatusSent(clientExchangeData, BdxStatusCode.LengthMismatch);
                        expect(received).undefined;
                    },
                });
            });

            it("treats a wide-range ReceiveAccept length of 0 as no definite length", async () => {
                await receiveFromManipulatedPeer({
                    serverExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.ReceiveAccept) {
                            const { message: accept } = BdxMessage.decode(
                                BdxMessageType.ReceiveAccept,
                                message.payload,
                            );
                            message.payload = BdxMessage.encode({
                                kind: BdxMessageType.ReceiveAccept,
                                message: { ...accept, length: 0n },
                            });
                        }
                        return message;
                    },
                    validate: ({ clientError, received }) => {
                        expect(clientError).undefined;
                        expect(received?.byteLength).equals(2048);
                    },
                });
            });

            it("treats a wide-range SendInit length of 0 as no definite length", async () => {
                let initMaxLength: number | bigint | undefined = -1;
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", crypto.randomBytes(256));
                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    clientExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.SendInit) {
                            const init = BdxReceiveInitMessage.decode(message.payload);
                            message.payload = BdxReceiveInitMessage.encode({ ...init, maxLength: 0n });
                        }
                        return message;
                    },
                    observeResponder: session => {
                        initMaxLength = session.initMessage?.maxLength;
                    },
                    validate: (_clientStorage, _serverStorage, { clientError }) => {
                        expect(clientError).undefined;
                    },
                });
                expect(initMaxLength).undefined;
            });

            it("rejects a ReceiveAccept whose definite length exceeds the maximum transfer size", async () => {
                await receiveFromManipulatedPeer({
                    maxTransferSize: 1000,
                    serverExchangeManipulator: withReceiveAcceptLength(2048),
                    validate: ({ clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.LengthTooLarge);
                        expect(clientExchangeData.map(({ type }) => type)).deep.equals([
                            BdxMessageType.ReceiveInit,
                            SecureMessageType.StatusReport,
                        ]);
                        expectStatusSent(clientExchangeData, BdxStatusCode.LengthTooLarge);
                    },
                });
            });

            it("ends a transfer without definite length that exceeds the maximum transfer size", async () => {
                await receiveFromManipulatedPeer({
                    maxTransferSize: 1000,
                    serverExchangeManipulator: message => message,
                    validate: ({ clientExchangeData, clientError, received }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.LengthTooLarge);
                        expect(clientError.bytesTransferred).equals(966);
                        expectStatusSent(clientExchangeData, BdxStatusCode.LengthTooLarge);
                        expect(received).undefined;
                    },
                });
            });

            it("completes a transfer without definite length of exactly the maximum transfer size", async () => {
                await receiveFromManipulatedPeer({
                    maxTransferSize: 2048,
                    serverExchangeManipulator: message => message,
                    validate: ({ clientError, received }) => {
                        expect(clientError).undefined;
                        expect(received?.byteLength).equals(2048);
                    },
                });
            });

            it("logs at debug when the peer ends a transfer with a status", async () => {
                const logs = await captureLogs(() =>
                    receiveFromManipulatedPeer({
                        serverExchangeManipulator: withReceiveAcceptLength(1000),
                        validate: ({ clientError }) => {
                            expect(clientError).instanceOf(BdxError);
                            expect(clientError.code).equals(BdxStatusCode.LengthMismatch);
                        },
                    }),
                );
                const failures = logs.filter(
                    ({ facility, text }) => facility === "BdxProtocol" && text.includes("BDX transfer"),
                );
                expect(failures.map(({ text }) => text.includes("DEBUG"))).deep.equals([true]);
                expect(failures.map(({ values }) => values[1] instanceof BdxStatusResponseError)).deep.equals([true]);
            });

            /** Sends 2048 bytes with a SendInit to a responder, changing the DEFLEN of the SendInit on the wire. */
            async function sendWithInitLength(
                maxLength: number,
                serverLimits: BdxProtocol.Config,
                validate: (meta: { serverExchangeData: MessageRecords[]; clientError?: any }) => void,
            ) {
                const data = crypto.randomBytes(2048);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                            serverLimits,
                        };
                    },
                    clientExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.SendInit) {
                            const init = BdxReceiveInitMessage.decode(message.payload);
                            message.payload = BdxReceiveInitMessage.encode({ ...init, maxLength });
                        }
                        return message;
                    },
                    validate: (_clientStorage, _serverStorage, { serverExchangeData, clientError }) =>
                        validate({ serverExchangeData, clientError }),
                });
            }

            it("holds an upload to the definite length of the SendInit and logs the failure at debug", async () => {
                const logs = await captureLogs(() =>
                    sendWithInitLength(1000, {}, ({ serverExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxStatusResponseError);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.LengthMismatch);
                        expectStatusSent(serverExchangeData, BdxStatusCode.LengthMismatch);
                    }),
                );
                const failures = logs.filter(
                    ({ facility, text }) => facility === "BdxProtocol" && text.includes("BDX transfer"),
                );
                expect(failures.map(({ text }) => text.includes("DEBUG"))).deep.equals([true]);
            });

            it("refuses a SendInit whose definite length exceeds the maximum transfer size", async () => {
                await sendWithInitLength(2048, { maxTransferSize: 1000 }, ({ serverExchangeData, clientError }) => {
                    expect(clientError).instanceOf(BdxStatusResponseError);
                    expect(clientError.protocolStatusCode).equals(BdxStatusCode.LengthTooLarge);
                    expect(serverExchangeData.map(({ type }) => type)).deep.equals([SecureMessageType.StatusReport]);
                });
            });
        });

        describe("block size", () => {
            for (const kind of [BdxMessageType.Block, BdxMessageType.BlockEof]) {
                it(`rejects a ${BdxMessageType[kind]} longer than the negotiated max block size`, async () => {
                    await receiveFromManipulatedPeer({
                        maxBlockSize: 500,
                        serverExchangeManipulator: message => {
                            if (message.payloadHeader.messageType === kind) {
                                const block = BdxBlockEofMessage.decode(message.payload);
                                message.payload = BdxBlockEofMessage.encode({
                                    ...block,
                                    data: Bytes.concat(block.data, new Uint8Array(501 - block.data.byteLength)),
                                });
                            }
                            return message;
                        },
                        validate: ({ clientExchangeData, clientError, received }) => {
                            expect(clientError).instanceOf(BdxError);
                            expect(clientError.code).equals(BdxStatusCode.BadMessageContent);
                            // Only the four Blocks of 500 bytes before the BlockEof reach the stream
                            expect(clientError.bytesTransferred).equals(kind === BdxMessageType.Block ? 0 : 2000);
                            expectStatusSent(clientExchangeData, BdxStatusCode.BadMessageContent);
                            expect(received).undefined;
                        },
                    });
                });
            }

            it("rejects a Block without data", async () => {
                await receiveFromManipulatedPeer({
                    serverExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.Block) {
                            const block = BdxBlockEofMessage.decode(message.payload);
                            message.payload = BdxBlockEofMessage.encode({ ...block, data: new Uint8Array() });
                        }
                        return message;
                    },
                    validate: ({ clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.BadMessageContent);
                        expect(clientError.bytesTransferred).equals(0);
                        expectStatusSent(clientExchangeData, BdxStatusCode.BadMessageContent);
                    },
                });
            });

            it("accepts a Block of the negotiated max block size", async () => {
                await receiveFromManipulatedPeer({
                    maxBlockSize: 500,
                    serverExchangeManipulator: message => message,
                    validate: ({ clientError, received }) => {
                        expect(clientError).undefined;
                        expect(received?.byteLength).equals(2048);
                    },
                });
            });
        });

        describe("*Accept", () => {
            /** Rewrites the Transfer Control octet, the first of an *Accept, as a peer sends it. */
            function withAcceptTransferControl(kind: BdxMessageType, transferControl: number) {
                return (message: Message) => {
                    if (message.payloadHeader.messageType === kind) {
                        const payload = Bytes.of(message.payload).slice();
                        payload[0] = transferControl;
                        message.payload = payload;
                    }
                    return message;
                };
            }

            it("rejects a SendAccept that sets two transfer modes", async () => {
                const data = crypto.randomBytes(2048);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    serverExchangeManipulator: withAcceptTransferControl(BdxMessageType.SendAccept, 0x30),
                    validate: (_clientStorage, _serverStorage, { clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.BadMessageContent);
                        expectStatusSent(clientExchangeData, BdxStatusCode.BadMessageContent);
                    },
                });
            });

            /** Sends 2048 bytes as Sender-Driver, proposing only that mode, and changes the SendAccept on the wire. */
            async function sendWithAcceptTransferControl(
                transferControl: number,
                validate: (meta: { clientExchangeData: MessageRecords[]; clientError?: any }) => void,
            ) {
                const data = crypto.randomBytes(2048);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, {
                                fileDesignator: fd,
                                preferredDriverModes: [Flow.DriverMode.SenderDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    serverExchangeManipulator: withAcceptTransferControl(BdxMessageType.SendAccept, transferControl),
                    validate: (_clientStorage, _serverStorage, { clientExchangeData, clientError }) =>
                        validate({ clientExchangeData, clientError }),
                });
            }

            it("rejects a SendAccept that sets no transfer mode", async () => {
                await sendWithAcceptTransferControl(0x00, ({ clientExchangeData, clientError }) => {
                    expect(clientError).instanceOf(BdxError);
                    expect(clientError.code).equals(BdxStatusCode.BadMessageContent);
                    expectStatusSent(clientExchangeData, BdxStatusCode.BadMessageContent);
                });
            });

            it("rejects a SendAccept with Receiver-Drive when only Sender-Drive was proposed", async () => {
                await sendWithAcceptTransferControl(0x20, ({ clientExchangeData, clientError }) => {
                    expect(clientError).instanceOf(BdxError);
                    expect(clientError.code).equals(BdxStatusCode.TransferMethodNotSupported);
                    expectStatusSent(clientExchangeData, BdxStatusCode.TransferMethodNotSupported);
                });
            });

            it("rejects a ReceiveAccept with asynchronous transfer, which was not proposed", async () => {
                await receiveFromManipulatedPeer({
                    serverExchangeManipulator: withAcceptTransferControl(BdxMessageType.ReceiveAccept, 0x40),
                    validate: ({ clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.TransferMethodNotSupported);
                        expectStatusSent(clientExchangeData, BdxStatusCode.TransferMethodNotSupported);
                    },
                });
            });

            it("rejects a ReceiveAccept with a transfer mode that was not proposed", async () => {
                await receiveFromManipulatedPeer({
                    serverExchangeManipulator: withAcceptTransferControl(BdxMessageType.ReceiveAccept, 0x10),
                    validate: ({ clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.TransferMethodNotSupported);
                        expect(clientExchangeData.map(({ type }) => type)).deep.equals([
                            BdxMessageType.ReceiveInit,
                            SecureMessageType.StatusReport,
                        ]);
                        expectStatusSent(clientExchangeData, BdxStatusCode.TransferMethodNotSupported);
                    },
                });
            });

            it("rejects a SendAccept whose max block size exceeds the proposed one", async () => {
                const data = crypto.randomBytes(2048);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    serverExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.SendAccept) {
                            const { message: accept } = BdxMessage.decode(BdxMessageType.SendAccept, message.payload);
                            message.payload = BdxMessage.encode({
                                kind: BdxMessageType.SendAccept,
                                message: { ...accept, maxBlockSize: 967 },
                            });
                        }
                        return message;
                    },
                    validate: (_clientStorage, _serverStorage, { clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.BadMessageContent);
                        expect(clientExchangeData.map(({ type }) => type)).deep.equals([
                            BdxMessageType.SendInit,
                            SecureMessageType.StatusReport,
                        ]);
                    },
                });
            });
        });

        describe("malformed and unexpected messages", () => {
            /** Sends 2048 bytes as Sender-Driver while `serverExchangeManipulator` changes what the responder answers. */
            async function sendToManipulatedPeer(
                serverExchangeManipulator: (message: Message) => Message,
                validate: (meta: { clientExchangeData: MessageRecords[]; clientError?: any }) => void,
            ) {
                const data = crypto.randomBytes(2048);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    serverExchangeManipulator,
                    validate: (_clientStorage, _serverStorage, { clientExchangeData, clientError }) =>
                        validate({ clientExchangeData, clientError }),
                });
            }

            it("answers a truncated BlockAck with BAD_MESSAGE_CONTENTS", async () => {
                await sendToManipulatedPeer(
                    message => {
                        if (message.payloadHeader.messageType === BdxMessageType.BlockAck) {
                            message.payload = Bytes.of(message.payload).slice(0, 2);
                        }
                        return message;
                    },
                    ({ clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.BadMessageContent);
                        expectStatusSent(clientExchangeData, BdxStatusCode.BadMessageContent);
                    },
                );
            });

            it("answers a BlockQuery with an unexpected block counter with BAD_BLOCK_COUNTER", async () => {
                const data = crypto.randomBytes(2048);
                await bdxTransfer({
                    prepare: async (clientStorage, serverStorage, messenger) => {
                        writeBlob(serverStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asReceiver(messenger, {
                                fileDesignator: new PersistedFileDesignator("data", clientStorage),
                                preferredDriverModes: [Flow.DriverMode.ReceiverDrive],
                            }),
                            expectedInitialMessageType: BdxMessageType.ReceiveInit,
                        };
                    },
                    clientExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.BlockQuery) {
                            message.payload = BdxMessage.encode({
                                kind: BdxMessageType.BlockQuery,
                                message: { blockCounter: 1 },
                            });
                        }
                        return message;
                    },
                    validate: (_clientStorage, _serverStorage, { serverExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxStatusResponseError);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.BadBlockCounter);
                        expectStatusSent(serverExchangeData, BdxStatusCode.BadBlockCounter);
                    },
                });
            });

            it("answers a message of an unexpected type with UNEXPECTED_MESSAGE", async () => {
                await sendToManipulatedPeer(
                    message => {
                        if (message.payloadHeader.messageType === BdxMessageType.BlockAck) {
                            message.payloadHeader.messageType = BdxMessageType.BlockQuery;
                        }
                        return message;
                    },
                    ({ clientExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxError);
                        expect(clientError.code).equals(BdxStatusCode.UnexpectedMessage);
                        expectStatusSent(clientExchangeData, BdxStatusCode.UnexpectedMessage);
                    },
                );
            });

            it("answers a SendInit whose file designator is longer than the message with BAD_MESSAGE_CONTENTS", async () => {
                const data = crypto.randomBytes(256);
                await bdxTransfer({
                    prepare: async (clientStorage, _serverStorage, messenger) => {
                        const fd = new PersistedFileDesignator("data", clientStorage);
                        writeBlob(clientStorage, "data", data);
                        return {
                            bdxClient: BdxClient.asSender(messenger, { fileDesignator: fd }),
                            expectedInitialMessageType: BdxMessageType.SendInit,
                        };
                    },
                    clientExchangeManipulator: message => {
                        if (message.payloadHeader.messageType === BdxMessageType.SendInit) {
                            const payload = Bytes.of(message.payload);
                            message.payload = payload.slice(0, payload.byteLength - 2);
                        }
                        return message;
                    },
                    validate: (_clientStorage, _serverStorage, { serverExchangeData, clientError }) => {
                        expect(clientError).instanceOf(BdxStatusResponseError);
                        expect(clientError.protocolStatusCode).equals(BdxStatusCode.BadMessageContent);
                        expect(serverExchangeData.map(({ type }) => type)).deep.equals([
                            SecureMessageType.StatusReport,
                        ]);
                    },
                });
            });
        });
    });

    describe("BdxSessionConfiguration", () => {
        for (const maxTransferSize of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
            it(`refuses a maxTransferSize of ${maxTransferSize}`, () => {
                const storage = new ScopedStorage(new MemoryBlobStorageDriver(), ["Client"], "ota");
                expect(
                    () =>
                        new BdxSessionConfiguration({
                            isSender: false,
                            fileDesignator: new PersistedFileDesignator("data", storage),
                            maxTransferSize,
                        }),
                ).throws(ImplementationError, "Max transfer size must be a finite number greater than 0");
            });
        }
    });

    describe("BdxMessenger cancel", () => {
        const reason = new BdxError("Transfer cancelled", BdxStatusCode.TransferFailedUnknownError);

        it("ends a read that waits for a message", async () => {
            const exchange = new ProtocolMocks.Exchange({ protocolId: BDX_PROTOCOL_ID });
            const messenger = new BdxMessenger(exchange);
            const read = messenger.readBlockQuery();
            messenger.cancel(reason);
            await expect(read).rejectedWith(reason);
            await exchange.destroy();
        });

        it("ends a read with a message already queued", async () => {
            const exchange = new ProtocolMocks.Exchange({ protocolId: BDX_PROTOCOL_ID });
            const messenger = new BdxMessenger(exchange);
            await exchange.writeStatus();
            messenger.cancel(reason);
            await expect(messenger.readBlockQuery()).rejectedWith(reason);
            await exchange.destroy();
        });

        it("ends a read that took a queued message before the cancel", async () => {
            const exchange = new ProtocolMocks.Exchange({ protocolId: BDX_PROTOCOL_ID });
            const messenger = new BdxMessenger(exchange);
            await exchange.writeStatus();
            const read = messenger.readBlockQuery();
            messenger.cancel(reason);
            await expect(read).rejectedWith(reason);
            await exchange.destroy();
        });
    });

    describe("BdxSession getters", () => {
        it("sessionId and sessionActiveTimestamp are accessible after transfer completes", async () => {
            const data = crypto.randomBytes(256);

            let fd: PersistedFileDesignator;
            let bdxClientRef: BdxClient;
            await bdxTransfer({
                prepare: async (clientStorage, _serverStorage, messenger) => {
                    fd = new PersistedFileDesignator("data", clientStorage);
                    writeBlob(clientStorage, "data", data);

                    const bdxClient = BdxClient.asSender(messenger, { fileDesignator: fd });
                    bdxClientRef = bdxClient;
                    return {
                        bdxClient,
                        expectedInitialMessageType: BdxMessageType.SendInit,
                    };
                },
                validate: async (_clientStorage, _serverStorage, { clientExchangeData }) => {
                    // Verify that sessionId returns a non-negative number
                    const sessionId = bdxClientRef.session.session.id;
                    expect(typeof sessionId).equals("number");
                    expect(sessionId).greaterThanOrEqual(0);

                    // Verify that sessionActiveTimestamp returns a timestamp (number)
                    const activeTimestamp = bdxClientRef.session.session.activeTimestamp;
                    expect(typeof activeTimestamp).equals("number");
                    expect(activeTimestamp).greaterThanOrEqual(0);

                    // Verify that at least one message was transferred
                    expect(clientExchangeData.length).greaterThan(0);
                },
            });
        });
    });
});
