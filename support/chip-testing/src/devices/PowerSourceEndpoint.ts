/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommonPositionTag, Endpoint } from "@matter/main";
import { DescriptorServer } from "@matter/main/behaviors/descriptor";
import { PowerSourceServer } from "@matter/main/behaviors/power-source";
import { PowerSource } from "@matter/main/clusters/power-source";
import { PowerSourceEndpoint } from "@matter/main/endpoints/power-source";
import { EndpointNumber, Semtag } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

// A non-rechargeable battery with the optional BatPercentRemaining and BatVoltage, as CHIP's all-devices-app does.  Each
// battery endpoint carries a distinct position tag, so sibling Power Source endpoints of `--device *` stay distinguishable
const BatteryPowerSource = PowerSourceEndpoint.with(
    PowerSourceServer.with(PowerSource.Feature.Battery),
    DescriptorServer.with("TagList"),
);

/**
 * Adds a battery Power Source endpoint numbered `endpoint` with the position tag `position` to `parent`.  Its
 * EndpointList holds `endpoint` and the endpoints in `powered`, the endpoints it supplies.
 */
export async function addBatteryPowerSource(
    parent: Endpoint,
    endpoint: EndpointNumber,
    position: Semtag,
    ...powered: EndpointNumber[]
) {
    const ep = new Endpoint(BatteryPowerSource, {
        number: endpoint,
        descriptor: { tagList: [position] },
        powerSource: {
            status: PowerSource.PowerSourceStatus.Active,
            order: 0,
            description: "Battery Power Source",
            endpointList: [endpoint, ...powered],
            batReplaceability: PowerSource.BatReplaceability.NotReplaceable,
            batChargeLevel: PowerSource.BatChargeLevel.Ok,
            batReplacementNeeded: false,
            batPercentRemaining: 200,
            batVoltage: 3000,
        },
    });
    await parent.add(ep);
    return ep;
}

registerDeviceType({
    name: "power-source",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        return { endpoint: await addBatteryPowerSource(parent, endpoint, CommonPositionTag.Top) };
    },
});
