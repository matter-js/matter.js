/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Seconds, Time, type Timer } from "@matter/general";
import { CommonPositionTag, Endpoint } from "@matter/main";
import { DescriptorServer } from "@matter/main/behaviors/descriptor";
import { PowerSourceServer } from "@matter/main/behaviors/power-source";
import { PowerSource } from "@matter/main/clusters/power-source";
import { PowerSourceEndpoint } from "@matter/main/endpoints/power-source";
import type { EndpointNumber, Semtag } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

// A non-rechargeable battery with the optional BatPercentRemaining and BatVoltage, as CHIP's all-devices-app does.  Each
// battery endpoint carries a distinct position tag, so sibling Power Source endpoints of `--device *` stay distinguishable
const BatteryPowerSource = PowerSourceEndpoint.with(
    PowerSourceServer.with(PowerSource.Feature.Battery),
    DescriptorServer.with("TagList"),
);

const FULL_BATTERY_VOLTAGE_MV = 3000;
const EMPTY_BATTERY_VOLTAGE_MV = 2000;

/**
 * A battery that loses 2.5 % every second until it reports null, with the voltage falling linearly from 3.0 V to 2.0 V,
 * as CHIP's DecreasingBatteryPowerSource does.  The steady changes give the 10 s limit on reporting the quieter (Q)
 * battery attributes something to limit.
 */
class DecreasingBatteryServer extends PowerSourceServer.with(PowerSource.Feature.Battery) {
    declare protected internal: DecreasingBatteryServer.Internal;

    override async initialize() {
        await super.initialize();
        this.internal.timer = Time.getPeriodicTimer(
            "Decreasing battery level",
            Seconds.one,
            this.callback(this.#decrease, { lock: true }),
        ).start();
    }

    override async [Symbol.asyncDispose]() {
        this.internal.timer?.stop();
        await super[Symbol.asyncDispose]?.();
    }

    #decrease() {
        const current = this.state.batPercentRemaining;
        let level: number | null;
        if (current === null || current === undefined) {
            level = 200;
        } else if (current > 0) {
            level = Math.max(current - 5, 0);
        } else {
            level = null;
        }
        this.state.batPercentRemaining = level;
        this.state.batVoltage =
            level === null
                ? null
                : EMPTY_BATTERY_VOLTAGE_MV + ((FULL_BATTERY_VOLTAGE_MV - EMPTY_BATTERY_VOLTAGE_MV) * level) / 200;
    }
}

namespace DecreasingBatteryServer {
    export class Internal {
        timer?: Timer;
    }
}

const DecreasingBatteryPowerSource = PowerSourceEndpoint.with(
    DecreasingBatteryServer,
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
    return addPowerSource(parent, BatteryPowerSource, "Battery Power Source", endpoint, position, powered);
}

async function addPowerSource(
    parent: Endpoint,
    type: typeof BatteryPowerSource | typeof DecreasingBatteryPowerSource,
    description: string,
    endpoint: EndpointNumber,
    position: Semtag,
    powered: EndpointNumber[],
) {
    const ep = new Endpoint(type, {
        number: endpoint,
        descriptor: { tagList: [position] },
        powerSource: {
            status: PowerSource.PowerSourceStatus.Active,
            order: 0,
            description,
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

registerDeviceType({
    name: "power-source-simulated",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        return {
            endpoint: await addPowerSource(
                parent,
                DecreasingBatteryPowerSource,
                "Decreasing Battery Power Source",
                endpoint,
                CommonPositionTag.Bottom,
                [],
            ),
        };
    },
});
