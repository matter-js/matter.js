/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/*** THIS FILE IS GENERATED, DO NOT EDIT ***/

import { IdentifyServer as BaseIdentifyServer } from "../behaviors/identify/IdentifyServer.js";
import { SwitchServer as BaseSwitchServer } from "../behaviors/switch/SwitchServer.js";
import { BindingServer as BaseBindingServer } from "../behaviors/binding/BindingServer.js";
import { ChimeClient as BaseChimeClient } from "../behaviors/chime/ChimeClient.js";
import { MutableEndpoint } from "../endpoint/type/MutableEndpoint.js";
import { SupportedBehaviors } from "../endpoint/properties/SupportedBehaviors.js";
import type { Identity } from "@matter/general";

/**
 * A Doorbell device is a switch which when pressed usually causes a Chime to activate.
 *
 * @see {@link MatterSpecification.v161.Device} § 16.9
 */
export interface DoorbellDevice extends Identity<typeof DoorbellDeviceDefinition> {}

export namespace DoorbellRequirements {
    /**
     * The Identify cluster is required by the Matter specification.
     *
     * We provide this alias to the default implementation {@link IdentifyServer} for convenience.
     */
    export const IdentifyServer = BaseIdentifyServer;

    /**
     * The Switch cluster is required by the Matter specification.
     *
     * This version of {@link SwitchServer} is specialized per the specification.
     */
    export const SwitchServer = BaseSwitchServer.with("MomentarySwitch");

    /**
     * The Binding cluster is required by the Matter specification.
     *
     * We provide this alias to the default implementation {@link BindingServer} for convenience.
     */
    export const BindingServer = BaseBindingServer;

    /**
     * The Chime cluster is required by the Matter specification.
     *
     * We provide this alias to the default implementation {@link ChimeClient} for convenience.
     */
    export const ChimeClient = BaseChimeClient;

    /**
     * An implementation for each server cluster supported by the endpoint per the Matter specification.
     */
    export const server = { mandatory: { Identify: IdentifyServer, Switch: SwitchServer, Binding: BindingServer } };

    /**
     * A definition for each client cluster supported by the endpoint per the Matter specification.
     */
    export const client = { mandatory: { Chime: ChimeClient } };
}

export const DoorbellDeviceDefinition = MutableEndpoint({
    name: "Doorbell",
    deviceType: 0x148,
    deviceRevision: 2,
    requirements: DoorbellRequirements,
    behaviors: SupportedBehaviors(
        DoorbellRequirements.server.mandatory.Identify,
        DoorbellRequirements.server.mandatory.Switch,
        DoorbellRequirements.server.mandatory.Binding
    )
});

Object.freeze(DoorbellDeviceDefinition);
export const DoorbellDevice: DoorbellDevice = DoorbellDeviceDefinition;
