/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Endpoint } from "@matter/main";
import { FlowSensorDevice } from "@matter/main/devices/flow-sensor";
import type { EndpointNumber } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

registerDeviceType({
    name: "flow-sensor",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        const ep = new Endpoint(FlowSensorDevice, {
            number: endpoint,
            flowMeasurement: { measuredValue: 100, minMeasuredValue: 0, maxMeasuredValue: 65534, tolerance: 0 },
        });
        await parent.add(ep);
        return { endpoint: ep };
    },
});
