/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Endpoint } from "@matter/main";
import { SoilMeasurementServer } from "@matter/main/behaviors";
import { SoilSensorDevice } from "@matter/main/devices/soil-sensor";
import type { EndpointNumber } from "@matter/main/types";
import type { BackchannelCommand } from "@matter/testing";
import { MeasurementType } from "@matter/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

registerDeviceType({
    name: "soil-sensor",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        const ep = new Endpoint(SoilSensorDevice, {
            number: endpoint,
            soilMeasurement: {
                soilMoistureMeasurementLimits: {
                    measurementType: MeasurementType.SoilMoisture,
                    measured: true,
                    minMeasuredValue: 0,
                    maxMeasuredValue: 99,
                    accuracyRanges: [{ rangeMin: 0, rangeMax: 99, percentMax: 10 }],
                },
                soilMoistureMeasuredValue: 50,
            },
        });
        await parent.add(ep);
        return {
            endpoint: ep,
            async handleBackchannel(command: BackchannelCommand) {
                if (command.name !== "setSimulatedSoilMoisture") return;
                if (command.endpointId !== endpoint) return;
                await ep.setStateOf(SoilMeasurementServer, { soilMoistureMeasuredValue: command.soilMoistureValue });
                return true;
            },
        };
    },
});
