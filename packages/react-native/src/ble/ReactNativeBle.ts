/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ChannelType, ImplementationError, type Transport } from "@matter/general";
import { Ble, type BlePeripheralInterface, type Scanner } from "@matter/protocol";
import { BleScanner } from "./BleScanner.js";
import { ReactNativeBleCentralInterface } from "./ReactNativeBleChannel.js";
import { ReactNativeBleClient } from "./ReactNativeBleClient.js";

export class ReactNativeBle extends Ble {
    private bleCentral: ReactNativeBleClient | undefined;
    #scanner?: BleScanner;
    #centralInterface?: ReactNativeBleCentralInterface;

    constructor() {
        super();
    }

    get centralInterface(): Transport {
        if (this.bleCentral === undefined) {
            this.bleCentral = new ReactNativeBleClient();
        }
        if (this.#centralInterface === undefined) {
            this.#centralInterface = new ReactNativeBleCentralInterface(this);
        }
        return this.#centralInterface;
    }

    get scanner(): Scanner {
        if (this.bleCentral === undefined) {
            this.bleCentral = new ReactNativeBleClient();
        }
        if (this.#scanner === undefined) {
            this.#scanner = new BleScanner(this.bleCentral);
        }
        return this.#scanner;
    }

    get peripheralInterface(): BlePeripheralInterface {
        throw new ImplementationError("React Native can only act as a central device, not a peripheral.");
    }

    supports(type: ChannelType) {
        return type === ChannelType.BLE;
    }
}
