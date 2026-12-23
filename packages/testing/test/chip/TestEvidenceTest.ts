/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    STEP_BANNER_RULE,
    testEvidenceRoot,
    TestEvidenceWriter,
    writeEvidenceSummary,
} from "../../src/chip/test-evidence.js";

describe("TestEvidenceWriter", () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "test-evidence-"));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    function open(test = "TC_OO_2_1") {
        return TestEvidenceWriter.open(root, "core", test, {
            kind: "python",
            runner: "matter-test",
            app: "all-clusters",
        });
    }

    async function lines(dir: string, file: string) {
        return (await readFile(join(dir, file), "utf8")).split("\n");
    }

    it("writes a step banner into both logs where the step starts", async () => {
        const writer = open();
        writer.deviceLine("device before");
        writer.chipLine("chip before");
        writer.beginStep("1", "TH reads OnOff");
        writer.deviceLine("device during");
        const entry = await writer.close({ verdict: "pass" });

        const banner = [STEP_BANNER_RULE, "TC_OO_2_1 — Test Step 1: TH reads OnOff", STEP_BANNER_RULE];
        expect(await lines(entry.dir, "device.log")).deep.equals(["device before", ...banner, "device during", ""]);
        expect(await lines(entry.dir, "chip.log")).deep.equals(["chip before", ...banner, ""]);
    });

    it("starts a step only once when the runner prints its line twice", async () => {
        const writer = open();
        writer.beginStep("1", "TH reads OnOff");
        writer.beginStep("1", "TH reads OnOff");
        writer.beginStep("2", "TH writes OnOff");
        const entry = await writer.close({ verdict: "pass" });

        expect(entry.steps).equals(2);
        expect((await lines(entry.dir, "device.log")).filter(line => line.includes("Test Step"))).deep.equals([
            "TC_OO_2_1 — Test Step 1: TH reads OnOff",
            "TC_OO_2_1 — Test Step 2: TH writes OnOff",
        ]);
    });

    it("records the app it learns after opening", async () => {
        const writer = TestEvidenceWriter.open(root, "core", "TC_OO_2_1", { kind: "yaml", runner: "matter-test" });
        writer.setApp("all-clusters");
        const entry = await writer.close({ verdict: "pass" });

        expect(JSON.parse(await readFile(join(entry.dir, "result.json"), "utf8")).app).equals("all-clusters");
    });

    it("strips ANSI escapes from log lines", async () => {
        const writer = open();
        writer.deviceLine("\u001b[32mgreen\u001b[0m text");
        const entry = await writer.close({ verdict: "pass" });

        expect(await lines(entry.dir, "device.log")).deep.equals(["green text", ""]);
    });

    it("records the run in result.json", async () => {
        const writer = open();
        writer.beginStep("1", "first");
        writer.beginStep("2a", "second");
        writer.skippedStep("2a");
        writer.skippedStep("2a");
        const entry = await writer.close({ verdict: "fail", error: "step 2a failed", durationMs: 1234 });

        const record = JSON.parse(await readFile(join(entry.dir, "result.json"), "utf8"));
        expect(record).deep.include({
            test: "TC_OO_2_1",
            group: "core",
            kind: "python",
            runner: "matter-test",
            app: "all-clusters",
            verdict: "fail",
            error: "step 2a failed",
            durationMs: 1234,
            steps: [
                { id: "1", title: "first" },
                { id: "2a", title: "second" },
            ],
            skippedSteps: ["2a"],
        });
        expect(record.startedAt).a("string");
        expect(entry).deep.equals({
            test: "TC_OO_2_1",
            dir: entry.dir,
            verdict: "fail",
            steps: 2,
            skipped: 1,
            error: "step 2a failed",
        });
    });

    it("records a skipped step count where the runner reports only a count", async () => {
        const writer = open();
        writer.skippedStepCount(3);
        const entry = await writer.close({ verdict: "pass" });

        const record = JSON.parse(await readFile(join(entry.dir, "result.json"), "utf8"));
        expect(record.skippedStepCount).equals(3);
        expect(entry.skipped).equals(3);
    });

    it("names the folder after the test without path separators", async () => {
        const entry = await open("TC_PS_3_1/run16::all-clusters").close({ verdict: "pass" });

        expect(entry.dir).equals(join(root, "core", "TC_PS_3_1_run16__all-clusters"));
    });

    it("never overwrites an earlier run of the same test", async () => {
        const first = await open().close({ verdict: "fail" });
        const second = await open().close({ verdict: "pass" });

        expect(second.dir).equals(`${first.dir}-2`);
        expect(JSON.parse(await readFile(join(first.dir, "result.json"), "utf8")).verdict).equals("fail");
    });

    it("ignores lines that arrive after close", async () => {
        const writer = open();
        const entry = await writer.close({ verdict: "pass" });
        writer.deviceLine("late");
        writer.chipLine("late");
        writer.beginStep("9", "late");
        writer.setApp("late");

        expect(await readFile(join(entry.dir, "device.log"), "utf8")).equals("");
        expect(await writer.close({ verdict: "fail" })).deep.equals(entry);
        expect(JSON.parse(await readFile(join(entry.dir, "result.json"), "utf8"))).deep.include({
            app: "all-clusters",
            steps: [],
        });
    });

    it("reports a write error instead of failing", async () => {
        const writer = open();
        rmSync(writer.dir, { recursive: true });
        writer.deviceLine("lost");
        const entry = await writer.close({ verdict: "pass" });

        expect(entry.verdict).equals("pass");
        expect(entry.evidenceError).match(/^(device|chip)\.log could not be written: ENOENT/);
    });

    it("takes a YAML skip line for a PICS expression, not a step", async () => {
        const writer = TestEvidenceWriter.open(root, "core", "Test_TC_OO_2_1", { kind: "yaml", runner: "matter-test" });
        writer.testScriptLine("\t\t**** Skipping: OO.S == false");
        writer.testScriptLine("\t\t**** Skipping: OO.S == false");
        writer.testScriptLine("Run finished in 12ms with 5 steps runned and 2 steps skipped.");
        const entry = await writer.close({ verdict: "pass" });

        expect(entry.skipped).equals(2);
    });

    it("records steps and skips from the lines of a test script", async () => {
        const writer = open();
        writer.testScriptLine(
            "[MatterTest] 12-20 01:09:31.100 INFO \u001b[32m***** Test Step 1 : TH reads OnOff\u001b[0m",
        );
        writer.testScriptLine("[MatterTest] 12-20 01:09:31.200 INFO **** Skipping: 2");
        writer.testScriptLine("Run finished in 12ms with 5 steps runned and 4 steps skipped.");
        const entry = await writer.close({ verdict: "pass" });

        const record = JSON.parse(await readFile(join(entry.dir, "result.json"), "utf8"));
        expect(record).deep.include({
            steps: [{ id: "1", title: "TH reads OnOff" }],
            skippedSteps: ["2"],
            skippedStepCount: 4,
        });
        expect(await lines(entry.dir, "chip.log")).contains(
            "[MatterTest] 12-20 01:09:31.100 INFO ***** Test Step 1 : TH reads OnOff",
        );
    });

    it("writes the summary of a group", async () => {
        const entry = await open().close({ verdict: "pass" });
        await writeEvidenceSummary(root, "core", [entry]);

        expect(await readdir(join(root, "core"))).deep.equals(["TC_OO_2_1", "summary.json"]);
        const summary = JSON.parse(await readFile(join(root, "core", "summary.json"), "utf8"));
        expect(summary).deep.equals({
            group: "core",
            total: 1,
            verdicts: { pass: 1 },
            tests: [{ test: "TC_OO_2_1", dir: "TC_OO_2_1", verdict: "pass", steps: 0, skipped: 0 }],
        });
    });

    it("is enabled only by MATTER_TEST_EVIDENCE_DIR", () => {
        expect(testEvidenceRoot({})).undefined;
        expect(testEvidenceRoot({ MATTER_TEST_EVIDENCE_DIR: "" })).undefined;
        expect(testEvidenceRoot({ MATTER_TEST_EVIDENCE_DIR: "/x" })).equals("/x");
    });
});
