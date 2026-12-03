/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { BtpProtocolError, MatterBle } from "@matter/protocol";
import type { Bleno, CharacteristicOptions } from "@stoprocent/bleno";
import { EventEmitter } from "node:events";
import { BlenoBleServer } from "../src/BlenoBleServer.js";

/** Bleno stand-in that records the characteristics the server defines and the calls it makes. */
class FakeBleno extends EventEmitter {
    readonly mtu = MatterBle.MAXIMUM_ATT_MTU;
    disconnects = 0;
    stops = 0;
    readonly #characteristics = new Array<CharacteristicOptions>();

    readonly Characteristic;
    readonly PrimaryService = class {};

    constructor() {
        super();
        const characteristics = this.#characteristics;
        this.Characteristic = class {
            readonly RESULT_SUCCESS = 0x00;
            readonly RESULT_INVALID_OFFSET = 0x07;
            readonly RESULT_UNLIKELY_ERROR = 0x0e;

            constructor(options: CharacteristicOptions) {
                characteristics.push(options);
            }
        };
    }

    characteristic(uuid: string) {
        const options = this.#characteristics.find(options => options.uuid === uuid);
        if (options === undefined) {
            throw new Error(`No characteristic ${uuid}`);
        }
        return options;
    }

    disconnect() {
        this.disconnects++;
    }

    stop() {
        this.stops++;
    }

    get asBleno() {
        return this as unknown as Bleno;
    }
}

describe("BlenoBleServer", () => {
    before(MockTime.enable);

    function serverWithHandshakeRequest(bleno: FakeBleno, requestHex: string) {
        const server = new BlenoBleServer(undefined, bleno.asBleno);
        server.setMatterMessageListener(() => {});
        bleno
            .characteristic(MatterBle.C1_CHARACTERISTIC_UUID)
            .onWriteRequest?.(1, Buffer.from(requestHex, "hex"), 0, false, () => {});
        return server;
    }

    it("closes and reports the error when a handshake request shares no BTP version", async () => {
        const bleno = new FakeBleno();
        const server = serverWithHandshakeRequest(bleno, "656c05000000b90006");

        await expect(
            server.handleC2SubscribeRequest(bleno.mtu, () => {
                throw new Error("A rejected handshake must not be answered");
            }),
        ).rejectedWith(BtpProtocolError, "No supported BTP version found in 5");

        expect(bleno.disconnects).equal(1);
        expect(bleno.stops).equal(1);
    });

    it("stays open and reports the error when writing the handshake response fails", async () => {
        const bleno = new FakeBleno();
        const server = serverWithHandshakeRequest(bleno, "656c04000000b90006");

        await expect(
            server.handleC2SubscribeRequest(bleno.mtu, () => {
                throw new Error("C2 write failed");
            }),
        ).rejectedWith("C2 write failed");

        expect(bleno.disconnects).equal(0);
        expect(bleno.stops).equal(0);
        await server.close();
    });
});
