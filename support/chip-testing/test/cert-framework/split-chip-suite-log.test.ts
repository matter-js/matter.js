/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { STEP_BANNER_RULE } from "@matter/testing";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitChipSuiteLog } from "../../src/evidence/split-chip-suite-log.js";

// Shaped like the output of CHIP's scripts/tests/run_test_suite.py at --log-level debug
const RUN = [
    "2026-12-20 01:09:30.800 INFO    Executing the tests in alphabetic order",
    "2026-12-20 01:09:28.430 DEBUG   [W0] Executing: 'ip link add br-0 type bridge' check=True",
    "2026-12-20 01:09:30.900 INFO    [W0] TestSelfFabricRemoval: Starting test",
    "2026-12-20 01:09:30.901 INFO    [W0] TestSelfFabricRemoval: Executing TestSelfFabricRemoval::all-clusters",
    "2026-12-20 01:09:34.026 DEBUG   [W0/APP  STDOUT] TestSelfFabricRemoval: Start AllClustersApp",
    "2026-12-20 01:09:37.500 DEBUG   [W0/PAIR STDOUT] TestSelfFabricRemoval: [CTL] Skipping kICDSendStayActive",
    "\u001b[32m2026-12-20 01:09:38.193 DEBUG   [W0/TEST STDOUT] TestSelfFabricRemoval: ***** Test Step 1 : Wait for the commissioned device to be retrieved\u001b[0m",
    "2026-12-20 01:09:38.200 INFO    [W0/APP  STDERR] TestSelfFabricRemoval: 2026-12-20 01:09:38.199 WARN Device commissioned",
    "2026-12-20 01:09:38.524 DEBUG   [W0/TEST STDOUT] TestSelfFabricRemoval: Run finished in 676ms with 4 steps runned and 1 steps skipped.",
    "2026-12-20 01:09:38.846 INFO    [W0] TestSelfFabricRemoval: ✓ Completed in 7.95 seconds",
    "2026-12-20 01:09:48.635 INFO    [W0] TestAccessControlCluster: Starting test",
    "2026-12-20 01:09:49.000 DEBUG   [W0/APP  STDOUT] TestAccessControlCluster: app line",
    "2026-12-20 01:09:54.974 ERROR   [W0] TestAccessControlCluster: ✗ Failed in 6.34 seconds",
    "Traceback (most recent call last):",
    "Exception: Test script exited with returncode 1",
    "2026-12-20 01:09:55.000 INFO    [W0] TestUnfinished: Starting test",
    "2026-12-20 01:09:55.100 INFO    [Results] Run summary",
    "    summary table row",
];

describe("splitChipSuiteLog", () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "chip-suite-evidence-"));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    async function split(lines = RUN) {
        return splitChipSuiteLog(lines, { root, group: "core", matterJsCommit: "abc", chipRef: "def" });
    }

    async function read(test: string, file: string) {
        return readFile(join(root, "core", test, file), "utf8");
    }

    it("puts the app lines into the device log with a banner at each step", async () => {
        await split();

        expect((await read("TestSelfFabricRemoval", "device.log")).split("\n")).deep.equals([
            "Start AllClustersApp",
            STEP_BANNER_RULE,
            "TestSelfFabricRemoval — Test Step 1: Wait for the commissioned device to be retrieved",
            STEP_BANNER_RULE,
            "2026-12-20 01:09:38.199 WARN Device commissioned",
            "",
        ]);
    });

    it("puts the runner, pairing and test lines into the chip log", async () => {
        await split();

        const chip = await read("TestSelfFabricRemoval", "chip.log");
        expect(chip).contains("[W0] TestSelfFabricRemoval: Starting test");
        expect(chip).contains("[W0/PAIR STDOUT] TestSelfFabricRemoval: [CTL] Skipping kICDSendStayActive");
        expect(chip).contains(`${STEP_BANNER_RULE}\nTestSelfFabricRemoval — Test Step 1`);
        expect(chip).not.contains("Start AllClustersApp");
        expect(chip).not.contains("TestAccessControlCluster");
    });

    it("records verdict, app, steps and skipped count", async () => {
        const entries = await split();

        const record = JSON.parse(await read("TestSelfFabricRemoval", "result.json"));
        expect(record).deep.include({
            test: "TestSelfFabricRemoval",
            kind: "yaml",
            runner: "chip-run-test-suite",
            app: "all-clusters",
            matterJsCommit: "abc",
            chipRef: "def",
            verdict: "pass",
            startedAt: "2026-12-20T01:09:30.900",
            durationMs: 7950,
            steps: [{ id: "1", title: "Wait for the commissioned device to be retrieved" }],
            skippedStepCount: 1,
        });
        expect(entries.map(({ test, verdict }) => ({ test, verdict }))).deep.equals([
            { test: "TestSelfFabricRemoval", verdict: "pass" },
            { test: "TestAccessControlCluster", verdict: "fail" },
            { test: "TestUnfinished", verdict: "fail" },
        ]);
    });

    it("keeps the traceback of a failed test in its chip log", async () => {
        await split();

        const record = JSON.parse(await read("TestAccessControlCluster", "result.json"));
        expect(record.error).equals("✗ Failed in 6.34 seconds");
        expect(record.durationMs).equals(6340);
        expect(await read("TestAccessControlCluster", "chip.log")).contains(
            "Traceback (most recent call last):\nException: Test script exited with returncode 1",
        );
    });

    it("fails a test the log ends in", async () => {
        await split();

        const record = JSON.parse(await read("TestUnfinished", "result.json"));
        expect(record.error).equals("the runner output ended before the test finished");
    });

    it("gives a logger line that names no test to no test", async () => {
        await split();

        const chip = await read("TestUnfinished", "chip.log");
        expect(chip).not.contains("[Results]");
        expect(chip).not.contains("summary table row");
    });

    it("fails a test the log ends in right after its failure", async () => {
        const entries = await split([
            "2026-12-20 01:09:48.635 INFO    [W0] TestLast: Starting test",
            "2026-12-20 01:09:54.974 ERROR   [W0] TestLast: ✗ Failed in 6.34 seconds",
            "Traceback (most recent call last):",
        ]);

        expect(entries.map(({ test, verdict }) => ({ test, verdict }))).deep.equals([
            { test: "TestLast", verdict: "fail" },
        ]);
        expect(await read("TestLast", "chip.log")).contains("Traceback (most recent call last):");
    });

    it("fails a cancelled test with its duration", async () => {
        await split([
            "2026-12-20 01:09:48.635 INFO    [W0] TestCancelled: Starting test",
            "2026-12-20 01:09:50.000 ERROR   [W0] TestCancelled: ✗ Cancelled after 1.37 seconds",
        ]);

        expect(JSON.parse(await read("TestCancelled", "result.json"))).deep.include({
            verdict: "fail",
            error: "✗ Cancelled after 1.37 seconds",
            durationMs: 1370,
        });
    });

    it("fails a test the runner starts again before it finished", async () => {
        const entries = await split([
            "2026-12-20 01:09:48.635 INFO    [W0] TestTwice: Starting test",
            "2026-12-20 01:09:49.000 INFO    [W0] TestTwice: Starting test",
            "2026-12-20 01:09:50.000 INFO    [W0] TestTwice: ✓ Completed in 1.00 seconds",
        ]);

        expect(entries).deep.equals([
            {
                test: "TestTwice",
                dir: join(root, "core", "TestTwice"),
                verdict: "fail",
                steps: 0,
                skipped: 0,
                error: "the runner started the test again",
            },
            { test: "TestTwice", dir: join(root, "core", "TestTwice-2"), verdict: "pass", steps: 0, skipped: 0 },
        ]);
    });

    it("ignores worker lines outside a test", async () => {
        const entries = await split();

        expect(entries.map(({ test }) => test)).not.contains("Executing");
    });

    it("writes the group summary", async () => {
        await split();

        const summary = JSON.parse(await readFile(join(root, "core", "summary.json"), "utf8"));
        expect(summary.verdicts).deep.equals({ pass: 1, fail: 2 });
    });
});
