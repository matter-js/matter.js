/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import colors from "ansi-colors";

// `\S+`, not `\d+`: MatterBaseTest.print_step (matter_testing.py) accepts any step identifier, and
// named-step TCs (e.g. TC-SC-3.5's "1a"/"1b"/"1c") print alphanumeric ones, not just plain numbers.
const STEP_LINE = /^(.*\s\*{5})\s+(Test Step (\S+))\s+:(?:\s+(\S.*)|\S.*)$/;

/**
 * The step a line of a CHIP python or YAML test starts, from the `***** Test Step <id> : <title>` line both print.
 */
export function stepOf(line: string) {
    const match = line.match(STEP_LINE);
    if (match) {
        return { id: match[3], title: match[4] ?? "" };
    }
}

/**
 * Parses the step marker common to both CHIP test types.
 *
 * Adds coloring to improve visibility and updates the runner's state.
 */
export function parseStep(line: string, step: (name: string) => void) {
    const stepMatch = line.match(STEP_LINE);
    if (stepMatch) {
        const [, prefix, stepNum, , stepName] = stepMatch;
        step(stepName);
        return `${prefix} ${colors.reset.greenBright(`${colors.bold(stepNum)} : ${stepName}`)}`;
    }
    return line;
}

/**
 * How many steps a CHIP YAML test skipped, from the line the YAML runner closes a test with (`Run finished in <t> with
 * <n> steps runned and <m> steps skipped.`).
 */
export function skippedStepCountOf(line: string) {
    const count = line.match(/Run finished in \d+ms with \d+ steps runned and (\d+) steps skipped/)?.[1];
    return count === undefined ? undefined : Number.parseInt(count, 10);
}

/**
 * The step a line of a CHIP python test reports as skipped, from the line MatterBaseTest.mark_current_step_skipped
 * (matter_testing.py) logs, also for each step of mark_step_range_skipped.  The python runner writes each log line
 * more than once, so callers count distinct steps.
 */
export function skippedStepOf(line: string) {
    return line.match(/\*{4} Skipping: (\S+)/)?.[1];
}

/**
 * The verdict a CHIP python test states in its output, fed one line at a time.  A run executes one test method, so
 * its output carries at most one mobly result line (`[Test] <name> PASS|SKIP|…`).
 *
 * A test that skips itself, for example when `run_if_endpoint_matches` finds no endpoint with the feature it needs,
 * logs `[Test] <name> SKIP` and exits 0 without a pass line.  The verdict is read only after a zero exit code.
 */
export class PythonTestOutcome {
    #passed = false;
    #skipped = false;

    observe(line: string) {
        if (line.indexOf("Final result: PASS") !== -1) {
            // Old format
            this.#passed = true;
        } else if (/\[Test\]\s+\S+\s+PASS$/.test(line)) {
            // New format
            this.#passed = true;
        } else if (/\[Test\]\s+\S+\s+SKIP$/.test(line)) {
            this.#skipped = true;
        }
    }

    get passed() {
        return this.#passed;
    }

    /** The test skipped itself and did not pass. */
    get skipped() {
        return this.#skipped && !this.#passed;
    }
}

/**
 * Thrown when a CHIP test skipped itself rather than passing or failing, so the harness reports it as skipped.
 */
export class ChipTestSkippedError extends Error {
    override name = "ChipTestSkippedError";
    constructor(readonly test: string) {
        super(`CHIP test ${test} skipped itself`);
    }
}

/**
 * Thrown when a CHIP test run ended without error but its output states neither a pass nor a skip, so the run proves
 * nothing.  `detail` is appended to the message and starts with `; `.
 *
 * Extends `Error` because `@matter/testing` does not depend on `@matter/general`.
 */
export class ChipTestNoVerdictError extends Error {
    override name = "ChipTestNoVerdictError";
    constructor(
        readonly runner: "Python" | "Yaml",
        readonly test: string,
        detail = "",
    ) {
        super(`${runner} test ${test} exited without error but did not indicate successful test${detail}`);
    }
}

/**
 * Thrown when a cert test that must run to a pass skipped itself, so it proves nothing about the DUT.
 */
export class ChipCertTestSkippedError extends Error {
    override name = "ChipCertTestSkippedError";
    constructor(
        readonly test: string,
        detail = "",
    ) {
        super(`Python test ${test} skipped itself, so it proves nothing about the DUT${detail}`);
    }
}

/**
 * Thrown when a cert test reported a pass although none of its prompt handlers ever fired.
 */
export class ChipCertTestUndrivenError extends Error {
    override name = "ChipCertTestUndrivenError";
    constructor(
        readonly test: string,
        detail = "",
    ) {
        super(`Python test ${test} reported success but nothing drove the DUT${detail}`);
    }
}
