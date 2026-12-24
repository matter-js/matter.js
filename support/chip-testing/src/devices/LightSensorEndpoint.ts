/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Endpoint } from "@matter/main";
import { IlluminanceMeasurement } from "@matter/main/clusters";
import { LightSensorDevice } from "@matter/main/devices/light-sensor";
import type { EndpointNumber } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

registerDeviceType({
    name: "light-sensor",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        const ep = new Endpoint(LightSensorDevice, {
            number: endpoint,
            illuminanceMeasurement: {
                measuredValue: 1000,
                minMeasuredValue: 1,
                maxMeasuredValue: 65534,
                tolerance: 0,
                lightSensorType: IlluminanceMeasurement.LightSensorType.Photodiode,
            },
        });
        await parent.add(ep);
        return { endpoint: ep };
    },
});
