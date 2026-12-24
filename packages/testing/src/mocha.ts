/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

// Can't import Mocha in the browser so just import type here
import type MochaType from "mocha";
import type { Test } from "mocha";
import { FailureDetail } from "./failure-detail.js";
import { Boot } from "./mocks/boot.js";
import { LoggerHooks } from "./mocks/logging.js";
import { TestTimeoutError } from "./mocks/time.js";
import { TestOptions } from "./options.js";
import type { Reporter } from "./reporter.js";
import type { TestDescriptor } from "./test-descriptor.js";
import { TextDiff } from "./text-diff.js";
import { wtf } from "./util/wtf.js";
import { WebReporter } from "./web-reporter.js";

// We allow fixed 60s. timeout for our extended "before/after each test" hooks.  To make this configurable we'd need
// to perform timeout handling ourselves so avoiding for now
const TEST_HOOK_TIMEOUT = 60000;

// Mocha's 2 s default fails tests that commission nodes: they run real crypto, which loaded CI runners and the browser
// leg stretch past it
const DEFAULT_TEST_TIMEOUT = 10_000;

const beforeOneHook = Symbol("before-hook");
const afterOneHook = Symbol("after-hook");

interface HookableTest extends Test {
    [beforeOneHook]?: Mocha.Func | Mocha.AsyncFunc;
    [afterOneHook]?: Mocha.Func | Mocha.AsyncFunc;
}

/**
 * Extension to Mocha - allows installing a before handler for a specific test.
 */
export function beforeOne(test: HookableTest, fn: Mocha.Func | Mocha.AsyncFunc) {
    if (test[beforeOneHook]) {
        throw new Error("Only one beforeTest currently allowed");
    }
    test[beforeOneHook] = fn;
}

/**
 * Extension to Mocha - allows installing an after handler for a specific test.
 */
export function afterOne(test: HookableTest, fn: Mocha.Func | Mocha.AsyncFunc) {
    if (test[afterOneHook]) {
        throw new Error("Only one afterTest currently allowed");
    }
    test[afterOneHook] = fn;
}

export function generalSetup(mocha: Mocha) {
    mocha.timeout(DEFAULT_TEST_TIMEOUT);

    const Base = (mocha.constructor as typeof Mocha).reporters.Base;

    // White text, 16-bit and 256-bit green background
    Base.colors["diff added inline"] = "97;42;48;5;22" as any;

    // White text, 16-bit and 256-bit red background
    Base.colors["diff removed inline"] = "97;41;48;5;52" as any;

    function filterLogs(hook: "beforeAll" | "afterAll" | "beforeEach" | "afterEach") {
        const actual = mocha.suite[hook] as (this: any, fn: Mocha.Func) => any;
        mocha.suite[hook] = function (this: any, fn: Mocha.Func) {
            return actual.call(this, async function (this: any, ...args: any) {
                return await onlyLogFailure(() => fn.apply(this, args));
            });
        } as any;
    }

    filterLogs("beforeAll");
    filterLogs("afterAll");
    filterLogs("beforeEach");
    filterLogs("afterEach");

    mocha.suite.beforeEach(function (done) {
        this.timeout(TEST_HOOK_TIMEOUT);
        return ((this.currentTest as HookableTest)[beforeOneHook] as any)?.call(this, done);
    });

    mocha.suite.afterEach(function (done) {
        this.timeout(TEST_HOOK_TIMEOUT);
        for (const hook of LoggerHooks.afterEach) {
            hook(mocha);
        }
        return ((this.currentTest as HookableTest)[afterOneHook] as any)?.call(this, done);
    });

    TextDiff.generator = Base.generateDiff.bind(Base);
}

// `global-definitions.ts` and `nodejs.ts` each call extendApi() unconditionally at module load, and
// nothing previously made both land in the same process — a test file that transitively reaches
// `state.ts` (e.g. via `python-test.ts`) does, and the second call's Object.defineProperty on the
// same Mocha.Suite.prototype then throws "Cannot redefine property". Guard by Mocha class identity
// (not a bare flag) so a genuinely different Mocha instance in a separate module registry still gets
// instrumented once.
const extendedMochas = new WeakSet<typeof MochaType>();

export function extendApi(Mocha: typeof MochaType) {
    if (extendedMochas.has(Mocha)) {
        return;
    }
    extendedMochas.add(Mocha);

    (Mocha.Runnable.prototype as any)._timeoutError = function (timeoutMs: number) {
        // We use our error class so we get diagnostics and message isn't so verbose
        const error = new TestTimeoutError(`Timeout of ${timeoutMs}ms exceeded`);

        // But we configure properties like Mocha does
        error.code = "ERR_MOCHA_TIMEOUT";
        error.timeout = timeoutMs;
        if (this.file) {
            error.file = this.file;
        }

        return error;
    };

    (Mocha.reporters.Base as any).maxDiffSize = 0xffff;

    const descriptors = new WeakMap<Mocha.Suite | Mocha.Test, TestDescriptor>();

    Object.defineProperty(Mocha.Suite.prototype, "descriptor", {
        get(): TestDescriptor {
            const suite = this as Mocha.Suite;
            let descriptor = descriptors.get(suite);
            if (descriptor) {
                return descriptor;
            }

            descriptor = {
                get name() {
                    return suite.title;
                },

                get kind() {
                    return "suite" as const;
                },

                get path() {
                    return suite.file;
                },

                get members() {
                    const members = Array<TestDescriptor>();

                    for (const sub of suite.suites) {
                        members.push(sub.descriptor);
                    }

                    for (const test of suite.tests) {
                        if (test.descriptor === undefined) {
                            test.descriptor = { name: test.title, kind: "js" };
                        }
                        members.push(test.descriptor);
                    }

                    return members;
                },
            };

            descriptors.set(suite, descriptor);

            return descriptor;
        },
    });

    Object.defineProperty(Mocha.Test.prototype, "descriptor", {
        set(descriptor: TestDescriptor) {
            descriptors.set(this, descriptor);
        },

        get() {
            let descriptor = descriptors.get(this);
            if (descriptor) {
                return descriptor;
            }

            descriptor = {
                name: (this as Mocha.Test).title,
                kind: "js",
            };

            descriptors.set(this, descriptor);

            return descriptor;
        },
    });
}

function instrumentSuites(mocha: Mocha) {
    for (const suite of mocha.suite.suites) {
        suite.beforeAll(beforeEachFile);
        suite.beforeEach(beforeEach);

        // Move our beforeAll hook so it runs before the suite's beforeAll hooks
        const hooks = (suite as any)._beforeAll as unknown[];
        const myHook = hooks.pop();
        hooks.unshift(myHook);
    }
}

export async function runMocha(mocha: Mocha, options?: { skipBeforeHooks?: boolean; skipAfterHooks?: boolean }) {
    instrumentSuites(mocha);

    if (!options?.skipBeforeHooks) {
        await onlyLogFailure(async () => {
            for (const hook of beforeRunHooks) {
                await hook();
            }
        });
    }

    await new Promise<Mocha.Runner>(resolve => {
        const runner = mocha.run(() => resolve(runner));
    });

    if (!options?.skipAfterHooks) {
        // Each hook cleans up something of its own, so one that fails must not skip the others
        let failure: unknown;
        for (const hook of afterRunHooks) {
            try {
                await onlyLogFailure(hook);
            } catch (e) {
                failure ??= e;
            }
        }
        if (failure !== undefined) {
            throw failure;
        }
    }

    wtf.dump();
}

// Reset mocks before each file.  Suites could conceivably have callbacks that occur across tests.  If individual tests
// need a reset the suite needs to handle itself.
function beforeEachFile() {
    Boot.reboot();
}

// Reset state before each test.
function beforeEach() {
    Boot.reset();
}

export function adaptReporter(
    Mocha: typeof MochaType,
    title: string,
    reporter: Reporter,
    updateStats: boolean = false,
) {
    const RUNNER = Mocha.Runner.constants;

    let logs = Array<string>();

    class MochaReporter extends Mocha.reporters.Base {
        constructor(runner: Mocha.Runner) {
            super(runner);

            runner.once(RUNNER.EVENT_RUN_BEGIN, () => {
                if (!MatterHooks) {
                    throw new Error("Matter hooks not loaded");
                }
                MatterHooks.loggerSink = text => {
                    logs.push(text);
                };
                reporter.beginRun(title, this.translatedStats);
            });

            runner.on(RUNNER.EVENT_SUITE_BEGIN, suite => {
                reporter.beginSuite(suite.titlePath(), this.translatedStats, suite.file);
            });

            runner.on(RUNNER.EVENT_TEST_BEGIN, test => {
                if (updateStats && test.descriptor) {
                    test.descriptor.runAt = new Date();
                }
                logs = (test as any).logs = [];
                reporter.beginTest(test.title, this.translatedStats);
            });

            runner.on(RUNNER.EVENT_TEST_PASS, test => {
                if (updateStats && test.descriptor) {
                    test.descriptor.durationMs = test.duration;
                    test.descriptor.passed = true;
                }
                reporter.passTest(test.title);
            });

            runner.on(RUNNER.EVENT_TEST_PENDING, test => {
                if (updateStats && test.descriptor) {
                    // A descriptor reused by --repeat or merged from a stored report may still carry an earlier verdict
                    test.descriptor.passed = undefined;
                    test.descriptor.durationMs = undefined;
                }
                reporter.skipTest?.(test.title);
            });

            runner.on(RUNNER.EVENT_TEST_FAIL, (test, error) => {
                let diagnostics: undefined | string;
                if (error instanceof TestTimeoutError) {
                    diagnostics = error.diagnostics;
                }
                if (updateStats && test.descriptor) {
                    test.descriptor.durationMs = test.duration;
                    test.descriptor.passed = false;
                }
                const logs = (test as any).logs as string[];
                reporter.failTest(
                    test.title,
                    FailureDetail(error, undefined, logs, undefined, diagnostics),
                    test.descriptor,
                );
                wtf.dump();
            });

            runner.once(RUNNER.EVENT_RUN_END, () => {
                if (!MatterHooks) {
                    throw new Error("Matter hooks not loaded");
                }
                MatterHooks.loggerSink = undefined;
                reporter.endRun(this.translatedStats);
            });
        }

        get translatedStats() {
            return {
                total: this.runner.total,
                complete: this.stats.tests,
                failures: this.stats.failures,
            };
        }
    }

    return MochaReporter;
}

export function browserSetup(mocha: BrowserMocha) {
    mocha.setup("bdd");

    (globalThis as any).MatterTest = {
        // Starts Mocha (called by clicking link)
        start: () => {
            instrumentSuites(mocha);
            const root = document.querySelector("#mocha");
            if (root) {
                root.innerHTML = "";
            }
            return mocha.run();
        },

        // Start Mocha, proxying reporting through console to Playwright and completing once Mocha has finished
        auto: async function (options: TestOptions) {
            TestOptions.apply(mocha, options);
            mocha.reporter(adaptReporter(Mocha, "Web", new WebReporter()));
            return new Promise<void>(accept => {
                const runner = this.start();
                runner.on("end", accept);
            });
        },
    };
}
const beforeRunHooks = Array<() => void | Promise<void>>();
const afterRunHooks = Array<() => void | Promise<void>>();

export function beforeRun(hook: () => void | Promise<void>) {
    beforeRunHooks.push(hook);
}

export function afterRun(hook: () => void | Promise<void>) {
    afterRunHooks.push(hook);
}

/**
 * Some of our setup/teardown logic logs profusely. Hide these logs unless something goes wrong.
 */
async function onlyLogFailure(fn: () => any) {
    if (!MatterHooks) {
        throw new Error("Matter hooks not loaded");
    }

    const logs = Array<string>();
    const existingSink = MatterHooks.loggerSink;
    try {
        MatterHooks.loggerSink = text => {
            logs.push(text);
        };
        return await fn();
    } catch (e) {
        process.stdout.write(logs.join("\n"));
        throw e;
    } finally {
        MatterHooks.loggerSink = existingSink;
    }
}
