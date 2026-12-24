/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { BleDisconnectedError } from "#ble/Ble.js";
import { MatterBle } from "#ble/BleConsts.js";
import { BtpFlowError, BtpProtocolError, BtpSessionHandler } from "#ble/BtpSessionHandler.js";
import { BtpCodec } from "#codec/BtpCodec.js";
import { Bytes, createPromise, ImplementationError } from "@matter/general";

describe("BtpSessionHandler", () => {
    before(MockTime.enable);

    describe("Test Handshake", () => {
        it("handles a correct Handshake", async () => {
            const handshakeRequest = Bytes.fromHex("656c04000000b90006");
            const { promise: writeBlePromise, resolver } = createPromise<Bytes>();

            let allowClose = false;
            const btpSession = await BtpSessionHandler.createFromHandshakeRequest(
                100,
                handshakeRequest,
                async dataToWrite => {
                    resolver(dataToWrite);
                },
                async () => {
                    if (!allowClose) throw new Error("Should not be called");
                },
                async _matterMessageToHandle => {
                    throw new Error("Should not be called");
                },
            );

            const result = await writeBlePromise;

            expect(result).deep.equal(Bytes.fromHex("656c04640006"));

            allowClose = true;
            await btpSession.close();
        });

        it("handles a zero attMtu in Handshake", async () => {
            const handshakeRequest = Bytes.fromHex("656c04000000000006");
            const { promise: writeBlePromise, resolver } = createPromise<Bytes>();

            let allowClose = false;
            const btpSession = await BtpSessionHandler.createFromHandshakeRequest(
                100,
                handshakeRequest,
                async dataToWrite => {
                    resolver(dataToWrite);
                },
                async () => {
                    if (!allowClose) throw new Error("Should not be called");
                },
                async _matterMessageToHandle => {
                    throw new Error("Should not be called");
                },
            );

            const result = await writeBlePromise;

            expect(result).deep.equal(Bytes.fromHex("656c04640006"));

            allowClose = true;
            await btpSession.close();
        });

        it("handles a undefined maxDataSize in Handshake", async () => {
            const handshakeRequest = Bytes.fromHex("656c04000000000006");
            const { promise: writeBlePromise, resolver } = createPromise<Bytes>();

            let allowClose = false;
            const btpSession = await BtpSessionHandler.createFromHandshakeRequest(
                undefined,
                handshakeRequest,
                async dataToWrite => {
                    resolver(dataToWrite);
                },
                async () => {
                    if (!allowClose) throw new Error("Should not be called");
                },
                async _matterMessageToHandle => {
                    throw new Error("Should not be called");
                },
            );

            const result = await writeBlePromise;

            expect(result).deep.equal(Bytes.fromHex("656c04140006"));

            allowClose = true;
            await btpSession.close();
        });

        /** Disconnect callback for a rejected handshake; the caller owns closing, so the factory must not call it. */
        function countingDisconnect() {
            const disconnect = {
                calls: 0,
                callback: async () => {
                    disconnect.calls++;
                },
            };
            return disconnect;
        }

        function peripheralFromRequest(hex: string, disconnect: () => Promise<void>) {
            return BtpSessionHandler.createFromHandshakeRequest(
                100,
                Bytes.fromHex(hex),
                async () => {
                    throw new Error("Should not be called");
                },
                disconnect,
                async () => {
                    throw new Error("Should not be called");
                },
            );
        }

        function centralFromResponse(hex: string, disconnect: () => Promise<void>) {
            return BtpSessionHandler.createAsCentral(
                Bytes.fromHex(hex),
                async () => {},
                disconnect,
                async () => {},
                MatterBle.MAXIMUM_BTP_MTU,
            );
        }

        it("rejects a handshake request without a shared BTP version and leaves closing to the caller", async () => {
            const disconnect = countingDisconnect();
            await expect(peripheralFromRequest("656c05000000000006", disconnect.callback)).rejectedWith(
                BtpProtocolError,
                "No supported BTP version found in 5",
            );
            expect(disconnect.calls).equal(0);
        });

        it("characterization: rejects a handshake request that cannot be decoded without writing a response", async () => {
            const malformed = [
                "006c04000000b90006", // wrong header
                "65ff04000000b90006", // wrong opcode
                "656c00000000b90006", // empty version list
            ];
            for (const hex of malformed) {
                const disconnect = countingDisconnect();
                await expect(peripheralFromRequest(hex, disconnect.callback)).rejectedWith(BtpProtocolError);
                expect(disconnect.calls).equal(0);
            }
        });

        it("rejects a handshake response with selected window size 0 and leaves closing to the caller", async () => {
            const disconnect = countingDisconnect();
            await expect(centralFromResponse("656c04f40000", disconnect.callback)).rejectedWith(
                BtpProtocolError,
                "window size of 0",
            );
            expect(disconnect.calls).equal(0);
        });

        it("rejects a handshake response with a segment size below the minimum and leaves closing to the caller", async () => {
            const disconnect = countingDisconnect();
            await expect(centralFromResponse("656c04050004", disconnect.callback)).rejectedWith(
                BtpProtocolError,
                "below the minimum",
            );
            expect(disconnect.calls).equal(0);
        });

        it("accepts a central handshake response with the minimum segment size", async () => {
            const central = await centralFromResponse("656c04060004", async () => {});
            await central.close();
        });
    });

    describe("Test Matter Message handling", () => {
        let btpSessionHandler: BtpSessionHandler | undefined;

        let onWriteBleCallback = (_dataToWrite: Bytes): Promise<void> => {
            throw new Error("Should not be called");
        };

        let onDisconnectBleCallback = (): Promise<void> => {
            throw new Error("Should not be called");
        };

        let onHandleMatterMessageCallback = async (_matterMessage: Bytes): Promise<void> => {
            throw new Error("Should not be called");
        };

        // Each test gets his own btpSessionHandler with a successfully done handshake
        // callback can be overridden
        beforeEach(async () => {
            const { promise: localWriteBlePromise, resolver: localWriteBleResolver } = createPromise<Bytes>();

            onWriteBleCallback = async (dataToWrite: Bytes) => {
                localWriteBleResolver(dataToWrite);
            };

            const handshakeRequest = Bytes.fromHex("656c04000000b90006");

            btpSessionHandler = await BtpSessionHandler.createFromHandshakeRequest(
                20,
                handshakeRequest,
                async dataToWrite => {
                    await onWriteBleCallback(dataToWrite);
                },
                async () => {
                    await onDisconnectBleCallback();
                },
                async (matterMessage: Bytes) => {
                    await onHandleMatterMessageCallback(matterMessage);
                },
            );

            const result = await localWriteBlePromise;
            expect(result).deep.equal(Bytes.fromHex("656c04140006"));
        });

        afterEach(async () => {
            await btpSessionHandler?.close();
        });

        it("disconnect when incoming message is another handshake", async () => {
            const { promise: disconnectBlePromise, resolver: disconnectBleResolver } = createPromise<void>();

            const matterMessage = Bytes.fromHex("656c04000000b90006");

            onDisconnectBleCallback = async () => {
                disconnectBleResolver();
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage);

            await disconnectBlePromise;
        });

        it("disconnect when incoming message has management opcode", async () => {
            const { promise: disconnectBlePromise, resolver: disconnectBleResolver } = createPromise<void>();

            const matterMessage = Bytes.fromHex("0d6c04000000b90006");

            onDisconnectBleCallback = async () => {
                disconnectBleResolver();
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage);

            await disconnectBlePromise;
        });

        it("handles a correct One segment long Matter Message", async () => {
            const { promise: writeBlePromise, resolver: writeBleResolver } = createPromise<Bytes>();
            const { promise: handleMatterMessagePromise, resolver: handleMatterMessageResolver } =
                createPromise<Bytes>();

            const segmentPayload = Bytes.fromHex("010203040506070809");
            const matterMessage = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: 0,
                    sequenceNumber: 0,
                    messageLength: segmentPayload.byteLength,
                    segmentPayload,
                },
            });

            onHandleMatterMessageCallback = async (matterMessage: Bytes) => {
                handleMatterMessageResolver(matterMessage);
                await btpSessionHandler?.sendMatterMessage(Bytes.fromHex("090807060504030201"));
            };

            onWriteBleCallback = async (dataToWrite: Bytes) => {
                writeBleResolver(dataToWrite);
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage);

            const matterHandlerResult = await handleMatterMessagePromise;
            expect(matterHandlerResult).deep.equal(segmentPayload);

            const result = await writeBlePromise;
            expect(result).deep.equal(Bytes.fromHex("0d00010900090807060504030201"));
        });

        it("received bytes more than fragment size", async () => {
            const { promise: disconnectBlePromise, resolver: disconnectBleResolver } = createPromise<void>();

            const segmentPayload = Bytes.fromHex("01020304050607080901020304050607080901");
            const matterMessage = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: 0,
                    sequenceNumber: 0,
                    messageLength: segmentPayload.byteLength,
                    segmentPayload,
                },
            });

            onDisconnectBleCallback = async () => {
                disconnectBleResolver();
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage);
            await disconnectBlePromise;
        });

        it("Btp packet must not be 0", async () => {
            // change to expect().rejects.throw() when no longer using jasmine expect
            let error;
            try {
                await btpSessionHandler?.sendMatterMessage(Bytes.fromHex(""));
            } catch (e) {
                error = e;
            }
            expect(error).deep.equal(new BtpFlowError("BTP packet must not be empty"));
        });

        it("handles a correct two segment long Matter Message", async () => {
            const { promise: handleMatterMessagePromise, resolver: handleMatterMessageResolver } =
                createPromise<Bytes>();

            const segmentPayload = Bytes.fromHex("01020304050607080901020304050607");
            const segmentPayload1 = Bytes.fromHex("010203040506070809010203040506");
            const promiseResolver = new Array<Bytes>();

            const matterMessage1 = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: false,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: 0,
                    sequenceNumber: 0,
                    messageLength: segmentPayload.byteLength,
                    segmentPayload: segmentPayload1,
                },
            });
            const segmentPayload2 = Bytes.fromHex("07");
            const matterMessage2 = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: false,
                    isEndingSegment: true,
                    isContinuingSegment: true,
                    isBeginningSegment: false,
                },
                payload: {
                    sequenceNumber: 1,
                    segmentPayload: segmentPayload2,
                },
            });

            onHandleMatterMessageCallback = async (matterMessage: Bytes) => {
                handleMatterMessageResolver(matterMessage);
                await btpSessionHandler?.sendMatterMessage(Bytes.fromHex("030201090807060504030201090807060504"));
            };

            onWriteBleCallback = async (dataToWrite: Bytes) => {
                promiseResolver.push(dataToWrite);
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage1);
            await btpSessionHandler?.handleIncomingBleData(matterMessage2);

            const matterHandlerResult = await handleMatterMessagePromise;

            expect(matterHandlerResult).deep.equal(segmentPayload);
            expect(promiseResolver[0]).deep.equal(Bytes.fromHex("0901011200030201090807060504030201090807"));
            expect(promiseResolver[1]).deep.equal(Bytes.fromHex("0602060504"));
        });

        it("triggers timeout as did not send ack within 5 sec", async () => {
            const { promise: writeBlePromise, resolver: writeBleResolver } = createPromise<Bytes>();
            const { promise: handleMatterMessagePromise, resolver: handleMatterMessageResolver } =
                createPromise<Bytes>();

            const segmentPayload = Bytes.fromHex("010203040506070809");
            const matterMessage = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: 0,
                    sequenceNumber: 0,
                    messageLength: segmentPayload.byteLength,
                    segmentPayload,
                },
            });

            onHandleMatterMessageCallback = async (matterMessage: Bytes) => {
                handleMatterMessageResolver(matterMessage);
                MockTime.getTimer("Mock time", 5000, () =>
                    btpSessionHandler?.sendMatterMessage(Bytes.fromHex("090807060504030201")),
                );
            };

            onWriteBleCallback = async (dataToWrite: Bytes) => {
                writeBleResolver(dataToWrite);
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage);
            await MockTime.advance(5000);

            const result = await writeBlePromise;
            const matterHandlerResult = await handleMatterMessagePromise;

            expect(result).deep.equal(Bytes.fromHex("080001"));
            expect(matterHandlerResult).deep.equal(segmentPayload);
        });

        it("triggers timeout as did not receive ack within 15 sec", async () => {
            const { promise: disconnectBlePromise, resolver: disconnectBleResolver } = createPromise<void>();
            const { promise: handleMatterMessagePromise, resolver: handleMatterMessageResolver } =
                createPromise<Bytes>();

            const segmentPayload = Bytes.fromHex("010203040506070809");
            const matterMessage = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: false,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: undefined,
                    sequenceNumber: 0,
                    messageLength: segmentPayload.byteLength,
                    segmentPayload,
                },
            });

            onHandleMatterMessageCallback = async (matterMessage: Bytes) => {
                handleMatterMessageResolver(matterMessage);
                await btpSessionHandler?.sendMatterMessage(Bytes.fromHex("090807060504030201"));
            };

            onDisconnectBleCallback = async () => {
                disconnectBleResolver();
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage); // BLE data coming in

            await handleMatterMessagePromise; // Getting parsed and sent to Matter layer
            await MockTime.advance(15000); // now nothing happens in 15s
            await disconnectBlePromise; // disconnected because of error
        });

        it("payload size and message Length does not match", async () => {
            const { promise: disconnectBlePromise, resolver: disconnectBleResolver } = createPromise<void>();

            const segmentPayload = Bytes.fromHex("010203040506070809");
            const matterMessage = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: 0,
                    sequenceNumber: 0,
                    messageLength: 8,
                    segmentPayload,
                },
            });
            onDisconnectBleCallback = async () => {
                disconnectBleResolver();
            };

            await btpSessionHandler?.handleIncomingBleData(matterMessage);
            await disconnectBlePromise;
        });

        it("handles rounding off sequence numbers", async () => {
            const { promise: writeBlePromise, resolver: writeBleResolver } = createPromise<Bytes>();
            const { promise: handleMatterMessagePromise, resolver: handleMatterMessageResolver } =
                createPromise<Bytes>();

            for (let i = 0; i < 257; i++) {
                const segmentPayload = Bytes.fromHex("010203040506070809");

                const packet = {
                    header: {
                        isHandshakeRequest: false,
                        hasManagementOpcode: false,
                        hasAckNumber: true,
                        isEndingSegment: true,
                        isContinuingSegment: false,
                        isBeginningSegment: true,
                    },
                    payload: {
                        ackNumber: getSequenceNumber(i - 1),
                        sequenceNumber: getSequenceNumber(i - 1),
                        messageLength: segmentPayload.byteLength,
                        segmentPayload,
                    },
                };
                const matterMessage = BtpCodec.encodeBtpPacket(packet);

                onHandleMatterMessageCallback = async (matterMessage: Bytes) => {
                    handleMatterMessageResolver(matterMessage);
                    await btpSessionHandler?.sendMatterMessage(Bytes.fromHex("090807060504030201"));
                };

                onWriteBleCallback = async (dataToWrite: Bytes) => {
                    writeBleResolver(dataToWrite);
                };

                await btpSessionHandler?.handleIncomingBleData(matterMessage);
                const matterHandlerResult = await handleMatterMessagePromise;
                expect(matterHandlerResult).deep.equal(segmentPayload);

                const result = await writeBlePromise;
                expect(result).deep.equal(Bytes.fromHex("0d00010900090807060504030201"));
            }
        });

        it("closes the session without raising when a data write fails because BLE disconnected", async () => {
            let writes = 0;
            onWriteBleCallback = async () => {
                writes++;
                throw new BleDisconnectedError("Disconnected 19");
            };
            let disconnects = 0;
            onDisconnectBleCallback = async () => {
                disconnects++;
            };
            let closed = 0;
            btpSessionHandler!.closed.on(() => {
                closed++;
            });

            await btpSessionHandler!.sendMatterMessage(Bytes.fromHex("090807060504030201"));

            expect(closed).equal(1);
            expect(disconnects).equal(1);
            await expect(btpSessionHandler!.sendMatterMessage(Bytes.fromHex("0102030405060708"))).rejectedWith(
                BtpFlowError,
            );
            expect(writes).equal(1);
        });

        it("closes the session without raising when a stand-alone ack write fails because BLE disconnected", async () => {
            const segmentPayload = Bytes.fromHex("010203040506070809");
            const incomingMsg = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: {
                    ackNumber: 0,
                    sequenceNumber: 0,
                    messageLength: segmentPayload.byteLength,
                    segmentPayload,
                },
            });

            const { promise: handlePromise, resolver: handleResolver } = createPromise<void>();
            onHandleMatterMessageCallback = async () => {
                handleResolver();
            };

            let writes = 0;
            onWriteBleCallback = async () => {
                writes++;
                throw new BleDisconnectedError("Disconnected 19");
            };
            const { promise: closedPromise, resolver: closedResolver } = createPromise<void>();
            btpSessionHandler!.closed.once(() => closedResolver());

            await btpSessionHandler!.handleIncomingBleData(incomingMsg);
            await handlePromise;

            await MockTime.advance(MatterBle.BTP_SEND_ACK_TIMEOUT);
            await closedPromise;

            expect(writes).equal(1);
            await expect(btpSessionHandler!.sendMatterMessage(Bytes.fromHex("090807060504030201"))).rejectedWith(
                BtpFlowError,
            );
        });
    });

    describe("Test abort paths", () => {
        let btpSessionHandler: BtpSessionHandler | undefined;
        let onDisconnectBleCallback = (): Promise<void> => {
            throw new Error("Should not be called");
        };

        beforeEach(async () => {
            const { promise: writeBlePromise, resolver: writeBleResolver } = createPromise<Bytes>();
            const handshakeRequest = Bytes.fromHex("656c04000000b90006");
            btpSessionHandler = await BtpSessionHandler.createFromHandshakeRequest(
                20,
                handshakeRequest,
                async dataToWrite => writeBleResolver(dataToWrite),
                async () => await onDisconnectBleCallback(),
                async () => {
                    throw new Error("Should not be called");
                },
            );
            await writeBlePromise;
        });

        afterEach(async () => {
            onDisconnectBleCallback = () => Promise.resolve();
            await btpSessionHandler?.close();
        });

        // §4.19.4.6: a received sequence number must equal the previous + 1 (mod 256).
        it("closes the session on a sequence-number increment violation", async () => {
            const { promise: disconnectPromise, resolver: disconnectResolver } = createPromise<void>();
            onDisconnectBleCallback = async () => disconnectResolver();

            const segmentPayload = Bytes.fromHex("010203");
            const packet = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: { ackNumber: 0, sequenceNumber: 5, messageLength: segmentPayload.byteLength, segmentPayload },
            });

            await btpSessionHandler?.handleIncomingBleData(packet);
            await disconnectPromise;
        });

        // §4.19.4.8: a received ack outside the outstanding (sent-but-unacked) interval is invalid.
        it("closes the session on an out-of-window ack number", async () => {
            const { promise: disconnectPromise, resolver: disconnectResolver } = createPromise<void>();
            onDisconnectBleCallback = async () => disconnectResolver();

            const segmentPayload = Bytes.fromHex("010203");
            const packet = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                // The peripheral has only sent sequence number 0, so an ack for 5 is outside the window.
                payload: { ackNumber: 5, sequenceNumber: 0, messageLength: segmentPayload.byteLength, segmentPayload },
            });

            await btpSessionHandler?.handleIncomingBleData(packet);
            await disconnectPromise;
        });

        // §4.19.4.5: a new beginning segment while a SDU is still being reassembled is a flow error.
        it("closes the session on a beginning segment while reassembly is in progress", async () => {
            const { promise: disconnectPromise, resolver: disconnectResolver } = createPromise<void>();
            onDisconnectBleCallback = async () => disconnectResolver();

            const begin = (sequenceNumber: number) =>
                BtpCodec.encodeBtpPacket({
                    header: {
                        isHandshakeRequest: false,
                        hasManagementOpcode: false,
                        hasAckNumber: true,
                        isEndingSegment: false,
                        isContinuingSegment: false,
                        isBeginningSegment: true,
                    },
                    payload: {
                        ackNumber: 0,
                        sequenceNumber,
                        messageLength: 100,
                        segmentPayload: Bytes.fromHex("0102"),
                    },
                });

            await btpSessionHandler?.handleIncomingBleData(begin(0));
            await btpSessionHandler?.handleIncomingBleData(begin(1));
            await disconnectPromise;
        });

        // §4.19.4.5: a continuing segment without a prior beginning segment is a flow error.
        it("closes the session on a continuing segment without a beginning segment", async () => {
            const { promise: disconnectPromise, resolver: disconnectResolver } = createPromise<void>();
            onDisconnectBleCallback = async () => disconnectResolver();

            const packet = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: false,
                    isContinuingSegment: true,
                    isBeginningSegment: false,
                },
                payload: { ackNumber: 0, sequenceNumber: 0, segmentPayload: Bytes.fromHex("0102") },
            });

            await btpSessionHandler?.handleIncomingBleData(packet);
            await disconnectPromise;
        });

        // §4.19.4.5: the reassembled length must never exceed the declared message length.
        it("closes the session when continuing segments exceed the declared message length", async () => {
            const { promise: disconnectPromise, resolver: disconnectResolver } = createPromise<void>();
            onDisconnectBleCallback = async () => disconnectResolver();

            const begin = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: false,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: { ackNumber: 0, sequenceNumber: 0, messageLength: 3, segmentPayload: Bytes.fromHex("0102") },
            });
            const overflowing = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: false,
                    isEndingSegment: false,
                    isContinuingSegment: true,
                    isBeginningSegment: false,
                },
                payload: { sequenceNumber: 1, segmentPayload: Bytes.fromHex("030405") }, // 2 + 3 > declared 3
            });

            await btpSessionHandler?.handleIncomingBleData(begin);
            await btpSessionHandler?.handleIncomingBleData(overflowing);
            await disconnectPromise;
        });
    });

    describe("Test send-side flow control", () => {
        // A peripheral that sends before receiving any sequenced fragment must not piggyback an acknowledgement
        // (the 255 sentinel is "expecting 0 next", not a received packet).
        it("does not piggyback an ack when the peripheral sends before receiving any data", async () => {
            const writes = new Array<Bytes>();
            let onWrite = (_: Bytes) => {};
            const peripheral = await BtpSessionHandler.createFromHandshakeRequest(
                20,
                Bytes.fromHex("656c04000000b90006"),
                async data => onWrite(data),
                async () => {},
                async () => {
                    throw new Error("Should not be called");
                },
            );
            onWrite = data => {
                writes.push(data);
            };

            await peripheral.sendMatterMessage(Bytes.fromHex("0102030405"));

            expect(writes.length).equal(1);
            expect(BtpCodec.decodeBtpPacket(writes[0]).header.hasAckNumber).equal(false);

            await peripheral.close();
        });

        // §4.19.4.7: a data-only packet must not consume the remote receive window's reserved last slot;
        // it reopens only after an ack arrives.
        it("reserves the last window slot and resumes sending once an ack reopens the window", async () => {
            const writes = new Array<Bytes>();
            // Central session, negotiated window size 4, large ATT_MTU so each message is a single fragment.
            const central = await BtpSessionHandler.createAsCentral(
                Bytes.fromHex("656c04f40004"),
                async data => {
                    writes.push(data);
                },
                async () => {},
                async () => {
                    throw new Error("Should not be called");
                },
                MatterBle.MAXIMUM_BTP_MTU,
            );

            for (let i = 0; i < 6; i++) {
                await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            }

            // Window size 4: three data fragments go out (seq 0,1,2); the fourth slot is reserved.
            expect(writes.length).equal(3);
            expect(writes.map(w => BtpCodec.decodeBtpPacket(w).payload.sequenceNumber)).deep.equal([0, 1, 2]);

            // Peer acknowledges up to sequence number 2, reopening the window.
            const ack = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: true,
                    isEndingSegment: false,
                    isContinuingSegment: false,
                    isBeginningSegment: false,
                },
                payload: { ackNumber: 2, sequenceNumber: 1 },
            });
            await central.handleIncomingBleData(ack);

            // Remaining three queued messages now flush (seq 3,4,5).
            expect(writes.length).equal(6);
            expect(writes.slice(3).map(w => BtpCodec.decodeBtpPacket(w).payload.sequenceNumber)).deep.equal([3, 4, 5]);

            await central.close();
        });

        // §4.19.4.8: once our receive window shrinks to <= the immediate-ack threshold, send a stand-alone ack
        // immediately rather than waiting for the send-ack timer.
        it("sends a stand-alone ack immediately when the local receive window runs low", async () => {
            const writes = new Array<Bytes>();
            let onWrite = (_: Bytes) => {};
            const handshakeRequest = Bytes.fromHex("656c04000000b90006"); // window size 6
            const peripheral = await BtpSessionHandler.createFromHandshakeRequest(
                20,
                handshakeRequest,
                async data => onWrite(data),
                async () => {},
                async () => {
                    throw new Error("Should not be called");
                },
            );
            onWrite = data => {
                writes.push(data);
            };

            const continuing = (sequenceNumber: number) =>
                BtpCodec.encodeBtpPacket({
                    header: {
                        isHandshakeRequest: false,
                        hasManagementOpcode: false,
                        hasAckNumber: false,
                        isEndingSegment: false,
                        isContinuingSegment: sequenceNumber !== 0,
                        isBeginningSegment: sequenceNumber === 0,
                    },
                    payload: {
                        sequenceNumber,
                        messageLength: sequenceNumber === 0 ? 100 : undefined,
                        segmentPayload: Bytes.fromHex("0102"),
                    },
                });

            // Window size 6: free slots fall 5,4,3 — above threshold 2, so no ack yet.
            await peripheral.handleIncomingBleData(continuing(0));
            await peripheral.handleIncomingBleData(continuing(1));
            await peripheral.handleIncomingBleData(continuing(2));
            expect(writes.length).equal(0);

            // Fourth packet drops free slots to 2 (<= threshold): an immediate stand-alone ack is emitted.
            await peripheral.handleIncomingBleData(continuing(3));
            expect(writes.length).equal(1);
            const ack = BtpCodec.decodeBtpPacket(writes[0]);
            expect(ack.header.hasAckNumber).equal(true);
            expect(ack.payload.ackNumber).equal(3);
            expect(ack.payload.segmentPayload.byteLength).equal(0);

            await peripheral.close();
        });

        it("closes the session and re-raises a non-disconnect write error", async () => {
            let writes = 0;
            let disconnects = 0;
            const central = await BtpSessionHandler.createAsCentral(
                Bytes.fromHex("656c04f40005"), // window size 5
                async () => {
                    writes++;
                    throw new Error("boom");
                },
                async () => {
                    disconnects++;
                },
                async () => {
                    throw new Error("Should not be called");
                },
                MatterBle.MAXIMUM_BTP_MTU,
            );

            await expect(central.sendMatterMessage(Bytes.fromHex("0102"))).rejectedWith("boom");
            expect(disconnects).equal(1);

            await expect(central.sendMatterMessage(Bytes.fromHex("0304"))).rejectedWith(BtpFlowError);
            expect(writes).equal(1);
        });

        it("still raises the write error when closing after it fails as well", async () => {
            const central = await BtpSessionHandler.createAsCentral(
                Bytes.fromHex("656c04f40005"),
                async () => {
                    throw new Error("boom");
                },
                async () => {
                    throw new Error("disconnect failed");
                },
                async () => {
                    throw new Error("Should not be called");
                },
                MatterBle.MAXIMUM_BTP_MTU,
            );

            await expect(central.sendMatterMessage(Bytes.fromHex("0102"))).rejectedWith("boom");
        });

        it("rejects a requested segment size that is not an integer or below the minimum", async () => {
            for (const requestedSegmentSize of [Number.NaN, MatterBle.MINIMUM_ATT_MTU - 1]) {
                await expect(
                    BtpSessionHandler.createAsCentral(
                        Bytes.fromHex("656c04f40005"),
                        async () => {},
                        async () => {},
                        async () => {},
                        requestedSegmentSize,
                    ),
                ).rejectedWith(ImplementationError);
            }
        });

        // Regression: a stand-alone ack whose write is still in flight must not let a concurrent data send
        // re-acknowledge the same sequence number (a duplicate ack is rejected by spec-compliant peers).
        it("does not duplicate an acknowledgement when a data send interleaves a pending stand-alone ack", async () => {
            const writes = new Array<Bytes>();
            let hangStandalone = false;
            let releaseStandaloneWrite: (() => void) | undefined;

            let onWrite = (_: Bytes): Promise<void> => Promise.resolve();
            const peripheral = await BtpSessionHandler.createFromHandshakeRequest(
                20,
                Bytes.fromHex("656c04000000b90006"), // window size 6
                async data => onWrite(data),
                async () => {},
                async () => {
                    throw new Error("Should not be called");
                },
            );
            onWrite = data => {
                const decoded = BtpCodec.decodeBtpPacket(data);
                writes.push(data);
                // A stand-alone ack carries no segment payload; hold its write open to force the interleave.
                if (hangStandalone && decoded.payload.segmentPayload.byteLength === 0) {
                    return new Promise<void>(resolve => {
                        releaseStandaloneWrite = resolve;
                    });
                }
                return Promise.resolve();
            };

            const continuing = (sequenceNumber: number) =>
                BtpCodec.encodeBtpPacket({
                    header: {
                        isHandshakeRequest: false,
                        hasManagementOpcode: false,
                        hasAckNumber: false,
                        isEndingSegment: false,
                        isContinuingSegment: sequenceNumber !== 0,
                        isBeginningSegment: sequenceNumber === 0,
                    },
                    payload: {
                        sequenceNumber,
                        messageLength: sequenceNumber === 0 ? 100 : undefined,
                        segmentPayload: Bytes.fromHex("0102"),
                    },
                });

            // Drop the local receive window to the immediate-ack threshold without completing a message.
            await peripheral.handleIncomingBleData(continuing(0));
            await peripheral.handleIncomingBleData(continuing(1));
            await peripheral.handleIncomingBleData(continuing(2));
            expect(writes.length).equal(0);

            // The fourth packet triggers a stand-alone ack whose write we hold open.
            hangStandalone = true;
            const incoming = peripheral.handleIncomingBleData(continuing(3));
            await Promise.resolve();
            expect(writes.length).equal(1); // the stand-alone ack (still in flight)
            expect(BtpCodec.decodeBtpPacket(writes[0]).payload.ackNumber).equal(3);

            // While the ack write is in flight, a data message is queued (not sent concurrently) since the ack
            // holds the send lock.
            const sending = peripheral.sendMatterMessage(Bytes.fromHex("0a0b0c"));
            await Promise.resolve();
            expect(writes.length).equal(1);

            // Once the ack write completes, the queued data is flushed — and must not re-ack sequence number 3.
            releaseStandaloneWrite?.();
            await incoming;
            await sending;

            expect(writes.length).equal(2);
            const dataPacket = BtpCodec.decodeBtpPacket(writes[1]);
            expect(dataPacket.payload.segmentPayload.byteLength).greaterThan(0); // it is the data packet
            expect(dataPacket.header.hasAckNumber).equal(false);

            await peripheral.close();
        });

        // §4.19.4.7 + concurrency: while a data write is in flight, neither an incoming packet nor the send-ack
        // timer may issue a concurrent stand-alone ack write (the in-flight fragment will carry the ack).
        it("does not send a stand-alone ack while a data write is in flight", async () => {
            const writes = new Array<Bytes>();
            let hangData = false;
            let releaseDataWrite: (() => void) | undefined;

            let onWrite = (_: Bytes): Promise<void> => Promise.resolve();
            const peripheral = await BtpSessionHandler.createFromHandshakeRequest(
                20,
                Bytes.fromHex("656c04000000b90006"), // window size 6
                async data => onWrite(data),
                async () => {},
                async () => {}, // accept incoming Matter messages without responding
            );
            onWrite = data => {
                const decoded = BtpCodec.decodeBtpPacket(data);
                writes.push(data);
                if (hangData && decoded.payload.segmentPayload.byteLength > 0) {
                    return new Promise<void>(resolve => {
                        releaseDataWrite = resolve;
                    });
                }
                return Promise.resolve();
            };

            // Start a data send with no pending ack yet; its write hangs, holding sendInProgress.
            hangData = true;
            const sending = peripheral.sendMatterMessage(Bytes.fromHex("0a0b0c"));
            await Promise.resolve();
            expect(writes.length).equal(1);
            expect(BtpCodec.decodeBtpPacket(writes[0]).header.hasAckNumber).equal(false);

            // An incoming data packet now creates a pending ack, but must not write while the data send is in flight.
            const incoming = BtpCodec.encodeBtpPacket({
                header: {
                    isHandshakeRequest: false,
                    hasManagementOpcode: false,
                    hasAckNumber: false,
                    isEndingSegment: true,
                    isContinuingSegment: false,
                    isBeginningSegment: true,
                },
                payload: { sequenceNumber: 0, messageLength: 2, segmentPayload: Bytes.fromHex("0102") },
            });
            await peripheral.handleIncomingBleData(incoming);
            expect(writes.length).equal(1);

            // The send-ack timer firing mid-write must also not produce a concurrent ack.
            await MockTime.advance(MatterBle.BTP_SEND_ACK_TIMEOUT);
            expect(writes.length).equal(1);

            // Once the data write completes, the stranded ack must be flushed (not lost to the one-shot timer).
            releaseDataWrite?.();
            await sending;

            expect(writes.length).equal(2);
            const flushedAck = BtpCodec.decodeBtpPacket(writes[1]);
            expect(flushedAck.header.hasAckNumber).equal(true);
            expect(flushedAck.payload.ackNumber).equal(0);
            expect(flushedAck.payload.segmentPayload.byteLength).equal(0);

            await peripheral.close();
        });

        // §4.19.4.6 + the window guard: outstanding packets that span the 255 -> 0 wrap must be counted by
        // modular distance, so the window neither over-sends nor stalls across the boundary.
        it("transfers many messages correctly while sequence numbers wrap", async () => {
            let peripheral: BtpSessionHandler;
            let central: BtpSessionHandler;
            const received = new Array<Bytes>();
            let centralClosed = false;
            let peripheralClosed = false;

            const { promise: responsePromise, resolver: responseResolver } = createPromise<Bytes>();
            let peripheralReady = false;
            peripheral = await BtpSessionHandler.createFromHandshakeRequest(
                244,
                BtpCodec.encodeBtpHandshakeRequest({ versions: [4], attMtu: 247, clientWindowSize: 8 }),
                async data => {
                    if (!peripheralReady) {
                        responseResolver(data);
                    } else {
                        await central.handleIncomingBleData(data);
                    }
                },
                async () => {
                    peripheralClosed = true;
                },
                async message => {
                    received.push(message);
                },
            );
            const handshakeResponse = await responsePromise;
            peripheralReady = true;

            central = await BtpSessionHandler.createAsCentral(
                handshakeResponse,
                async data => await peripheral.handleIncomingBleData(data),
                async () => {
                    centralClosed = true;
                },
                async () => {
                    throw new Error("Should not be called");
                },
                MatterBle.MAXIMUM_BTP_MTU,
            );

            // Send enough single-fragment messages that the central's sequence number wraps past 255.
            const messages = new Array<Bytes>();
            for (let i = 0; i < 270; i++) {
                const message = Bytes.fromHex("aa" + i.toString(16).padStart(4, "0"));
                messages.push(message);
                await central.sendMatterMessage(message);
            }

            expect(centralClosed).equal(false);
            expect(peripheralClosed).equal(false);
            expect(received.length).equal(messages.length);
            expect(received).deep.equal(messages);

            await central.close();
            await peripheral.close();
        });
    });

    // A single message whose fragment count exceeds the window must stall mid-message and resume once the
    // peer acks, without losing or duplicating any fragment.
    it("resumes a single multi-fragment message that stalls mid-message", async () => {
        let peripheral: BtpSessionHandler;
        let central: BtpSessionHandler;
        const received = new Array<Bytes>();
        let peripheralReady = false;
        const { promise: responsePromise, resolver: responseResolver } = createPromise<Bytes>();

        peripheral = await BtpSessionHandler.createFromHandshakeRequest(
            23, // small ATT_MTU => small fragment size => many fragments per message
            BtpCodec.encodeBtpHandshakeRequest({ versions: [4], attMtu: 23, clientWindowSize: 4 }),
            async data => {
                if (!peripheralReady) {
                    responseResolver(data);
                } else {
                    await central.handleIncomingBleData(data);
                }
            },
            async () => {},
            async message => {
                received.push(message);
            },
        );
        const handshakeResponse = await responsePromise;
        peripheralReady = true;

        central = await BtpSessionHandler.createAsCentral(
            handshakeResponse,
            async data => await peripheral.handleIncomingBleData(data),
            async () => {},
            async () => {
                throw new Error("Should not be called");
            },
            MatterBle.MAXIMUM_BTP_MTU,
        );

        const message = Bytes.fromHex("aabbccdd".repeat(50)); // 200 bytes, far exceeds window * fragment size
        await central.sendMatterMessage(message);

        expect(received.length).equal(1);
        expect(received[0]).deep.equal(message);

        await central.close();
        await peripheral.close();
    });

    describe("Test stalled peer detection", () => {
        function centralFor(
            attMtu: number,
            written: Bytes[],
            disconnected: { value: boolean },
            requestedSegmentSize = MatterBle.MAXIMUM_BTP_MTU,
        ) {
            return BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu, windowSize: 8 }),
                async data => {
                    written.push(data);
                },
                async () => {
                    disconnected.value = true;
                },
                async () => {
                    throw new Error("Should not be called");
                },
                requestedSegmentSize,
            );
        }

        it("reports a stall instead of closing when the peer never answers a data packet", async () => {
            const written = new Array<Bytes>();
            const disconnected = { value: false };
            const central = await centralFor(244, written, disconnected);

            let stalled = 0;
            let closed = 0;
            let replayed: readonly Bytes[] | undefined;
            central.stalledAfterHandshake.on(messagesToReplay => {
                stalled++;
                replayed = messagesToReplay;
            });
            central.closed.on(() => {
                closed++;
            });

            const first = Bytes.fromHex("0102030405");
            const second = Bytes.fromHex("060708");
            await central.sendMatterMessage(first);
            await central.sendMatterMessage(second);
            expect(written.length).equal(2);

            await MockTime.advance(15000);

            expect(stalled).equal(1);
            expect(closed).equal(0);
            expect(disconnected.value).equal(false);
            expect(replayed).deep.equal([first, second]);
        });

        it("closes when nobody observes the stall", async () => {
            const written = new Array<Bytes>();
            const disconnected = { value: false };
            const central = await centralFor(244, written, disconnected);

            const { promise: closedPromise, resolver: closedResolver } = createPromise<void>();
            central.closed.on(() => closedResolver());

            await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            await MockTime.advance(15000);
            await closedPromise;

            // A transport that cannot renegotiate must still see the session close
            expect(disconnected.value).equal(true);
        });

        it("closes when a session already at the minimum segment size is not answered", async () => {
            const written = new Array<Bytes>();
            const disconnected = { value: false };
            const central = await centralFor(MatterBle.MINIMUM_ATT_MTU, written, disconnected);

            let stalled = 0;
            central.stalledAfterHandshake.on(() => {
                stalled++;
            });
            const { promise: closedPromise, resolver: closedResolver } = createPromise<void>();
            central.closed.on(() => closedResolver());

            await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            await MockTime.advance(15000);
            await closedPromise;

            expect(stalled).equal(0);
            expect(disconnected.value).equal(true);
        });

        it("closes on a failed write and never replays its message later", async () => {
            let writes = 0;
            const central = await BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu: 244, windowSize: 8 }),
                async () => {
                    // The first write succeeds and arms the acknowledgement timer that would report the stall
                    if (++writes > 1) {
                        throw new Error("boom");
                    }
                },
                async () => {},
                async () => {
                    throw new Error("Should not be called");
                },
                MatterBle.MAXIMUM_BTP_MTU,
            );

            let stalled = 0;
            central.stalledAfterHandshake.on(() => {
                stalled++;
            });
            let closed = 0;
            central.closed.on(() => {
                closed++;
            });

            await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            await expect(central.sendMatterMessage(Bytes.fromHex("060708"))).rejectedWith("boom");
            expect(closed).equal(1);

            await MockTime.advance(15000);

            expect(stalled).equal(0);
        });

        it("sends no acknowledgement for a message whose handler closed the session", async () => {
            const writes = new Array<Bytes>();
            let central: BtpSessionHandler | undefined = undefined;
            // A window of 3 runs low with the first received packet, so an acknowledgement would follow at once
            central = await BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu: 244, windowSize: 3 }),
                async data => {
                    writes.push(data);
                },
                async () => {},
                async () => {
                    await central?.close();
                },
                MatterBle.MAXIMUM_BTP_MTU,
            );

            const segmentPayload = Bytes.fromHex("0102");
            await central.handleIncomingBleData(
                BtpCodec.encodeBtpPacket({
                    header: {
                        isHandshakeRequest: false,
                        hasManagementOpcode: false,
                        hasAckNumber: false,
                        isEndingSegment: true,
                        isContinuingSegment: false,
                        isBeginningSegment: true,
                    },
                    payload: {
                        sequenceNumber: 1,
                        messageLength: segmentPayload.byteLength,
                        segmentPayload,
                    },
                }),
            );

            expect(writes.length).equal(0);
        });

        it("writes nothing more once the session closes while a stand-alone ack is being written", async () => {
            const writes = new Array<Bytes>();
            const { promise: ackWriting, resolver: ackWritingResolver } = createPromise<void>();
            const { promise: ackWritten, resolver: ackWrittenResolver } = createPromise<void>();
            const central = await BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu: 244, windowSize: 8 }),
                async data => {
                    writes.push(data);
                    if (writes.length === 1) {
                        ackWritingResolver();
                        await ackWritten;
                    }
                },
                async () => {},
                async () => {},
                MatterBle.MAXIMUM_BTP_MTU,
            );

            await MockTime.advance(MatterBle.BTP_SEND_ACK_TIMEOUT);
            await ackWriting;
            await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            await central.close();

            ackWrittenResolver();
            await MockTime.macrotask;

            expect(writes.length).equal(1);
            expect(MockTime.timerCountFor("BTP ack timeout")).equal(0);
        });

        it("closes instead of reporting a stall when only a stand-alone ack went unanswered", async () => {
            const written = new Array<Bytes>();
            const disconnected = { value: false };
            const central = await centralFor(244, written, disconnected);

            let stalled = 0;
            central.stalledAfterHandshake.on(() => {
                stalled++;
            });
            const { promise: closedPromise, resolver: closedResolver } = createPromise<void>();
            central.closed.once(() => closedResolver());

            await MockTime.advance(MatterBle.BTP_SEND_ACK_TIMEOUT);
            expect(written.length).equal(1);

            await MockTime.advance(15000);
            await closedPromise;

            expect(stalled).equal(0);
            expect(disconnected.value).equal(true);
        });

        it("closes once the peer has sent anything at all", async () => {
            const written = new Array<Bytes>();
            const disconnected = { value: false };
            const central = await BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu: 244, windowSize: 8 }),
                async data => {
                    written.push(data);
                },
                async () => {
                    disconnected.value = true;
                },
                async () => {},
                MatterBle.MAXIMUM_BTP_MTU,
            );

            let stalled = 0;
            let replayed: readonly Bytes[] | undefined;
            central.stalledAfterHandshake.on(messagesToReplay => {
                stalled++;
                replayed = messagesToReplay;
            });
            const { promise: closedPromise, resolver: closedResolver } = createPromise<void>();
            central.closed.on(() => closedResolver());

            await central.sendMatterMessage(Bytes.fromHex("0102030405"));

            const segmentPayload = Bytes.fromHex("aabb");
            await central.handleIncomingBleData(
                BtpCodec.encodeBtpPacket({
                    header: {
                        isHandshakeRequest: false,
                        hasManagementOpcode: false,
                        hasAckNumber: false,
                        isBeginningSegment: true,
                        isContinuingSegment: false,
                        isEndingSegment: true,
                    },
                    payload: {
                        ackNumber: undefined,
                        sequenceNumber: 1,
                        messageLength: segmentPayload.byteLength,
                        segmentPayload,
                    },
                }),
            );

            await MockTime.advance(15000);
            await closedPromise;

            expect(stalled).equal(0);
            expect(replayed).equal(undefined);
        });

        it("stops writing the remaining fragments of a suspended session", async () => {
            const written = new Array<Bytes>();
            let releaseWrite: (() => void) | undefined;
            const central = await BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu: 244, windowSize: 8 }),
                async data => {
                    written.push(data);
                    if (written.length === 2) {
                        await new Promise<void>(resolve => (releaseWrite = resolve));
                    }
                },
                async () => {},
                async () => {},
                MatterBle.MAXIMUM_BTP_MTU,
            );

            let stalled = 0;
            central.stalledAfterHandshake.on(() => {
                stalled++;
            });

            // The first message starts the acknowledgement timer; the second stalls mid-write while it runs out
            await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            const sending = central.sendMatterMessage(Bytes.fromHex("bb".repeat(500)));
            expect(written.length).equal(2);

            await MockTime.advance(15000);
            expect(stalled).equal(1);

            releaseWrite?.();
            await sending;

            expect(written.length).equal(2);
        });

        it("does not fail a send whose write fails after the stall handed its message to the replay", async () => {
            const written = new Array<Bytes>();
            let failWrite: ((error: Error) => void) | undefined;
            const central = await BtpSessionHandler.createAsCentral(
                BtpCodec.encodeBtpHandshakeResponse({ version: 4, attMtu: 244, windowSize: 8 }),
                async data => {
                    written.push(data);
                    if (written.length === 2) {
                        await new Promise<void>((_resolve, reject) => (failWrite = reject));
                    }
                },
                async () => {},
                async () => {},
                MatterBle.MAXIMUM_BTP_MTU,
            );

            let replayed: readonly Bytes[] | undefined;
            central.stalledAfterHandshake.on(messagesToReplay => {
                replayed = messagesToReplay;
            });

            const pending = Bytes.fromHex("bb".repeat(500));
            await central.sendMatterMessage(Bytes.fromHex("0102030405"));
            const sending = central.sendMatterMessage(pending);

            await MockTime.advance(15000);
            expect(replayed).deep.equal([Bytes.fromHex("0102030405"), pending]);

            failWrite?.(new Error("late failure"));
            await sending;
        });

        it("keeps the segment size we offered when the peer answers with a larger one", async () => {
            const written = new Array<Bytes>();
            const disconnected = { value: false };
            const central = await centralFor(244, written, disconnected, MatterBle.MINIMUM_ATT_MTU);

            await central.sendMatterMessage(Bytes.fromHex("aa".repeat(60)));

            expect(written.length).greaterThan(1);
            for (const packet of written) {
                expect(packet.byteLength).most(MatterBle.MINIMUM_ATT_MTU);
            }

            await central.close();
        });
    });

    describe("Test ATT_MTU fragment derivation", () => {
        // §4.19.3.1.4: the BTP segment size is the negotiated ATT_MTU minus the 3-byte GATT header,
        // clamped to the supported range.
        it("derives the segment size as ATT_MTU - 3 within the supported range", () => {
            expect(MatterBle.btpSegmentSizeFromAttMtu(100)).equal(97);
            expect(MatterBle.btpSegmentSizeFromAttMtu(247)).equal(MatterBle.MAXIMUM_BTP_MTU);
            expect(MatterBle.btpSegmentSizeFromAttMtu(500)).equal(MatterBle.MAXIMUM_BTP_MTU);
            expect(MatterBle.btpSegmentSizeFromAttMtu(23)).equal(MatterBle.MINIMUM_ATT_MTU);
            expect(MatterBle.btpSegmentSizeFromAttMtu(10)).equal(MatterBle.MINIMUM_ATT_MTU);
            expect(MatterBle.btpSegmentSizeFromAttMtu(0)).equal(MatterBle.MINIMUM_ATT_MTU);
        });
    });
});

function getSequenceNumber(sequenceNumber: number) {
    sequenceNumber++;
    if (sequenceNumber > 255) {
        sequenceNumber = 0;
    }
    return sequenceNumber;
}
