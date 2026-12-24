/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    Abort,
    AbortedError,
    Bytes,
    type Channel,
    ChannelType,
    Diagnostic,
    InternalError,
    Logger,
    NetworkError,
    ServerAddress,
    type ServerAddressBle,
    Seconds,
    Time,
    type Transport,
    createPromise,
} from "@matter/general";
import { type Ble, BleChannel, BleError, BtpCodec, BtpFlowError, BtpSessionHandler, MatterBle } from "@matter/protocol";
import {
    BleErrorCode,
    type Characteristic,
    type Device,
    BleError as ReactNativeBleError,
    type Subscription,
} from "react-native-ble-plx";
import type { BleScanner } from "./BleScanner.js";

const logger = Logger.get("BleChannel");

/** Longest time a peripheral stays reserved for a connection attempt that was given up but did not settle. */
const ABANDONED_ATTEMPT_HOLD = Seconds(30);

export class ReactNativeBleCentralInterface implements Transport {
    #ble: Ble;
    #openChannels: Map<string, Device> = new Map();
    /** The connection attempt in progress per peripheral address; aborting one ends every step of that attempt. */
    #attempts = new Map<string, Abort>();
    #closed = false;
    #onMatterMessageListener: ((socket: Channel<Bytes>, data: Bytes) => void) | undefined;

    constructor(ble: Ble) {
        this.#ble = ble;
    }

    async openChannel(address: ServerAddress, options?: Transport.OpenChannelOptions): Promise<Channel<Bytes>> {
        if (this.#closed) {
            throw new NetworkError("BLE interface is closed");
        }
        if (!ServerAddress.isBle(address)) {
            throw new InternalError(`Unsupported address type for BLE channel.`);
        }
        const onMatterMessageListener = this.#onMatterMessageListener;
        if (onMatterMessageListener === undefined) {
            throw new InternalError(`Network Interface was not added to the system yet.`);
        }

        // Get the peripheral by address and connect to it.
        const { peripheral: blePeripheral, hasAdditionalAdvertisementData } = (
            this.#ble.scanner as BleScanner
        ).getDiscoveredDevice(address.peripheralAddress);
        const peripheral = blePeripheral.device;
        const { peripheralAddress } = address;
        if (this.#openChannels.has(peripheralAddress)) {
            throw new BleError(
                `Peripheral ${peripheralAddress} is already connected. Only one connection supported right now.`,
            );
        }
        if (this.#attempts.has(peripheralAddress)) {
            throw new BleError(`Connection to peripheral ${peripheralAddress} is already in progress.`);
        }
        const abort = options?.abort;
        if (abort?.aborted) {
            throw new AbortedError(`Connection to peripheral ${peripheralAddress} was aborted`);
        }

        const attempt = new Abort({ abort });
        this.#attempts.set(peripheralAddress, attempt);
        const connecting = this.#connect(
            address,
            peripheral,
            hasAdditionalAdvertisementData,
            onMatterMessageListener,
            attempt.signal,
        );
        const releaseReservation = () => {
            if (this.#attempts.get(peripheralAddress) === attempt) {
                this.#attempts.delete(peripheralAddress);
            }
            attempt.close();
        };
        try {
            const channel = await Abort.attempt(attempt, connecting);
            releaseReservation();
            return channel;
        } catch (error) {
            // The reservation ends only after the native cancel, so a retry cannot overlap it
            const disconnecting = this.#disconnect(peripheral);
            if (!attempt.aborted) {
                disconnecting.then(releaseReservation, releaseReservation);
                throw error;
            }
            this.#finishAbandonedAttempt(
                peripheralAddress,
                attempt,
                peripheral,
                connecting,
                disconnecting,
                releaseReservation,
            ).catch(cleanupError =>
                logger.debug(`Error cleaning up the abandoned connection to ${peripheralAddress}:`, cleanupError),
            );
            throw new AbortedError(`Connection to peripheral ${peripheralAddress} was aborted`, { cause: error });
        }
    }

    /**
     * Keeps the peripheral reserved for an attempt {@link openChannel} gave up on until its native setup settled, so a
     * new attempt cannot overlap it, and releases any link the attempt still acquired.  The reservation ends after
     * {@link ABANDONED_ATTEMPT_HOLD} at the latest, in case the platform never settles a canceled connection.  A link
     * the attempt acquires after that is left alone, because its device ID may then belong to a newer attempt.
     */
    async #finishAbandonedAttempt(
        peripheralAddress: string,
        attempt: Abort,
        peripheral: Device,
        connecting: Promise<Channel<Bytes>>,
        disconnecting: Promise<void>,
        releaseReservation: () => void,
    ) {
        const hold = Time.getTimer("Abandoned BLE connection attempt", ABANDONED_ATTEMPT_HOLD, () => {
            logger.debug(
                `Abandoned connection attempt to ${peripheralAddress} did not settle, releasing the peripheral`,
            );
            releaseReservation();
        }).start();

        // The cleanup acts on the device ID, so once the reservation is gone it could end a newer attempt's link
        const stillReserved = () => this.#attempts.get(peripheralAddress) === attempt;

        try {
            let channel: Channel<Bytes> | undefined;
            try {
                channel = await connecting;
            } catch (connectError) {
                logger.debug(`Abandoned connection to ${peripheralAddress} failed:`, connectError);
                if (stillReserved()) {
                    await this.#disconnect(peripheral);
                }
            }
            if (channel !== undefined && stillReserved()) {
                try {
                    await channel.close();
                } catch (closeError) {
                    logger.debug(`Error closing the channel to ${peripheralAddress} after the abort:`, closeError);
                }
            }
            await disconnecting;
        } finally {
            hold.stop();
            releaseReservation();
        }
    }

    /** Ends the link to the peripheral, whether it is connected or still connecting.  The promise never rejects. */
    async #disconnect(peripheral: Device) {
        try {
            await peripheral.cancelConnection();
        } catch (error) {
            logger.debug(`Error cancelling the connection to ${peripheral.id}:`, error);
        }
    }

    /** Connects to the peripheral and opens the BTP channel on its Matter service. */
    async #connect(
        address: ServerAddressBle,
        peripheral: Device,
        hasAdditionalAdvertisementData: boolean,
        onMatterMessageListener: (socket: Channel<Bytes>, data: Bytes) => void,
        abort: AbortSignal,
    ): Promise<Channel<Bytes>> {
        logger.debug(`Connect to Peripheral now`);
        let device: Device;
        try {
            device = await peripheral.connect();
            await device.requestMTU(MatterBle.MAXIMUM_ATT_MTU);
        } catch (error) {
            if (error instanceof ReactNativeBleError && error.errorCode === BleErrorCode.DeviceAlreadyConnected) {
                device = peripheral;
            } else {
                throw new BleError(`Error connecting to peripheral: ${(error as any).message}`);
            }
        }
        abort.throwIfAborted();
        logger.debug(`Peripheral connected successfully, MTU = ${device.mtu}`);

        // Once the peripheral has been connected, then discover the services and characteristics of interest.
        device = await device.discoverAllServicesAndCharacteristics();
        abort.throwIfAborted();

        const services = await device.services();

        for (const service of services) {
            logger.debug(`found service: ${service.uuid}`);
            if (!MatterBle.isServiceUuid(service.uuid)) continue;

            // So, discover its characteristics.
            const characteristics = await device.characteristicsForService(service.uuid);
            abort.throwIfAborted();

            let characteristicC1ForWrite: Characteristic | undefined;
            let characteristicC2ForSubscribe: Characteristic | undefined;
            let additionalCommissioningRelatedData: Bytes | undefined;

            for (const characteristic of characteristics) {
                // Loop through each characteristic and match them to the UUIDs that we know about.
                logger.debug("found characteristic:", characteristic.uuid);

                switch (characteristic.uuid.toUpperCase()) {
                    case MatterBle.C1_CHARACTERISTIC_UUID:
                        logger.debug("found C1 characteristic");
                        characteristicC1ForWrite = characteristic;
                        break;

                    case MatterBle.C2_CHARACTERISTIC_UUID:
                        logger.debug("found C2 characteristic");
                        characteristicC2ForSubscribe = characteristic;
                        break;

                    case MatterBle.C3_CHARACTERISTIC_UUID:
                        logger.debug("found C3 characteristic");
                        if (hasAdditionalAdvertisementData) {
                            logger.debug("reading additional commissioning related data");
                            const characteristicWithValue = await service.readCharacteristic(characteristic.uuid);
                            if (characteristicWithValue.value !== null) {
                                additionalCommissioningRelatedData = Bytes.fromBase64(characteristicWithValue.value);
                            } else {
                                logger.debug("no value in characteristic C3");
                            }
                        }
                }
            }

            if (!characteristicC1ForWrite || !characteristicC2ForSubscribe) {
                logger.debug("missing characteristics");
                continue;
            }

            abort.throwIfAborted();
            const connectedDevice = device;
            this.#openChannels.set(address.peripheralAddress, connectedDevice);
            const forgetDevice = () => {
                if (this.#openChannels.get(address.peripheralAddress) === connectedDevice) {
                    this.#openChannels.delete(address.peripheralAddress);
                }
            };
            const disconnectSub = device.onDisconnected(() => {
                forgetDevice();
                disconnectSub.remove();
            });
            try {
                return await ReactNativeBleChannel.create(
                    device,
                    characteristicC1ForWrite,
                    characteristicC2ForSubscribe,
                    onMatterMessageListener,
                    abort,
                    additionalCommissioningRelatedData,
                );
            } catch (error) {
                forgetDevice();
                disconnectSub.remove();
                throw error;
            }
        }

        throw new BleError(`No Matter service found on peripheral ${device.id}`);
    }

    onData(listener: (socket: Channel<Bytes>, data: Bytes) => void): Transport.Listener {
        // The BLE implementation keeps one interface, so a controller that goes online again reopens it here
        this.#closed = false;
        this.#onMatterMessageListener = listener;
        return {
            close: async () => await this.close(),
        };
    }

    async close() {
        this.#closed = true;
        for (const attempt of this.#attempts.values()) {
            attempt.abort("BLE interface closed");
        }
        const peripherals = [...this.#openChannels.values()];
        this.#openChannels.clear();
        for (const peripheral of peripherals) {
            await peripheral.cancelConnection();
        }
    }

    supports(type: ChannelType) {
        return type === ChannelType.BLE;
    }
}

export class ReactNativeBleChannel extends BleChannel<Bytes> {
    static async create(
        peripheral: Device,
        characteristicC1ForWrite: Characteristic,
        characteristicC2ForSubscribe: Characteristic,
        onMatterMessageListener: (socket: Channel<Bytes>, data: Bytes) => void,
        abort: AbortSignal,
        _additionalCommissioningRelatedData?: Bytes,
    ): Promise<ReactNativeBleChannel> {
        const segmentSize = MatterBle.btpSegmentSizeFromAttMtu(peripheral.mtu ?? 0);
        logger.debug(`Using BTP segment size=${segmentSize} (Peripheral ATT_MTU=${peripheral.mtu})`);
        const btpHandshakeRequest = BtpCodec.encodeBtpHandshakeRequest({
            versions: MatterBle.BTP_SUPPORTED_VERSIONS,
            attMtu: segmentSize,
            clientWindowSize: MatterBle.BTP_MAXIMUM_WINDOW_SIZE,
        });
        logger.debug(`sending BTP handshake request: ${Diagnostic.json(btpHandshakeRequest)}`);
        characteristicC1ForWrite = await characteristicC1ForWrite.writeWithResponse(
            Bytes.toBase64(btpHandshakeRequest),
        );
        abort.throwIfAborted();

        const btpHandshakeTimeout = Time.getTimer("BLE handshake timeout", MatterBle.BTP_CONN_RSP_TIMEOUT, () => {
            characteristicSubscribe.remove();
            peripheral
                .cancelConnection()
                .catch(error => logger.debug("Error cancelling connection on handshake timeout", error));
            logger.debug("Handshake Response not received. Disconnected from peripheral");
            rejecter(new BleError("Handshake Response not received"));
        }).start();

        logger.debug("subscribing to C2 characteristic");

        const { promise: handshakeResponseReceivedPromise, resolver, rejecter } = createPromise<Bytes>();

        let handshakeReceived = false;
        let btpSession: BtpSessionHandler | undefined = undefined;

        const characteristicSubscribe = characteristicC2ForSubscribe.monitor((error, characteristic) => {
            if (error !== null || characteristic === null) {
                if (error instanceof ReactNativeBleError && error.errorCode === 2) {
                    // Subscription got removed and received, all good
                    return;
                }
                if (!handshakeReceived) {
                    btpHandshakeTimeout.stop();
                    rejecter(new BleError(`BLE error during handshake: ${error?.message ?? "unknown"}`));
                }
                logger.debug("Error while monitoring C2 characteristic.", error?.message);
                return;
            }
            const characteristicData = characteristic.value;
            if (characteristicData === null) {
                logger.debug("C2 characteristic value is null");
                return;
            }

            const data = Bytes.fromBase64(characteristicData);
            logger.debug(`received data on C2: ${Bytes.toHex(data)}`);

            if (!handshakeReceived) {
                // 1. waiting for a successful handshake
                if (BtpCodec.isHandshakeResponse(data)) {
                    logger.info(`Received Matter handshake response: ${Bytes.toHex(data)}.`);
                    btpHandshakeTimeout.stop();
                    handshakeReceived = true;
                    resolver(Bytes.of(data));
                }
                return;
            }

            // 2. then handle Incoming Data - btpSession is guaranteed to be set after handshake
            if (btpSession) {
                btpSession.handleIncomingBleData(data).catch(error => {
                    logger.info("Error handling incoming BLE data", error);
                });
            }
        });

        let handshakeResponse: Bytes;
        try {
            handshakeResponse = await Abort.attempt(abort, handshakeResponseReceivedPromise);
        } catch (error) {
            btpHandshakeTimeout.stop();
            characteristicSubscribe.remove();
            throw error;
        }

        try {
            btpSession = await BtpSessionHandler.createAsCentral(
                handshakeResponse,
                // callback to write data to characteristic C1
                async data => {
                    characteristicC1ForWrite = await characteristicC1ForWrite.writeWithResponse(Bytes.toBase64(data));
                },
                // callback to disconnect the BLE connection
                async () => {
                    // First, unsubscribe from characteristic
                    characteristicSubscribe.remove();
                    // Then, cancel the connection
                    if (await peripheral.isConnected()) {
                        await peripheral.cancelConnection();
                    }
                    logger.debug("disconnected from peripheral");
                },

                // callback to forward decoded and de-assembled Matter messages
                async data => {
                    if (onMatterMessageListener === undefined) {
                        throw new InternalError(`No listener registered for Matter messages`);
                    }
                    bleChannel.#pushMessage(data);
                    onMatterMessageListener(bleChannel, data);
                },
                segmentSize,
            );

            const bleChannel = new ReactNativeBleChannel(peripheral, btpSession);
            return bleChannel;
        } catch (error) {
            characteristicSubscribe.remove();
            btpHandshakeTimeout.stop();
            throw error;
        }
    }

    private connected = true;
    private disconnectSubscription: Subscription;
    readonly #closeListeners = new Set<() => void>();
    #iteratorQueue = new Array<Bytes>();
    #iteratorWaiter?: (value: IteratorResult<Bytes>) => void;
    #iteratorDone = false;

    constructor(
        private readonly peripheral: Device,
        private readonly btpSession: BtpSessionHandler,
    ) {
        super();
        this.disconnectSubscription = peripheral.onDisconnected(error => {
            logger.debug(`Disconnected from peripheral ${peripheral.id}: ${error}`);
            this.connected = false;
            this.disconnectSubscription.remove();
            this.#terminateIterator();
            for (const listener of this.#closeListeners) {
                listener();
            }
            this.btpSession.close().catch(error => {
                logger.debug(`Error closing BTP session on disconnect`, error);
            });
            this.emitClosed();
        });
        // Forward BTP-initiated close (e.g. ack-receive timeout) to our Observable.
        this.btpSession.closed.once(() => this.emitClosed());
    }

    /**
     * Send a Matter message to the connected device - need to do BTP assembly first.
     *
     * @param data
     */
    async send(data: Bytes) {
        if (!this.connected) {
            logger.debug("Cannot send data because not connected to peripheral.");
            return;
        }
        if (this.btpSession === undefined) {
            throw new BtpFlowError(`Cannot send data, no BTP session initialized`);
        }
        await this.btpSession.sendMatterMessage(data);
    }

    // Channel<Bytes>
    get name() {
        return `ble://${this.peripheral.id}`;
    }

    onClose(listener: () => void): Transport.Listener {
        this.#closeListeners.add(listener);
        return {
            close: async () => {
                this.#closeListeners.delete(listener);
            },
        };
    }

    [Symbol.asyncIterator](): AsyncIterator<Bytes> {
        return {
            next: () => {
                if (this.#iteratorQueue.length > 0) {
                    return Promise.resolve({ value: this.#iteratorQueue.shift()!, done: false });
                }
                if (this.#iteratorDone || !this.connected) {
                    return Promise.resolve({ value: undefined as unknown as Bytes, done: true });
                }
                return new Promise<IteratorResult<Bytes>>(resolve => {
                    this.#iteratorWaiter = resolve;
                });
            },
        };
    }

    #pushMessage(message: Bytes): void {
        if (this.#iteratorWaiter) {
            const resolve = this.#iteratorWaiter;
            this.#iteratorWaiter = undefined;
            resolve({ value: message, done: false });
        } else if (!this.#iteratorDone) {
            this.#iteratorQueue.push(message);
        }
    }

    #terminateIterator(): void {
        if (!this.#iteratorDone) {
            this.#iteratorDone = true;
            this.#iteratorWaiter?.({ value: undefined as unknown as Bytes, done: true });
            this.#iteratorWaiter = undefined;
        }
    }

    async close() {
        this.#terminateIterator();
        // should unsubscribe first
        this.disconnectSubscription.remove();
        // then close others
        await this.btpSession.close();
        this.emitClosed();
    }
}
