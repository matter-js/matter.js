/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Endpoint } from "@matter/main";
import { MountedOnOffControlDevice } from "@matter/main/devices/mounted-on-off-control";
import type { EndpointNumber } from "@matter/main/types";
import { TEST_SCENE_TABLE_SIZE } from "../cluster/scene-table.js";
import { registerDeviceType } from "./DeviceTypeRegistry.js";

registerDeviceType({
    name: "mounted-on-off-control",
    async create(parent: Endpoint, endpoint: EndpointNumber) {
        const ep = new Endpoint(MountedOnOffControlDevice, {
            number: endpoint,
            scenesManagement: { sceneTableSize: TEST_SCENE_TABLE_SIZE },
        });
        await parent.add(ep);
        return { endpoint: ep };
    },
});
