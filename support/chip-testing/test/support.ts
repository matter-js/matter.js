/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Boot, Environment, Logger, LogDestination, LogFormat, LogLevel, RuntimeService } from "@matter/main";
import { type Subject, testEvidenceRoot, TestEvidenceWriter } from "@matter/testing";
import {
    AllClustersFullMaxIntervalTestInstance,
    AllClustersNoGroupcastTestInstance,
    AllClustersTestInstance,
} from "../src/AllClustersTestInstance.js";
import { AllDevicesTestInstance } from "../src/AllDevicesTestInstance.js";
import { BridgeTestInstance } from "../src/BridgeTestInstance.js";
import { CameraTestInstance } from "../src/CameraTestInstance.js";
import type { DeviceTestInstanceConstructor } from "../src/GenericTestApp.js";
import { IcdTestInstance } from "../src/IcdTestInstance.js";
import { LockTestInstance } from "../src/LockTestInstance.js";
import { NodeTestInstance } from "../src/NodeTestInstance.js";
import { RvcTestInstance } from "../src/RvcTestInstance.js";
import { TvTestInstance } from "../src/TvTestInstance.js";

chip.onClose(async () => {
    // Terminate and/or wait for any long-running services such as MdnsService
    await Environment.default.maybeGet(RuntimeService)?.close();
});

// The device log of a test's evidence carries what a component logs per operation, which the console level leaves out.
// Boot.reboot() replaces Logger.destinations before every spec file, so Boot.init installs it again each time.
if (testEvidenceRoot() !== undefined) {
    Boot.init(() => {
        Logger.destinations["test-evidence-device"] = LogDestination({
            name: "test-evidence-device",
            level: LogLevel.DEBUG,
            format: LogFormat("plain"),
            write: text => TestEvidenceWriter.current?.deviceLine(text),
        });
    });
}

NodeTestInstance.forceFastTimeouts = true;
NodeTestInstance.nonvolatileEvents = true;
NodeTestInstance.testEnableKey = "000102030405060708090a0b0c0d0e0f";

// CHIP master, which these tests run against, is on the next Matter line, so every forward feature is on, including
// pqc-phase-1.  Covers every matter.js node of the run: the subjects below and the cert subjects of src/cert, which all
// run in this process
MockForwardFeatures.enableAll();

export function App(implementation: DeviceTestInstanceConstructor<NodeTestInstance>): Subject.Factory {
    const factory: Subject.Factory = (domain: string, options?: Subject.Options) => {
        return new implementation({
            domain,
            async commandPipeFactory(_subject, name) {
                await chip.openPipe(name);
            },
            discriminator: 3840,
            passcode: 20202021,
            appArgs: options?.appArgs,
        });
    };

    factory.pics = implementation.pics;

    return factory;
}

export const AllClustersApp = App(AllClustersTestInstance);
export const AllClustersNoGroupcastApp = App(AllClustersNoGroupcastTestInstance);
export const AllClustersFullMaxIntervalApp = App(AllClustersFullMaxIntervalTestInstance);
export const AllDevicesApp = App(AllDevicesTestInstance);
export const BridgeApp = App(BridgeTestInstance);
export const TvApp = App(TvTestInstance);
export const RvcApp = App(RvcTestInstance);
export const LitIcdApp = App(IcdTestInstance);
export const CameraApp = App(CameraTestInstance);
export const LockApp = App(LockTestInstance);

// chip-test-header app names (in the harness form chipAppName() produces: strip ${...},
// CHIP_/_APP affixes, lower-kebab-case) → factory. When a python test descriptor names an
// app via chip header `app: ${FOO_APP}`, the framework dispatches to the matching factory.
chip.subjectFor("all-clusters", AllClustersApp);
chip.subjectFor("all-clusters-no-groupcast", AllClustersNoGroupcastApp);
chip.subjectFor("all-devices", AllDevicesApp);
chip.subjectFor("bridge", BridgeApp);
chip.subjectFor("tv", TvApp);
chip.subjectFor("rvc", RvcApp);
chip.subjectFor("lit-icd", LitIcdApp);
chip.subjectFor("lock", LockApp);

chip.defaultSubject = AllClustersApp;
