/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommonPositionTag, Endpoint } from "@matter/main";
import { SmokeCoAlarmServer } from "@matter/main/behaviors/smoke-co-alarm";
import { SmokeCoAlarmDevice } from "@matter/main/devices/smoke-co-alarm";
import type { EndpointNumber } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";
import type { EndpointNumberAllocator } from "./EndpointNumberAllocator.js";
import { addBatteryPowerSource } from "./PowerSourceEndpoint.js";

// The device type leaves out the mandatory SmokeCoAlarm cluster because its features must be chosen. This device
// selects both features and adds a battery Power Source as a sibling endpoint, as CHIP's all-devices-app does
const SmokeCoAlarm = SmokeCoAlarmDevice.with(SmokeCoAlarmServer.with("SmokeAlarm", "CoAlarm"));

registerDeviceType({
    name: "smoke-co-alarm",
    async create(parent: Endpoint, endpoint: EndpointNumber, numbers: EndpointNumberAllocator) {
        const ep = new Endpoint(SmokeCoAlarm, { number: endpoint });
        await parent.add(ep);
        await addBatteryPowerSource(parent, numbers.next(), CommonPositionTag.Middle, endpoint);
        return { endpoint: ep };
    },
});
