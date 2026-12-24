/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type TestEvidenceSummaryEntry, TestEvidenceWriter, writeEvidenceSummary } from "@matter/testing";

export interface SplitChipSuiteLogOptions {
    /** The evidence root, as `MATTER_TEST_EVIDENCE_DIR` names it for the matter.js harness. */
    root: string;
    group: string;
    matterJsCommit?: string;
    chipRef?: string;
}

/**
 * A line CHIP's `run_test_suite.py` writes for a test: `<date> <time> <LEVEL> [W<n>[/<SOURCE> STDOUT|STDERR]] <test>: …`.
 * `SOURCE` is `APP` for the device under test, `TEST` for the test script and `PAIR` for commissioning.  Any other
 * name after the worker, such as a thread, is a line of the runner.
 */
const TEST_LINE = /^(\S+) (\S+) +[A-Z]+ +\[W\d+(?:\/(\w+) +STD(?:OUT|ERR)|\/[^\]]*)?\] ([\w.-]+): (.*)$/;

/** Any line the runner's logger writes, as opposed to a continuation line such as a traceback. */
const LOGGER_LINE = /^\d{4}-\d\d-\d\d \S+ +[A-Z]+ /;

const RESULT_PASS = /^✓ Completed in ([\d.]+) seconds/;
const RESULT_FAIL = /^(?:[✗!] )?(?:Failed in|Cancelled after) ([\d.]+) seconds/;
const TARGET = /^Executing [\w.-]+::([\w.-]+)$/;

/**
 * Splits the output of CHIP's `run_test_suite.py`, run with `--log-level debug`, into the per-test evidence the matter.js
 * harness writes for its own runs (see {@link TestEvidenceWriter}): the `APP` lines go to `device.log`, every other line
 * of the test to `chip.log`, and each `***** Test Step` line of the test script adds a banner to both.  A continuation
 * line without the logger's prefix, such as a traceback, belongs to the test that wrote the line before it.  A logger
 * line that names no test, such as the final summary, belongs to no test.
 *
 * A test without a result line when the output ends, because the runner was killed, is recorded as failed.
 *
 * @returns the summary entries, in the order the tests finished
 */
export async function splitChipSuiteLog(
    lines: Iterable<string> | AsyncIterable<string>,
    options: SplitChipSuiteLogOptions,
) {
    const { root, group, matterJsCommit, chipRef } = options;
    const open = new Map<string, TestEvidenceWriter>();
    const entries = new Array<TestEvidenceSummaryEntry>();
    let lastWriter: TestEvidenceWriter | undefined;

    // A failed test stays the target of unprefixed lines, its traceback, until the runner writes its next line
    let failed: { writer: TestEvidenceWriter; error: string; durationMs?: number } | undefined;
    async function closeFailed() {
        if (failed !== undefined) {
            const { writer, error, durationMs } = failed;
            entries.push(await writer.close({ verdict: "fail", error, durationMs }));
            failed = undefined;
        }
    }

    function start(test: string, startedAt: string) {
        const writer = TestEvidenceWriter.open(root, group, test, {
            kind: "yaml",
            runner: "chip-run-test-suite",
            matterJsCommit,
            chipRef,
            startedAt,
        });
        open.set(test, writer);
        return writer;
    }

    for await (const raw of lines) {
        const line = deansify(raw);
        const match = line.match(TEST_LINE);
        if (match === null) {
            if (LOGGER_LINE.test(line)) {
                await closeFailed();
                lastWriter = undefined;
            } else {
                lastWriter?.chipLine(line);
            }
            continue;
        }

        await closeFailed();

        const [, date, time, source, test, message] = match;
        let current = open.get(test);
        if (message === "Starting test") {
            if (current !== undefined) {
                open.delete(test);
                entries.push(await current.close({ verdict: "fail", error: "the runner started the test again" }));
            }
            current = start(test, `${date}T${time}`);
        }
        lastWriter = current;
        if (current === undefined) {
            // A worker line outside a test, such as the network setup, has the same shape as a test line
            continue;
        }

        if (source === "APP") {
            current.deviceLine(message);
            continue;
        }

        if (source === "TEST") {
            current.testScriptLine(line);
        } else {
            current.chipLine(line);
        }

        if (source !== undefined) {
            continue;
        }

        const target = message.match(TARGET)?.[1];
        if (target !== undefined) {
            current.setApp(target);
            continue;
        }
        const passed = message.match(RESULT_PASS);
        if (passed !== null) {
            open.delete(test);
            entries.push(await current.close({ verdict: "pass", durationMs: secondsToMs(passed[1]) }));
            continue;
        }
        const failure = message.match(RESULT_FAIL);
        if (failure !== null) {
            open.delete(test);
            failed = { writer: current, error: message, durationMs: secondsToMs(failure[1]) };
        }
    }

    await closeFailed();
    for (const writer of open.values()) {
        entries.push(
            await writer.close({ verdict: "fail", error: "the runner output ended before the test finished" }),
        );
    }

    await writeEvidenceSummary(root, group, entries);
    return entries;
}

function secondsToMs(seconds: string | undefined) {
    return seconds === undefined ? undefined : Math.round(Number.parseFloat(seconds) * 1000);
}

// oxlint-disable-next-line no-control-regex
const ANSI = /[\u001b\u009b][[()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

function deansify(text: string) {
    return text.replace(ANSI, "");
}
