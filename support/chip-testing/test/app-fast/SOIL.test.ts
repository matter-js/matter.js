/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Subject } from "@matter/testing";
import { AllDevicesApp } from "../support.js";

// CHIP runs SOIL 2.2 on its all-clusters app, which matter.js's all-clusters test app has no soil sensor on
const SoilSensorApp: Subject.Factory = (domain, options) =>
    AllDevicesApp(domain, { ...options, appArgs: [...(options?.appArgs ?? []), "--device", "soil-sensor"] });
SoilSensorApp.pics = AllDevicesApp.pics;

describe("SOIL", () => {
    chip("SOIL/2.1");
    chip("SOIL/2.2").subject(SoilSensorApp);
});
