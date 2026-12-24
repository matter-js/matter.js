/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

// Must load first to shim crypto on node 18
import "./util/node-shims.js";

import "./global-definitions.js";

import { ansi, Graph, JsonNotFoundError, Package, Progress, Project, ProjectBuilder } from "@nacho-iot/js-tools";
import { clear } from "node:console";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { chip } from "./chip/chip.js";
import { defaultDescriptor, printReport } from "./print-report.js";
import { TestRunner } from "./runner.js";
import type { TestDescriptor } from "./test-descriptor.js";
import { wtf } from "./util/wtf.js";

function resolveShutdownTimeoutMs(): number {
    const raw = process.env.MATTER_TEST_SHUTDOWN_TIMEOUT_MS;
    if (raw === undefined) {
        return 5_000;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(
            `Warning: MATTER_TEST_SHUTDOWN_TIMEOUT_MS="${raw}" is not a positive number; falling back to 5000ms.`,
        );
        return 5_000;
    }
    return parsed;
}

// A graceful session close can legitimately wait out a full MRP resubmission budget (several seconds) for an
// unacked flush send. Override via MATTER_TEST_SHUTDOWN_TIMEOUT_MS for suites that exercise that path routinely.
const SHUTDOWN_TIMEOUT_MS = resolveShutdownTimeoutMs();

enum TestType {
    esm = "esm",
    cjs = "cjs",
    web = "web",
}

Error.stackTraceLimit = 50;

interface Config {
    allLogs?: boolean;
    pull?: boolean;
    env?: Record<string, unknown>;
}

export async function main(argv = process.argv) {
    // Must run before any timers/handles are created or wtfnode cannot attribute them
    await wtf.initialize();

    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);

    const testTypes = new Set<TestType>();

    let ls = false;
    let manual = false;

    const args = await yargs(hideBin(argv))
        .usage("Runs tests in packages adhering to matter.js standards.")
        .option("prefix", {
            alias: "p",
            default: ".",
            type: "string",
            describe: "specify directory of package to test",
        })
        .option("web", {
            alias: "w",
            default: false,
            type: "boolean",
            describe: "enable web tests in default test mode",
        })
        .option("spec", {
            type: "array",
            string: true,
            describe: "One or more paths of tests to run",
            default: "./test/**/*{.test,Test}.ts",
        })
        .option("all-logs", { type: "boolean", describe: "Emit log messages in real time" })
        .option("debug", { type: "boolean", describe: "Enable Mocha debugging" })
        .option("environment", { alias: "e", type: "string", describe: "Select named test environment" })
        .option("fgrep", { alias: "f", type: "string", describe: "Only run tests matching this string" })
        .option("force-exit", { type: "boolean", describe: "Force Node to exit after tests complete" })
        .option("grep", { alias: "g", type: "string", describe: "Only run tests matching this regexp" })
        .option("invert", { alias: "i", type: "boolean", describe: "Inverts --grep and --fgrep matches" })
        .option("profile", { type: "boolean", describe: "Write profiling data to build/profiles (node only)" })
        .option("wtf", { type: "boolean", describe: "Enlist wtfnode to detect test leaks" })
        .option("trace-unhandled", { type: "boolean", describe: "Detail unhandled rejections with trace-unhandled" })
        .option("machine", { type: "boolean", describe: "Tailor output for LLM ingestion" })
        .option("clear", { type: "boolean", describe: "Clear terminal before testing" })
        .option("repeat", { type: "number", describe: "Run tests multiple times (avoids VM warmup on reruns)" })
        .option("report", { type: "boolean", describe: "Display test summary after testing" })
        .option("pull", { type: "boolean", describe: "Update containers before testing", default: true })
        .command("*", "run all supported test types")
        .command("esm", "run tests on node (ES6 modules)", () => testTypes.add(TestType.esm))
        .command("cjs", "run tests on node (CommonJS modules)", () => testTypes.add(TestType.cjs))
        .command("web", "run tests in web browser", () => testTypes.add(TestType.web))
        .command("inspect", "display details about tests", () => (ls = true))
        .command("manual", "start web test server and print URL for manual testing", () => {
            testTypes.add(TestType.web);
            manual = true;
        })
        .strict().argv;

    // If spec specified and prefix is default, use the spec file to locate the package
    let packageLocation = args.prefix;
    if (packageLocation === "." && args.spec) {
        const firstSpec = Array.isArray(args.spec) ? args.spec[0] : args.spec;
        packageLocation = firstSpec;
    }

    const builder = new ProjectBuilder();
    const pkg = new Package({ path: packageLocation });

    // Load configuration
    try {
        const found = pkg.findJson(".matter-test.json");
        const config = found.json as Config;

        if ("allLogs" in config && !process.argv.includes("--no-all-logs")) {
            args.allLogs = !!config.allLogs;
        }

        if ("pull" in config && !process.argv.includes("--no-pull")) {
            args.pull = !!config.pull;
        }

        if ("env" in config) {
            for (const key in config.env) {
                process.env[key] = `${config.env[key]}`;
            }
        }
    } catch (e) {
        if (!(e instanceof JsonNotFoundError)) {
            throw e;
        }
    }

    chip.pullBeforeTesting = args.pull;

    // If the location is a workspace, test all packages with test
    if (pkg.isWorkspace) {
        const graph = await Graph.load(pkg);
        await graph.build(builder);

        if (args.clear) {
            clear();
        }

        const testable = new Array<Package>();
        const optedOut = new Array<string>();
        for (const node of graph.nodes) {
            if (!node.pkg.hasTests) {
                continue;
            }
            if (node.pkg.json.nacho?.test === false) {
                optedOut.push(node.pkg.json.name ?? node.pkg.path);
                continue;
            }
            testable.push(node.pkg);
        }

        // Before the loop, not after: a package whose suite fails aborts this command
        // (TestRunner.#run calls fatal()), so anything printed afterwards is exactly what a reader
        // never sees. A run that silently omits packages otherwise reads as coverage it does not have.
        // Plain text: --machine output carries no ANSI (see machine-reporter.ts).
        if (optedOut.length && args._[0] !== "inspect" && args._[0] !== "manual") {
            console.log(
                `Not tested (opted out with nacho.test: false): ${optedOut.join(", ")}. ` +
                    "Run each package's own test script for these.",
            );
        }

        for (const pkg of testable) {
            await test(pkg, true);
        }
    } else {
        const graph = await Graph.forProject(pkg.path);
        if (graph) {
            await graph.build(builder);
        } else {
            await builder.build(new Project(pkg));
        }

        if (args.clear) {
            clear();
        }

        await test(pkg, false);
    }

    await chip.close();

    if (args.forceExit) {
        process.exit(0);
    }

    async function test(pkg: Package, detectWeb: boolean) {
        process.chdir(pkg.path);

        if (ls) {
            const progress = pkg.start("Inspecting");
            const runner = new TestRunner(pkg, progress, args);
            const report = await defaultDescriptor(runner);
            progress.close();
            printReport(report, true);
            console.log();
            return;
        }

        const enabled = new Set<TestType>();
        if (pkg.supportsEsm) {
            enabled.add(TestType.esm);
        }
        if (pkg.supportsCjs) {
            enabled.add(TestType.cjs);
        }
        if ((args.web || testTypes.has(TestType.web)) && (!detectWeb || supportsWebTests(pkg))) {
            enabled.add(TestType.web);
        }

        // Without explicit test types run all enabled ones
        const thisTestTypes = testTypes.size ? new Set([...testTypes].filter(type => enabled.has(type))) : enabled;

        // In a workspace, packages without the requested type are expected; a single package must say so
        if (!detectWeb) {
            const skipped = [...testTypes].filter(type => !enabled.has(type));
            if (skipped.length) {
                console.log(`${pkg.json.name ?? pkg.path} does not support ${skipped.join(", ")} tests, skipped`);
            }
        }
        if (!thisTestTypes.size) {
            return;
        }

        const repeat = args.repeat;

        if (repeat !== undefined && repeat > 1) {
            if (thisTestTypes.has(TestType.web) && thisTestTypes.size === 1) {
                throw new Error("--repeat is not supported with web tests");
            }
            thisTestTypes.delete(TestType.web);
        }

        const progress = args.machine ? new Progress() : pkg.start("Testing");
        const runner = new TestRunner(pkg, progress, args);
        let report: TestDescriptor | undefined;

        if (thisTestTypes.has(TestType.esm)) {
            report = await runner.runNode("esm", repeat);
        }

        if (thisTestTypes.has(TestType.cjs)) {
            await runner.runNode("cjs", repeat);
        }

        if (thisTestTypes.has(TestType.web)) {
            await runner.runWeb(manual);
        }

        if (!args.machine) {
            progress.close();
        }

        if (args.report && report) {
            printReport(report);
            console.log();
        }
    }

    // Do not hang indefinitely if tests do not clean up after themselves properly.  Instead print error and exit with
    // non-zero status code
    const timeout = setTimeout(() => {
        console.error(`Error: Tests passed but process did not exit cleanly after ${SHUTDOWN_TIMEOUT_MS / 1000}s.`);
        const diagnostics = MatterHooks?.generateDiagnostics?.();
        if (diagnostics) {
            console.log("\nPROCESS STATE:\n", diagnostics, "\n");
        }
        console.error("Active resources:", process.getActiveResourcesInfo().join(", "));

        // Fallback guarantees exit even if the wtfnode dump stalls
        setTimeout(() => process.exit(101), 5_000).unref();
        import("wtfnode").then(
            ({ dump }) => {
                try {
                    dump({ fullStacks: true });
                } catch (error) {
                    console.error("Error: wtfnode dump failed:", error);
                }
                process.exit(101);
            },
            error => {
                console.error("Error: wtfnode dump failed:", error);
                process.exit(101);
            },
        );
    }, SHUTDOWN_TIMEOUT_MS);
    timeout.unref();
}

function supportsWebTests(pkg: Package) {
    const testScript = pkg.json?.scripts?.test;
    if (typeof testScript !== "string") {
        return false;
    }
    return testScript.split(" ").includes("-w");
}

function interrupt() {
    process.stderr.write(`💥 ${ansi.red("Aborted")}\n`);
    process.exit(1);
}

if (typeof MatterHooks !== "undefined") {
    MatterHooks.interrupt = interrupt;
}
