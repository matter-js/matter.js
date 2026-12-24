/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { env } from "node:process";
import { resolveChipBinsSource } from "./chip-bins.js";
import { FIFO_PATH } from "./container-command-pipe.js";
import type { PicsSource } from "./pics/source.js";

/**
 * Significant locations within the test container.
 *
 * The container generally adheres to file layout within connectedhomeip.  This avoids various obscure path
 * configuration options for build tooling and test frameworks, plus at least one place where the path is hard-coded.
 */
export namespace ContainerPaths {
    export const yamlRunner = `/scripts/tests/chipyaml/chiptool.py`;
    export const descriptorFile = `/lib/test-descriptor.json`;
    export const pythonCommissioner = `/src/python_testing/hello_test.py`;
    export const chipPics = "/src/app/tests/suites/certification/ci-pics-values";
    export const accessoryClient =
        "/usr/local/lib/python3.12/dist-packages/matter/yamltests/pseudo_clusters/clusters/accessory_server_bridge.py";
    export const dummyWsServer = "/bin/mjs-ws-dummy";

    /**
     * Where the harness "chip" container's `configureContainer()` bind-mounts the host directory
     * `chip-bins.ts`'s extraction fills, when `MATTER_CHIP_BINS_SOURCE=cert-bins` selects the
     * official `connectedhomeip/chip-cert-bins` binaries for the classic yaml/python tests.
     */
    export const officialChipBinsDir = "/official-chip-bins";
}

export type ContainerPathsType = typeof ContainerPaths;
export interface ContainerPaths extends ContainerPathsType {}

/** Name of the shared harness composition `chip/state.ts`'s `configureContainer()` starts. */
export const HARNESS_COMPOSITION_NAME = "matter.js";

/** Part name of the harness composition's dbus sidecar. */
export const HARNESS_DBUS_PART_NAME = "dbus";

/** Container that serializes test runs on one host; see {@link acquireHarnessLock}. */
export const HARNESS_LOCK_NAME = `${HARNESS_COMPOSITION_NAME}-harness-lock`;

/**
 * Container name of the harness composition's dbus sidecar (`Composition.add` names containers
 * `<composition>-<part>`). Cert-test chip-docker subjects check for this container and reuse the
 * harness's dbus/mdns pair instead of starting their own — see `chip/cert/chip-app-subject.ts`'s
 * `ChipDockerDevice`.
 */
export const HARNESS_DBUS_CONTAINER = `${HARNESS_COMPOSITION_NAME}-${HARNESS_DBUS_PART_NAME}`;

/**
 * Specify the base filename to use for a test.  This specifies a "winner" in the case of conflicts.
 */
export interface TestConflictResolutions {
    [name: string]: string;
}

/**
 * Other misc configuration.
 */
export namespace Constants {
    export const selectedPlatform = env.MATTER_CHIP_PLATFORM;

    /**
     * We only publish for x86.  This is appropriate for GH CI and runs fine under emulation on MacOS
     *
     * TODO - if/when we do publish arm64 images, make the native architecture the default
     */
    export const platform = selectedPlatform || "linux/amd64";

    export const networkName = "matter.js-chip";

    /**
     * We only have one container.  We use it both for MDNS (dbus + avahi) and CHIP
     */
    export const imageName = env.MATTER_CHIP_IMAGE || "ghcr.io/matter-js/chip:latest";
    export const mdnsVolumeName = env.MATTER_MDNS_VOLUME || "matter.js-mdns";

    /**
     * How long a run waits for another run on the same Docker daemon to release the harness
     * (`MATTER_CHIP_HARNESS_WAIT_MINUTES`, default 60; 0 fails at once when another run holds it). Read when the harness starts, so a bad value
     * fails only runs that use it.
     */
    export function harnessWaitMs() {
        return harnessWaitMinutes(env.MATTER_CHIP_HARNESS_WAIT_MINUTES) * 60_000;
    }

    export const useLocalController = !!env.MATTER_LOCAL_CONTROLLER;
    export const controllerPort = env.MATTER_CONTROLLER_PORT ? parseInt(env.MATTER_CONTROLLER_PORT, 10) : 9002;

    export const initTimeout = 60_000;
    export const defaultTimeoutMs = 60_000;

    /**
     * We set the commissioning timeout value very low because this timeout is tested and waiting the default 180s.
     * sucks.  The timeout must be high enough for actual commissioning to succeed.
     */
    const subjectCommissioningTimeoutS = 3;

    /**
     * The test harness sits around a bit after opening commissioning window.  Doesn't mention why, but I reeeally hate
     * sitting around.  So aggressively tune from default 5s. to 500ms.
     */
    const delayAfterOpeningCommissioningWindowMs = 500;

    /**
     * The server will not find chip-tool unless we provide an explicit path.  The failure mode is a little
     * non-obvious as it doesn't try to start the server but attempts to establish a websocket connection regardless.
     *
     * When MATTER_CHIP_BINS_SOURCE=cert-bins, points at the official chip-tool binary bind-mounted
     * into the container at {@link ContainerPaths.officialChipBinsDir} (see chip/state.ts's
     * configureContainer) instead of the one baked into matter.js's own image.
     */
    export const chipToolPath =
        resolveChipBinsSource() === "cert-bins" ? `${ContainerPaths.officialChipBinsDir}/chip-tool` : "/bin/chip-tool";

    /**
     * Default arguments provided to the YAML runner.
     */
    export const YamlRunnerArgs = [
        // This makes CHIP logs unconditional which would be nice if it intermingled with our logs but currently they
        // only appear once test is run; haven't tracked down how to stream them yet
        // "--show_adapter_logs",
        // "true",

        "--PIXIT.CADMIN.CwDuration",
        `${subjectCommissioningTimeoutS}`,

        "--waitAfterCommissioning",
        `${delayAfterOpeningCommissioningWindowMs}`,

        "--server_path",
        chipToolPath,
    ];

    /**
     * Container-side paths for restart flag file communication.  The directory is bind-mounted from a host
     * temp dir so our monitor can detect the file without docker exec polling.  The test framework writes a
     * command string ("restart", "factory reset", etc.) to the file; our monitor deletes it after completing
     * the action.
     */
    export const RestartFlagDir = "/restart-flags";
    export const RestartFlagFile = `${RestartFlagDir}/flag`;

    /**
     * Default arguments provided to the Python runner.
     */
    export const PythonRunnerArgs = ["--app-pipe", FIFO_PATH, "--restart-flag-file", RestartFlagFile];

    export const defaultPics: PicsSource = {
        kind: "composite",
        sources: [
            { kind: "chip", name: ContainerPaths.chipPics },
            { kind: "file", name: "src/chip/matter-js-pics.properties" },
        ],
    };
}

function harnessWaitMinutes(value: string | undefined) {
    if (value === undefined || value.trim() === "") {
        return 60;
    }
    const minutes = Number(value);
    if (!Number.isFinite(minutes) || minutes < 0) {
        throw new Error(`MATTER_CHIP_HARNESS_WAIT_MINUTES must be a number of minutes >= 0, got "${value}"`);
    }
    return minutes;
}
