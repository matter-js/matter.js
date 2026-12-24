/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    ChipCertTestSkippedError,
    ChipCertTestUndrivenError,
    ChipTestNoVerdictError,
    PythonTestOutcome,
    skippedStepOf,
    skippedStepCountOf,
    stepOf,
} from "../../src/chip/chip-test-common.js";
import { TestDescriptor } from "../../src/test-descriptor.js";

describe("chip-test-common", () => {
    describe("stepOf", () => {
        it("returns the id and title of a python step line", () => {
            expect(stepOf("[MatterTest] 11-12 18:08:25.373 INFO ***** Test Step 2b : TH reads OnOff")).deep.equals({
                id: "2b",
                title: "TH reads OnOff",
            });
        });

        it("returns the id and title of a YAML step line", () => {
            expect(stepOf("      ***** Test Step 0 : Wait for the commissioned device to be retrieved")).deep.equals({
                id: "0",
                title: "Wait for the commissioned device to be retrieved",
            });
        });

        it("ignores other lines", () => {
            expect(stepOf("**** Skipping: 2b")).undefined;
            expect(stepOf("Test Step 1 : no marker")).undefined;
        });
    });

    describe("skippedStepCountOf", () => {
        it("returns the skipped count of the YAML runner's closing line", () => {
            expect(skippedStepCountOf("Run finished in 676ms with 4 steps runned and 2 steps skipped.")).equals(2);
        });

        it("ignores other lines", () => {
            expect(skippedStepCountOf("Run finished in 676ms")).undefined;
        });
    });

    describe("skippedStepOf", () => {
        it("returns the step of the line a python test logs for a skipped step", () => {
            expect(skippedStepOf("[MatterTest] 11-12 18:08:25.373 INFO **** Skipping: 2b")).equals("2b");
            expect(skippedStepOf("INFO:root:**** Skipping: 8d")).equals("8d");
        });

        it("ignores step headers and other mentions of skipping", () => {
            expect(skippedStepOf("[MatterTest] 11-12 18:08:25.373 INFO ***** Test Step 2b : TH reads")).undefined;
            expect(skippedStepOf("Skipping commissionable node discovery over BLE")).undefined;
            expect(skippedStepOf("**** Skipping:")).undefined;
        });
    });

    describe("PythonTestOutcome", () => {
        function outcomeOf(...lines: string[]) {
            const outcome = new PythonTestOutcome();
            for (const line of lines) {
                outcome.observe(line);
            }
            return outcome;
        }

        it("reports a test that skipped itself as skipped, not passed", () => {
            const outcome = outcomeOf(
                "11-13 11:31:36.644 INFO     [Test] test_TC_PWRTL_2_2",
                "11-13 11:31:38.369 INFO     [Test] test_TC_PWRTL_2_2 SKIP",
            );
            expect(outcome.skipped).true;
            expect(outcome.passed).false;
        });

        it("reports a pass in either format", () => {
            expect(outcomeOf("INFO     [Test] test_TC_X_1_1 PASS").passed).true;
            expect(outcomeOf("Final result: PASS !").passed).true;
        });

        it("reports neither for the start line or a step skip", () => {
            const outcome = outcomeOf(
                "11-13 11:31:36.644 INFO     [Test] test_TC_PWRTL_2_2",
                "[MatterTest] 11-12 18:08:25.373 INFO **** Skipping: 2b",
                "Skipping test from /src/python_testing/TC_PWRTL_2_2.py: test_TC_PWRTL_2_2",
            );
            expect(outcome.skipped).false;
            expect(outcome.passed).false;
        });

        it("reports no verdict for output without a pass or a skip line", () => {
            const outcome = outcomeOf("some output", "no verdict here");
            expect(outcome.passed).false;
            expect(outcome.skipped).false;
        });

        it("reports a pass when a pass line comes with a skip line", () => {
            const outcome = outcomeOf("INFO [Test] test_a SKIP", "Final result: PASS !");
            expect(outcome.passed).true;
            expect(outcome.skipped).false;
        });
    });
});

describe("chip test verdict errors", () => {
    it("names the runner, the test and the detail", () => {
        const error = new ChipTestNoVerdictError("Yaml", "4.1", "; detail");
        expect(error.message).equals("Yaml test 4.1 exited without error but did not indicate successful test; detail");
        expect(error.test).equals("4.1");
    });

    it("gives each cert verdict error its own class and name", () => {
        const skipped = new ChipCertTestSkippedError("4.1");
        const undriven = new ChipCertTestUndrivenError("4.1");
        expect(skipped).instanceOf(ChipCertTestSkippedError);
        expect(skipped).not.instanceOf(ChipCertTestUndrivenError);
        expect(skipped.name).equals("ChipCertTestSkippedError");
        expect(skipped.message).contains("skipped itself");
        expect(undriven).instanceOf(ChipCertTestUndrivenError);
        expect(undriven.name).equals("ChipCertTestUndrivenError");
        expect(undriven.message).contains("nothing drove the DUT");
    });
});

describe("TestDescriptor.merge", () => {
    it("keeps the skipped step count of a previous run the new run does not report", () => {
        const update: TestDescriptor = { name: "4.5", kind: "py" };
        const merged = TestDescriptor.merge({ name: "4.5", kind: "py", passed: true, skippedSteps: 40 }, update);
        expect(merged.skippedSteps).equals(40);
    });

    it("drops an earlier verdict for a test that ran again without one", () => {
        const update: TestDescriptor = { name: "2.2", kind: "py", runAt: new Date() };
        const merged = TestDescriptor.merge({ name: "2.2", kind: "py", passed: true, durationMs: 500 }, update);
        expect(merged.passed).undefined;
        expect(merged.durationMs).undefined;
    });

    it("keeps the verdict of a test that did not run", () => {
        const update: TestDescriptor = { name: "2.2", kind: "py" };
        const merged = TestDescriptor.merge({ name: "2.2", kind: "py", passed: true, durationMs: 500 }, update);
        expect(merged.passed).true;
    });
});
