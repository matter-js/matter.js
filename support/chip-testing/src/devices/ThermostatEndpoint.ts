/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Endpoint } from "@matter/main";
import { GroupsServer } from "@matter/main/behaviors/groups";
import { ThermostatServer } from "@matter/main/behaviors/thermostat";
import { ThermostatUserInterfaceConfigurationServer } from "@matter/main/behaviors/thermostat-user-interface-configuration";
import { Thermostat, ThermostatUserInterfaceConfiguration } from "@matter/main/clusters";
import { ThermostatDevice } from "@matter/main/devices/thermostat";
import type { EndpointNumber } from "@matter/main/types";
import { registerDeviceType } from "./DeviceTypeRegistry.js";
import { thermostatScheduleState } from "./thermostat-schedules.js";

const FullThermostat = ThermostatDevice.with(
    ThermostatServer.with(
        "Heating",
        "Cooling",
        "AutoMode",
        "Occupancy",
        "Presets",
        "MatterScheduleConfiguration",
        "Events",
    ).enable({
        events: {
            systemModeChange: true,
            localTemperatureChange: true,
            occupancyChange: true,
            setpointChange: true,
            runningStateChange: true,
            runningModeChange: true,
            activeScheduleChange: true,
            activePresetChange: true,
        },
    }),
    GroupsServer,
    ThermostatUserInterfaceConfigurationServer,
);

const presetTypeFeatures = { supportsNames: true };

function builtInPreset(presetScenario: Thermostat.PresetScenario) {
    return {
        presetHandle: Uint8Array.of(presetScenario),
        presetScenario,
        builtIn: true,
        heatingSetpoint: 2000,
        coolingSetpoint: 2600,
    };
}

registerDeviceType({
    name: "thermostat",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        const ep = new Endpoint(FullThermostat, {
            number: endpoint,
            // Setpoints in 0.01 °C, deadband in 0.1 °C; limits and setpoints are CHIP's thermostat-server defaults
            thermostat: {
                externalMeasuredIndoorTemperature: 2500,
                systemMode: Thermostat.SystemMode.Off,
                controlSequenceOfOperation: Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
                absMinHeatSetpointLimit: 700,
                minHeatSetpointLimit: 700,
                maxHeatSetpointLimit: 3000,
                absMaxHeatSetpointLimit: 3000,
                absMinCoolSetpointLimit: 1600,
                minCoolSetpointLimit: 1600,
                maxCoolSetpointLimit: 3200,
                absMaxCoolSetpointLimit: 3200,
                occupiedHeatingSetpoint: 2000,
                occupiedCoolingSetpoint: 2600,
                occupancy: { occupied: true },
                unoccupiedHeatingSetpoint: 1800,
                unoccupiedCoolingSetpoint: 2800,
                minSetpointDeadBand: 20,
                localTemperatureCalibration: 0,
                remoteSensing: {},
                thermostatRunningMode: Thermostat.ThermostatRunningMode.Off,
                thermostatRunningState: {},
                temperatureSetpointHold: Thermostat.TemperatureSetpointHold.SetpointHoldOff,
                temperatureSetpointHoldDuration: null,
                setpointHoldExpiryTimestamp: null,
                presetTypes: [
                    { presetScenario: Thermostat.PresetScenario.Occupied, numberOfPresets: 1, presetTypeFeatures },
                    { presetScenario: Thermostat.PresetScenario.Unoccupied, numberOfPresets: 1, presetTypeFeatures },
                    { presetScenario: Thermostat.PresetScenario.UserDefined, numberOfPresets: 1, presetTypeFeatures },
                ],
                numberOfPresets: 3,
                presets: [
                    builtInPreset(Thermostat.PresetScenario.Occupied),
                    builtInPreset(Thermostat.PresetScenario.Unoccupied),
                ],
                activePresetHandle: null,
                ...thermostatScheduleState(),
            },
            thermostatUserInterfaceConfiguration: {
                scheduleProgrammingVisibility:
                    ThermostatUserInterfaceConfiguration.ScheduleProgrammingVisibility.ScheduleProgrammingPermitted,
            },
        });
        await parent.add(ep);
        return { endpoint: ep };
    },
});
