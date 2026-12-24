/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { PowerSourceServer as BasePowerSourceServer } from "../behaviors/power-source/PowerSourceServer.js";
import { MutableEndpoint } from "../endpoint/type/MutableEndpoint.js";
import { DeviceClassification } from "@matter/model";
import { SupportedBehaviors } from "../endpoint/properties/SupportedBehaviors.js";
import type { Identity } from "@matter/general";

/**
 * A Power Source device type provides information about the source of power.
 *
 * ### Cluster Requirements
 *
 * This device shall support the clusters listed in the following table.
 *
 * PowerSourceEndpoint requires PowerSource cluster but PowerSource is not added by default because you must select the
 * features your device supports. You can add manually using PowerSourceEndpoint.with().
 *
 * @see {@link MatterSpecification.v161.Device} § 2.2
 */
export interface PowerSourceEndpoint extends Identity<typeof PowerSourceEndpointDefinition> {}

export namespace PowerSourceRequirements {
    /**
     * The PowerSource cluster is required by the Matter specification.
     *
     * We provide this alias to the default implementation {@link PowerSourceServer} for convenience.
     */
    export const PowerSourceServer = BasePowerSourceServer;

    /**
     * An implementation for each server cluster supported by the endpoint per the Matter specification.
     */
    export const server = { mandatory: { PowerSource: PowerSourceServer } };
}

export const PowerSourceEndpointDefinition = MutableEndpoint({
    name: "PowerSource",
    deviceType: 0x11,
    deviceRevision: 1,
    deviceClass: DeviceClassification.Utility,
    requirements: PowerSourceRequirements,
    behaviors: SupportedBehaviors()
});

Object.freeze(PowerSourceEndpointDefinition);
export const PowerSourceEndpoint: PowerSourceEndpoint = PowerSourceEndpointDefinition;
