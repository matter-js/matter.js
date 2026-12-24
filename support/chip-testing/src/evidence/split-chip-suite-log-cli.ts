/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Splits a saved output of CHIP's `run_test_suite.py` into per-test evidence:
 *
 *     node split-chip-suite-log-cli.js <log file> --root <dir> --group <name> [--chip-ref <sha>]
 *
 * The matter.js commit comes from `GITHUB_SHA`.
 */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { splitChipSuiteLog } from "./split-chip-suite-log.js";

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        root: { type: "string" },
        group: { type: "string" },
        "chip-ref": { type: "string" },
    },
});

const [logFile] = positionals;
if (logFile === undefined || values.root === undefined || values.group === undefined) {
    console.error("Usage: split-chip-suite-log-cli <log file> --root <dir> --group <name> [--chip-ref <sha>]");
    process.exit(2);
}

const entries = await splitChipSuiteLog(createInterface({ input: createReadStream(logFile), crlfDelay: Infinity }), {
    root: values.root,
    group: values.group,
    chipRef: values["chip-ref"],
    matterJsCommit: process.env.GITHUB_SHA,
});

console.log(`Wrote evidence of ${entries.length} test(s) to ${values.root}/${values.group}`);
