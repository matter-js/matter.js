/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Subject } from "../device/subject.js";
import type { Test } from "../device/test.js";
import type { Container } from "../docker/container.js";
import { afterOne, afterRun, beforeOne } from "../mocha.js";
import { getCurrentNodejsMocha } from "../nodejs.js";
import { TestDescriptor } from "../test-descriptor.js";
import { ChipTestSkippedError } from "./chip-test-common.js";
import type { PicsFile } from "./pics/file.js";
import { splitShellArgs } from "./shell-args.js";
import { State } from "./state.js";
import {
    testEvidenceRoot,
    type TestEvidenceSummaryEntry,
    TestEvidenceWriter,
    writeEvidenceSummary,
} from "./test-evidence.js";

/**
 * CHIP test harness.
 *
 * "CHIP tests" are official tests implemented in the connectedhomeip repository.
 *
 * This harness uses Mocha to run a {@link Test} against a {@link Subject}.
 *
 * We provide utility functions for tests against in-process matter.js subjects.  But the subject interface is generic
 * and requires only setup and teardown logic, so could easily support out-of-process subjects.
 *
 * We execute test logic within a Docker container available at {@link https://github.com/matter-js/matter.js-chip}.
 */
export interface Chip {
    (subject: Subject): chip.Builder;
    (...include: string[]): chip.Builder;

    /**
     * Mocha instance.  Must be set prior to use of other methods.
     */
    mocha: undefined | Mocha;

    /**
     * Initialize.  This must run before defining tests to enable test definition via globs.
     */
    initialize(): Promise<void>;

    /**
     * Shut down.  Deactivates any active testee and removes the test container.
     */
    close(): Promise<void>;

    /**
     * Open a command pipe.
     */
    openPipe(name: string): Promise<void>;

    /**
     * Add teardown logic.
     */
    onClose(fn: () => Promise<void>): void;

    /**
     * Obtain a {@link Test} for the given name or {@link TestDescriptor}.
     */
    testFor(identifier: string | TestDescriptor): Test;

    /**
     * Default test subject.  If this is set, test implementations may omit the subject.
     */
    defaultSubject: Subject.Factory;

    /**
     * Register a {@link Subject.Factory} for a chip-test-header app name (e.g. `"all-clusters"`,
     * `"all-devices"`). When a test descriptor has an `app` field set by the descriptor generator,
     * the framework dispatches to the registered factory automatically. Manual `.subject(...)`
     * overrides on a builder still take precedence over the registry.
     */
    subjectFor(app: string, factory: Subject.Factory): void;

    /**
     * Clear the MDNS cache.
     */
    clearMdns(): Promise<void>;

    /**
     * The CHIP container.  Must be initialized before access.
     */
    container: Container;

    /**
     * The active test.  Throws if no test is running.
     */
    activeTest: Test;

    /**
     * All known CHIP tests.
     */
    tests: TestDescriptor.Filesystem;

    /**
     * Determine whether CHIP testing is initialized.
     */
    isInitialized: boolean;

    /**
     * The active PICS configuration.
     */
    defaultPics: PicsFile;

    /**
     * The filename for default PICS in the container.
     */
    defaultPicsFile: string;

    /**
     * The timeout for tests without an explicit timeout (defaults to 30s).
     */
    defaultTimeoutMs: number;

    /**
     * Set to false to disable container pull before test execution.
     */
    pullBeforeTesting: boolean;
}

function createBuilder(initial: {
    include?: string | string[];
    exclude?: string | string[];
    defaultSubject?: Subject.Factory;
    beforeStart?: chip.BeforeHook;
    beforeTest?: chip.BeforeHook;
    only?: boolean;
}): chip.Builder {
    const implementations = new Map<TestDescriptor, Mocha.Test>();
    let subject: undefined | Subject.Factory;
    let startCommissioned: undefined | boolean;
    let only = false;
    const beforeStartHooks = Array<chip.BeforeHook>();
    const beforeTestHooks = Array<chip.BeforeHook>();
    const args = Array<string>();

    const builder: chip.Builder = {
        include(...glob: string[]) {
            const includePaths = new Set<string>();
            for (const pattern of glob) {
                const paths = TestDescriptor.glob(pattern, chip.tests);

                if (!paths.length) {
                    throw new Error(`No tests included for glob ${pattern}`);
                }

                for (const path of paths) {
                    includePaths.add(path);
                }
            }

            const tests = TestDescriptor.filter(chip.tests.descriptor, {
                includePaths: [...includePaths],
                kinds: ["py", "yaml", "cert"],
                pics: subject?.pics ?? chip.defaultPics,
            });

            if (!tests?.members) {
                return this;
            }

            for (const member of tests.members) {
                defineTests(member);
            }

            return this;
        },

        exclude(...glob: string[]) {
            const tests = TestDescriptor.filter(chip.tests.descriptor, {
                includePaths: TestDescriptor.glob(glob, chip.tests),
            });

            if (!tests) {
                return this;
            }

            TestDescriptor.visit(tests, descriptor => {
                const impl = implementations.get(descriptor);
                if (!impl) {
                    return;
                }

                implementations.delete(descriptor);
                if (!impl?.parent) {
                    return;
                }

                const pos = impl.parent.tests.indexOf(impl);
                if (pos !== -1) {
                    impl.parent.tests.splice(pos, 1);
                }
            });

            return this;
        },

        subject(newSubject: Subject.Factory) {
            subject = newSubject;
            return this;
        },

        beforeStart(hook: chip.BeforeHook) {
            beforeStartHooks.push(hook);
            return this;
        },

        beforeTest(hook: chip.BeforeHook) {
            beforeTestHooks.push(hook);
            return this;
        },

        args(...newArgs: (string | number)[]) {
            args.push(...newArgs.map(arg => `${arg}`));
            return this;
        },

        uncommissioned() {
            startCommissioned = false;
            return this;
        },

        commissioned() {
            startCommissioned = true;
            return this;
        },

        only() {
            only = true;
            return this;
        },
    };

    for (const key in initial) {
        const fn = (builder as unknown as Record<string, (...args: any[]) => chip.Builder>)[key];
        if (typeof fn === "function") {
            const arg = initial[key as keyof typeof initial];
            if (Array.isArray(arg)) {
                fn(...arg);
            } else {
                fn(arg);
            }
        }
    }

    return builder;

    function defineTests(descriptor: TestDescriptor) {
        switch (descriptor.kind) {
            case "suite":
                defineSuite(descriptor);
                break;

            default:
                defineTest(descriptor);
                break;
        }
    }

    function defineSuite(descriptor: TestDescriptor) {
        const mocha = getCurrentNodejsMocha();

        const { name, members } = descriptor;
        if (!members?.length) {
            return;
        }

        if (descriptor.name === mocha.suite.title) {
            for (const member of members) {
                defineTests(member);
            }
            return;
        }

        for (const suite of mocha.suite.suites) {
            if (suite.title === name) {
                const revertSuite = mocha.suite;
                try {
                    mocha.suite = suite;
                    for (const member of members) {
                        defineTests(member);
                    }
                } finally {
                    mocha.suite = revertSuite;
                }
                return;
            }
        }

        describe(name, () => {
            for (const member of members) {
                defineTests(member);
            }
        });
    }

    function defineTest(descriptor: TestDescriptor) {
        State.install();
        const test = chip.testFor(descriptor);

        const myIt = only ? it.only : it;

        // The builder's args follow the run's so they win, and both are read at invocation because builder methods may
        // append after the test is defined
        let runArgs = new Array<string>();
        let evidence: TestEvidenceWriter | undefined;
        let setupFailure: string | undefined;

        const mochaTest = myIt(descriptor.name, async function () {
            this.timeout(descriptor.timeoutMs ?? chip.defaultTimeoutMs);
            try {
                await State.run(test, [...runArgs, ...args], (subject, test) =>
                    runBeforeHooks(beforeTestHooks, subject, test),
                );
            } catch (e) {
                if (e instanceof ChipTestSkippedError) {
                    this.skip();
                }
                throw e;
            }
        });

        // We do this separately from the test itself because we don't want activation to appear as part of the test if
        // it fails
        beforeOne(mochaTest, async function (this: Mocha.Context) {
            // Resolution order: explicit .subject() override on the builder, then descriptor.app
            // (chip-test-header app for multi-run suite members), then descriptor.preferredApp (the
            // app chip names for a single-run test), then chip.defaultSubject. A multi-run member
            // that names an unregistered app is skipped (other runs of the same test continue) —
            // chip CI lists more apps than we mimic, and ignoring those runs is the whitelist
            // behavior we want. A single-run test has no alternate run to fall back on, so an
            // unregistered app leaves it on the default subject instead of dropping it.
            let factory = subject;
            let appArgs: string[] | undefined;
            runArgs = [];
            if (factory !== undefined) {
                // An explicit .subject() targets a specific app, so still forward the descriptor's per-run args.
                appArgs = parseAppArgs(descriptor);
                runArgs = parseTestArgs(descriptor);
            } else if (descriptor.app !== undefined) {
                factory = State.subjectForApp(descriptor.app);
                if (factory === undefined) {
                    this.skip();
                }
                // The run's args describe the app it names, so they apply only where we honor that app
                appArgs = parseAppArgs(descriptor);
                runArgs = parseTestArgs(descriptor);
            } else if (descriptor.preferredApp !== undefined) {
                factory = State.subjectForApp(descriptor.preferredApp);
                if (factory !== undefined) {
                    appArgs = parseAppArgs(descriptor);
                    runArgs = parseTestArgs(descriptor);
                }
            }
            if (factory === undefined) {
                factory = State.subject;
            }

            evidence = await openTestEvidence(mochaTest.fullTitle(), descriptor);
            setupFailure = undefined;

            try {
                await State.activateSubject(
                    factory,
                    startCommissioned ?? !descriptor.startUncommissioned,
                    test,
                    (subject, test) => runBeforeHooks(beforeStartHooks, subject, test),
                    appArgs,
                );
            } catch (e) {
                // Mocha attaches a hook's error to the hook, not to the test the evidence describes
                setupFailure = `the device could not be started: ${e instanceof Error ? e.message : String(e)}`;
                throw e;
            }
        });

        mochaTest.descriptor = test.descriptor;
        implementations.set(descriptor, mochaTest);

        afterOne(mochaTest, async function (this: Mocha.Context) {
            const writer = evidence;
            evidence = undefined;
            try {
                await State.deactivateSubject();
            } finally {
                await closeTestEvidence(writer, this.currentTest, setupFailure);
            }
        });
    }
}

const evidenceEntries = new Array<TestEvidenceSummaryEntry>();
let evidenceSummaryInstalled = false;

/**
 * The group the evidence of this run goes to, from `MATTER_TEST_EVIDENCE_GROUP`.  CI sets one per job, so the jobs of
 * one workflow run do not write into each other's folders.
 */
function evidenceGroup() {
    return process.env.MATTER_TEST_EVIDENCE_GROUP || "chip";
}

/**
 * Starts the evidence of a python or YAML test when {@link testEvidenceRoot} is set.  Certification tests write
 * evidence of their own.
 */
async function openTestEvidence(test: string, descriptor: TestDescriptor) {
    await closeTestEvidence(TestEvidenceWriter.current, undefined);

    const root = testEvidenceRoot();
    if (root === undefined || (descriptor.kind !== "py" && descriptor.kind !== "yaml")) {
        return;
    }

    if (!evidenceSummaryInstalled) {
        evidenceSummaryInstalled = true;
        afterRun(async () => {
            await closeTestEvidence(TestEvidenceWriter.current, undefined);
            try {
                await writeEvidenceSummary(root, evidenceGroup(), evidenceEntries);
            } catch (e) {
                console.warn("Could not write the test evidence summary:", e);
            }
        });
    }

    try {
        TestEvidenceWriter.current = TestEvidenceWriter.open(root, evidenceGroup(), test, {
            kind: descriptor.kind === "py" ? "python" : "yaml",
            runner: "matter-test",
            app: descriptor.app ?? descriptor.preferredApp,
            matterJsCommit: process.env.GITHUB_SHA,
            chipRef: State.chipRef,
        });
    } catch (e) {
        TestEvidenceWriter.current = undefined;
        console.warn(`Could not open the test evidence of ${test}:`, e);
    }
    return TestEvidenceWriter.current;
}

/**
 * Closes the evidence a test opened.  A writer whose test never reached its after hook is closed by the next test
 * that opens evidence, or at the end of the run before the summary is written.
 */
async function closeTestEvidence(
    writer: TestEvidenceWriter | undefined,
    test: Mocha.Test | undefined,
    setupFailure?: string,
) {
    if (writer === undefined || writer.closed) {
        return;
    }
    if (TestEvidenceWriter.current === writer) {
        TestEvidenceWriter.current = undefined;
    }

    const verdict = test?.state === "passed" ? "pass" : test?.state === "pending" ? "skip" : "fail";
    const error =
        verdict === "fail"
            ? (test?.err?.message ?? setupFailure ?? "the test ended without a verdict")
            : test?.err?.message;
    evidenceEntries.push(await writer.close({ verdict, error, durationMs: test?.duration }));
}

function parseAppArgs(descriptor: TestDescriptor): string[] | undefined {
    return parseArgs(descriptor.config?.["app-args"]);
}

/**
 * Arguments chip passes to the test runner for the descriptor's run, such as the endpoint a device exposes the cluster
 * under test on.
 */
function parseTestArgs(descriptor: TestDescriptor): string[] {
    return parseArgs(descriptor.config?.["test-args"]) ?? [];
}

function parseArgs(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;

    // The descriptor generator splits arguments at whitespace only, so an array still carries the shell quoting
    const joined = Array.isArray(raw) ? raw.map(String).join(" ") : typeof raw === "string" ? raw : undefined;
    if (joined === undefined) return undefined;

    const args = splitShellArgs(joined);
    return args.length ? args : undefined;
}

function chipFn(subjectOrFirstInclusion: Subject.Factory | string | undefined, ...include: string[]): chip.Builder {
    if (typeof subjectOrFirstInclusion === "function") {
        return chip()
            .subject(subjectOrFirstInclusion)
            .include(...include);
    }

    if (typeof subjectOrFirstInclusion === "string") {
        include = [subjectOrFirstInclusion, ...include];
    }

    return createBuilder({ include: [...include] });
}

Object.defineProperties(chipFn, {
    defaultSubject: {
        set(subject: Subject.Factory) {
            State.subject = subject;
        },
    },

    subjectFor: {
        value: (app: string, factory: Subject.Factory) => {
            State.registerSubjectForApp(app, factory);
        },
    },

    activeTest: {
        get: () => State.test,
    },

    container: {
        get: () => State.container,
    },

    tests: {
        get: () => State.tests,
    },

    isInitialized: {
        get: () => State.isInitialized,
    },

    defaultPics: {
        get: () => State.defaultPics,
    },

    defaultPicsFilename: {
        get: () => State.defaultPicsFilename,
    },

    pullBeforeTesting: {
        get() {
            return State.pullBeforeTesting;
        },

        set(value: boolean) {
            State.pullBeforeTesting = value;
        },
    },

    initialize: { value: State.initialize.bind(State) },
    close: { value: State.close.bind(State) },
    openPipe: { value: State.openPipe.bind(State) },
    onClose: { value: State.onClose.bind(State) },
    testFor: { value: State.testFor.bind(State) },
    clearMdns: { value: State.clearMdns.bind(State) },
});

export const chip = chipFn as Chip;

chip.defaultTimeoutMs = 30 * 60 * 1000;

function runBeforeHooks(hooks: chip.BeforeHook[], ...args: Parameters<chip.BeforeHook>) {
    const promises = new Array<Promise<void>>();
    for (const hook of hooks) {
        const promise = hook(...args);
        if (promise) {
            promises.push(promise);
        }
    }
    if (promises) {
        return Promise.all(promises).then(() => {});
    }
}

export namespace chip {
    /**
     * The test implementation.
     */
    export type TestSelection = Test | string;

    export interface BeforeHook {
        (subject: Subject, test: Test): void | Promise<void>;
    }

    export interface BeforeHookOptions {
        timeout?: number;
    }

    export interface Builder {
        /**
         * Add tests to include.
         *
         * @param glob one or more sh-style globs for selecting tests based on ID
         */
        include(...glob: string[]): Builder;

        /**
         * Exclude tests.  Only affects tests already included.
         */
        exclude(...glob: string[]): Builder;

        /**
         * Set the test subject.  Optional if you set {@link chip.subject}.
         */
        subject(subject: Subject.Factory): Builder;

        /**
         * Execute a function after initializing but before starting the subject.
         */
        beforeStart(hook: BeforeHook): Builder;

        /**
         * Execute a function after starting the subject but before running the test.
         */
        beforeTest(hook: BeforeHook): Builder;

        /**
         * Add arguments to the test runner.
         */
        args(...args: (string | number)[]): Builder;

        /**
         * Start subject as new-from-factory rather than commissioned.
         */
        uncommissioned(): Builder;

        /**
         * Start subject commissioned even if the test descriptor asks for new-from-factory.
         */
        commissioned(): Builder;

        /**
         * Run following tests defined by this builder only.
         */
        only(): Builder;
    }
}
