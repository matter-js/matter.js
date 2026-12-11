/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { DimmableLightDevice } from "#devices/dimmable-light";
import { LogLevel } from "@matter/general";
import { captureLog, MockServerNode } from "@matter/node/testing";
import { BitmapEncodedValue, encodedBitmapValue } from "@matter/types";

describe("ServerBehaviorBacking", () => {
    it("clears bitmap bits the model does not define from initial state and starts the behavior", async () => {
        // executeIfOff is bit 0 of LevelControl options; bit 7 is not defined
        const options = { executeIfOff: true, coupleColorTempToLevel: false };
        Object.defineProperty(options, BitmapEncodedValue, { value: 0b1000_0001 });

        using log = captureLog(LogLevel.INFO);
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, { levelControl: { options } });

        expect(endpoint.state.levelControl.options.executeIfOff).equals(true);
        expect(encodedBitmapValue(endpoint.state.levelControl.options)).undefined;
        expect(log.messages.some(message => message.includes("Cleared bits 0x80"))).true;

        await node.close();
    });

    it("keeps a decoded bitmap whose bits the model defines", async () => {
        const options = { executeIfOff: true, coupleColorTempToLevel: false };
        Object.defineProperty(options, BitmapEncodedValue, { value: 0b1 });

        using log = captureLog(LogLevel.INFO);
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, { levelControl: { options } });

        expect(encodedBitmapValue(endpoint.state.levelControl.options)).equals(0b1);
        expect(log.messages.some(message => message.includes("Cleared bits"))).false;

        await node.close();
    });
});
