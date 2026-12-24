/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import {
    TemperatureMeasurementServer as BaseTemperatureMeasurementServer
} from "../behaviors/temperature-measurement/TemperatureMeasurementServer.js";
import { IdentifyServer as BaseIdentifyServer } from "../behaviors/identify/IdentifyServer.js";
import {
    ThermostatUserInterfaceConfigurationServer as BaseThermostatUserInterfaceConfigurationServer
} from "../behaviors/thermostat-user-interface-configuration/ThermostatUserInterfaceConfigurationServer.js";
import { MutableEndpoint } from "../endpoint/type/MutableEndpoint.js";
import { SupportedBehaviors } from "../endpoint/properties/SupportedBehaviors.js";
import type { Identity } from "@matter/general";

/**
 * A Temperature Sensor device reports measurements of temperature.
 *
 * ### Cluster Requirements
 *
 * #### Thermostat User Interface Configuration Cluster
 *
 * This cluster provides an interface to allow configuration of the user interface for a temperature sensor that
 * supports keypad or screen.
 *
 * @see {@link MatterSpecification.v161.Device} § 7.4
 */
export interface TemperatureSensorDevice extends Identity<typeof TemperatureSensorDeviceDefinition> {}

export namespace TemperatureSensorRequirements {
    /**
     * The TemperatureMeasurement cluster is required by the Matter specification.
     *
     * We provide this alias to the default implementation {@link TemperatureMeasurementServer} for convenience.
     */
    export const TemperatureMeasurementServer = BaseTemperatureMeasurementServer;

    /**
     * The Identify cluster is required by the Matter specification.
     *
     * We provide this alias to the default implementation {@link IdentifyServer} for convenience.
     */
    export const IdentifyServer = BaseIdentifyServer;

    /**
     * The ThermostatUserInterfaceConfiguration cluster is optional per the Matter specification.
     *
     * This version of {@link ThermostatUserInterfaceConfigurationServer} is specialized per the specification.
     */
    export const ThermostatUserInterfaceConfigurationServer = BaseThermostatUserInterfaceConfigurationServer
        .alter({ attributes: { keypadLockout: { optional: true } } });

    /**
     * An implementation for each server cluster supported by the endpoint per the Matter specification.
     */
    export const server = {
        mandatory: { TemperatureMeasurement: TemperatureMeasurementServer, Identify: IdentifyServer },
        optional: { ThermostatUserInterfaceConfiguration: ThermostatUserInterfaceConfigurationServer }
    };
}

export const TemperatureSensorDeviceDefinition = MutableEndpoint({
    name: "TemperatureSensor",
    deviceType: 0x302,
    deviceRevision: 3,
    requirements: TemperatureSensorRequirements,
    behaviors: SupportedBehaviors(
        TemperatureSensorRequirements.server.mandatory.TemperatureMeasurement,
        TemperatureSensorRequirements.server.mandatory.Identify
    )
});

Object.freeze(TemperatureSensorDeviceDefinition);
export const TemperatureSensorDevice: TemperatureSensorDevice = TemperatureSensorDeviceDefinition;
