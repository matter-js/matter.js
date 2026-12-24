/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AggregatorDt } from "@matter/model";
import type { Endpoint as NodeEndpoint } from "@matter/node";
import type { ComposedDevice } from "./ComposedDevice.js";
import type { Device } from "./Device.js";
import { getDeviceTypeDefinitionFromModelByCode } from "./DeviceTypes.js";
import { Endpoint, type EndpointOptions } from "./Endpoint.js";

/**
 * An Aggregator is a special endpoint that exposes multiple devices as a "bridge" into the matter ecosystem.
 * Devices added must already have the BridgedDeviceBasicInformationCluster configured.
 *
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export class Aggregator extends Endpoint {
    /**
     * Create a new Aggregator instance and optionally directly add devices to it. If this is used the devices must
     * already have the BridgedDeviceBasicInformationCluster added!
     *
     * @param endpoint Underlying ClientEndpoint instance
     * @param devices Array of devices to add
     * @param options Optional Endpoint options
     */
    constructor(endpoint: NodeEndpoint, devices: Device[] = [], options: EndpointOptions = {}) {
        // Aggregator is a Composed device with an Aggregator device type
        super(endpoint, [getDeviceTypeDefinitionFromModelByCode(AggregatorDt.id)!], options);
        devices.forEach(device => this.addChildEndpoint(device));
    }

    /**
     * Returns all bridged devices added to the Aggregator
     *
     * @returns Array of bridged devices
     */
    getBridgedDevices() {
        return this.getChildEndpoints();
    }

    removeBridgedDevice(device: Device | ComposedDevice) {
        this.removeChildEndpoint(device);
    }
}
