/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { deansify } from "../util/text.js";
import { skippedStepCountOf, skippedStepOf, stepOf } from "./chip-test-common.js";

/** The rule above and below the title of a step banner, in this evidence and in the certification evidence. */
export const STEP_BANNER_RULE = "-".repeat(70);

/** The title line of a step banner, in this evidence and in the certification evidence. */
export function stepBannerTitle(test: string, id: string | number, title: string) {
    return `${test} — Test Step ${id}: ${title}`;
}

/**
 * The folder evidence of device-side CHIP tests goes to, from `MATTER_TEST_EVIDENCE_DIR`.  `undefined` when it is unset,
 * which turns the evidence off.
 */
export function testEvidenceRoot(env: Record<string, string | undefined> = process.env) {
    return env.MATTER_TEST_EVIDENCE_DIR || undefined;
}

/** What a test run is, as its evidence states it. */
export interface TestEvidenceMeta {
    kind: "python" | "yaml";
    /** `matter-test` for the matter.js test harness, `chip-run-test-suite` for CHIP's `run_test_suite.py`. */
    runner: "matter-test" | "chip-run-test-suite";
    /** The test app the device ran. */
    app?: string;
    matterJsCommit?: string;
    /** The CHIP commit or image the test scripts came from. */
    chipRef?: string;
    /**
     * When the test started, as an ISO 8601 time.  Defaults to the time the evidence is opened, in UTC.  A time read
     * from a runner's log has no zone: it is the runner's local time.
     */
    startedAt?: string;
}

/** How a test run ended. */
export interface TestEvidenceOutcome {
    verdict: "pass" | "fail" | "skip";
    error?: string;
    durationMs?: number;
}

export interface TestEvidenceStep {
    id: string;
    title: string;
}

/** The content of a test's `result.json`. */
export interface TestEvidenceRecord extends TestEvidenceMeta, TestEvidenceOutcome {
    test: string;
    group: string;
    startedAt: string;
    /**
     * The steps the test script announced, in order.  A YAML script announces a step it skips as well; such a step is
     * in this list and in {@link skippedStepCount}.
     */
    steps: TestEvidenceStep[];
    /** The steps the test reported as skipped, where it names them (python). */
    skippedSteps?: string[];
    /** How many steps the test reported as skipped, where it gives only a count (YAML). */
    skippedStepCount?: number;
    /** Why a log of this record is incomplete, if one is. */
    evidenceError?: string;
}

/** One test in a group's `summary.json`. `dir` is relative to the group folder. */
export interface TestEvidenceSummaryEntry {
    test: string;
    dir: string;
    verdict: TestEvidenceOutcome["verdict"];
    steps: number;
    skipped: number;
    error?: string;
    evidenceError?: string;
}

/**
 * Writes the evidence of one device-side CHIP test to `<root>/<group>/<test>/`:
 *
 * - `device.log`: the lines of the device under test
 * - `chip.log`: the lines of the test side (test script, commissioning, runner)
 * - `result.json`: a {@link TestEvidenceRecord}, written by {@link close}
 *
 * Both logs get a step banner where a step starts, so a reader finds a step in either log by the same text.  The logs
 * are streamed to disk.  After {@link open}, no method throws or rejects: a write error stops the affected file and is
 * reported as `evidenceError`, in the record if `result.json` can still be written and in the summary entry always.
 * Lines that arrive after {@link close} are dropped, so a runner that keeps the writer it started with cannot write
 * into the evidence of a later test.
 */
export class TestEvidenceWriter {
    /**
     * The writer of the test that runs now, if evidence is on.  A runner reads it once when its test starts and keeps
     * that writer, rather than reading it again per line.
     */
    static current: TestEvidenceWriter | undefined;

    readonly dir: string;
    #record: TestEvidenceRecord;
    #device: WriteStream;
    #chip: WriteStream;
    #skipped = new Set<string>();
    #closed = false;

    private constructor(dir: string, record: TestEvidenceRecord) {
        this.dir = dir;
        this.#record = record;
        this.#device = this.#open("device.log");
        this.#chip = this.#open("chip.log");
    }

    /**
     * Creates the folder of a test and opens its logs.  A test that already has a folder under `root/group`, from an
     * earlier run or iteration, gets the first free name with a `-<n>` suffix.  Throws when the folder cannot be
     * created.
     */
    static open(root: string, group: string, test: string, meta: TestEvidenceMeta) {
        const groupDir = join(root, folderNameOf(group));
        mkdirSync(groupDir, { recursive: true });
        const dir = createUniqueDir(groupDir, folderNameOf(test));
        return new TestEvidenceWriter(dir, {
            test,
            group,
            ...meta,
            verdict: "fail",
            startedAt: meta.startedAt ?? new Date().toISOString(),
            steps: [],
        });
    }

    /** Whether {@link close} was called. */
    get closed() {
        return this.#closed;
    }

    deviceLine(text: string) {
        this.#write(this.#device, text);
    }

    chipLine(text: string) {
        this.#write(this.#chip, text);
    }

    /**
     * A line of the CHIP test script.  Records the step it starts and the steps it reports as skipped, then writes it
     * to `chip.log`.
     */
    testScriptLine(text: string) {
        const line = deansify(text);
        const started = stepOf(line);
        if (started !== undefined) {
            this.beginStep(started.id, started.title);
        }
        // A YAML script's "**** Skipping:" line names a PICS expression, not a step
        const skipped = this.#record.kind === "python" ? skippedStepOf(line) : undefined;
        if (skipped !== undefined) {
            this.skippedStep(skipped);
        }
        const skippedCount = skippedStepCountOf(line);
        if (skippedCount !== undefined) {
            this.skippedStepCount(skippedCount);
        }
        this.chipLine(line);
    }

    /** The test app the device runs, for a runner that learns it after the test started. */
    setApp(app: string) {
        if (!this.#closed) {
            this.#record.app = app;
        }
    }

    /**
     * Records the start of a step and writes its banner.  A repeat of the step that started last is ignored, because
     * CHIP's python tests print each step line more than once.
     */
    beginStep(id: string, title: string) {
        const last = this.#record.steps.at(-1);
        if (this.#closed || (last?.id === id && last.title === title)) {
            return;
        }
        this.#record.steps.push({ id, title });
        const banner = `${STEP_BANNER_RULE}\n${stepBannerTitle(this.#record.test, id, title)}\n${STEP_BANNER_RULE}`;
        this.#write(this.#device, banner);
        this.#write(this.#chip, banner);
    }

    /** Records a step the test reported as skipped.  A step reported more than once counts once. */
    skippedStep(id: string) {
        if (!this.#closed) {
            this.#skipped.add(id);
        }
    }

    /** Records how many steps a test skipped, for a runner that reports only the count. */
    skippedStepCount(count: number) {
        if (!this.#closed) {
            this.#record.skippedStepCount = count;
        }
    }

    /** Ends the logs and writes `result.json`.  Later calls do nothing but return the same summary entry. */
    async close(outcome: TestEvidenceOutcome): Promise<TestEvidenceSummaryEntry> {
        if (!this.#closed) {
            this.#closed = true;
            Object.assign(this.#record, outcome);
            if (this.#skipped.size) {
                this.#record.skippedSteps = [...this.#skipped];
            }
            await Promise.all([endStream(this.#device), endStream(this.#chip)]);
            const target = join(this.dir, "result.json");
            try {
                await writeFile(`${target}.pending`, JSON.stringify(this.#record, null, 4));
                await rename(`${target}.pending`, target);
            } catch (error) {
                this.#record.evidenceError ??= `result.json could not be written: ${messageOf(error)}`;
            }
        }

        const { test, verdict, error, steps, skippedSteps, skippedStepCount, evidenceError } = this.#record;
        return {
            test,
            dir: this.dir,
            verdict,
            steps: steps.length,
            skipped: skippedSteps?.length ?? skippedStepCount ?? 0,
            ...(error === undefined ? {} : { error }),
            ...(evidenceError === undefined ? {} : { evidenceError }),
        };
    }

    #open(name: string) {
        const stream = createWriteStream(join(this.dir, name));
        stream.on("error", error => {
            this.#record.evidenceError ??= `${name} could not be written: ${error.message}`;
        });
        return stream;
    }

    #write(stream: WriteStream, text: string) {
        if (this.#closed || stream.errored) {
            return;
        }
        stream.write(`${deansify(text)}\n`);
    }
}

/**
 * Writes `<root>/<group>/summary.json`: per test its verdict and step counts, with the test folders relative to the
 * group folder.
 */
export async function writeEvidenceSummary(root: string, group: string, entries: TestEvidenceSummaryEntry[]) {
    const groupDir = join(root, folderNameOf(group));
    await mkdir(groupDir, { recursive: true });

    const verdicts: Partial<Record<TestEvidenceOutcome["verdict"], number>> = {};
    for (const { verdict } of entries) {
        verdicts[verdict] = (verdicts[verdict] ?? 0) + 1;
    }

    const summary = {
        group,
        total: entries.length,
        verdicts,
        tests: entries.map(entry => ({ ...entry, dir: relative(groupDir, entry.dir) })),
    };
    await writeFile(join(groupDir, "summary.json"), JSON.stringify(summary, null, 4));
}

function messageOf(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

function folderNameOf(name: string) {
    return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function createUniqueDir(parent: string, name: string) {
    for (let n = 1; ; n++) {
        const dir = join(parent, n === 1 ? name : `${name}-${n}`);
        try {
            mkdirSync(dir);
            return dir;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
                throw error;
            }
        }
    }
}

function endStream(stream: WriteStream) {
    return new Promise<void>(resolve => {
        if (stream.errored || stream.closed) {
            resolve();
            return;
        }
        stream.end(() => resolve());
        stream.once("error", () => resolve());
    });
}
