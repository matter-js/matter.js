/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Console } from "#log/Console.js";
import { Diagnostic } from "#log/Diagnostic.js";
import { LogDestination } from "#log/LogDestination.js";
import { LogFormat } from "#log/LogFormat.js";
import { Logger } from "#log/Logger.js";
import { LogLevel } from "#log/LogLevel.js";
import { ImplementationError } from "#MatterError.js";
import { Bytes } from "#util/Bytes.js";

const LOGGER_NAME = "UnitTest";

/** ANSI text with its escapes removed, so an assertion reads the characters a person sees. */
function plainly(text: string) {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;]*m/g, "");
}

type LogOptions = {
    format?: string;
    levels?: typeof Logger.logLevels;
    method?: "notice" | "info" | "debug" | "warn" | "error" | "fatal";
    destination?: string;
};

/**
 * Invoke logic and return any log messages produced.
 */
function captureAll(fn: () => void, destination = "default") {
    if (!Logger) {
        throw new Error("No logger loaded, cannot capture logs");
    }

    const dest = Logger.destinations[destination];

    const originalDestProps = { ...dest };

    try {
        const captured = new Array<{ level: LogLevel; message: string }>();
        dest.format = LogFormat.formats.plain;
        dest.write = (message: string, { level }: Diagnostic.Message) => {
            captured.push({
                level,
                message: message.replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d\d\d/, "xxxx-xx-xx xx:xx:xx.xxx"),
            });
        };
        fn();
        return captured;
    } finally {
        Object.assign(Logger.destinations[destination], originalDestProps);
    }
}

function captureOne(fn: () => void, destination = "default") {
    return captureAll(fn, destination)[0];
}

describe("Logger", () => {
    const logger = Logger.get(LOGGER_NAME);
    let loggerFuncCalled = false;

    function capture(fn: () => void, { format, levels, destination = "default" }: LogOptions) {
        const dest = Logger.destinations[destination];

        return captureOne(() => {
            dest.format = LogFormat(format ?? LogFormat.PLAIN);
            if (levels) {
                dest.facilityLevels = { ...dest.facilityLevels, ...levels };
            }
            fn();
        }, destination);
    }

    function logTestLine(options: LogOptions = {}) {
        return capture(() => logger[options.method ?? "debug"]("test"), options);
    }
    function logTestLineFunc(options: LogOptions = {}) {
        loggerFuncCalled = false;
        return capture(
            () =>
                logger[options.method ?? "debug"](() => {
                    loggerFuncCalled = true;
                    return "test";
                }),
            options,
        );
    }

    function logTestDict(options: LogOptions = {}) {
        return capture(
            () =>
                logger[options.method ?? "debug"](
                    "dict test",
                    Diagnostic.dict({
                        foo: "bar",
                        biz: 1,
                    }),
                ),
            options,
        );
    }

    describe("debug", () => {
        it("logs a message if level is debug", () => {
            const result = logTestLine();
            expect(result.level).equal(LogLevel.DEBUG);
            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest test");
        });

        it("logs a func-message if level is debug", () => {
            const result = logTestLineFunc();
            expect(result.level).equal(LogLevel.DEBUG);
            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest test");
            expect(loggerFuncCalled).ok;
        });

        it("do not call log func-message if level is info", () => {
            const result = captureAll(() => {
                logTestLineFunc({ levels: { [LOGGER_NAME]: LogLevel.INFO } });
            });

            expect(result.length).equal(0);
            expect(loggerFuncCalled).equal(false);
        });

        it("doesn't log a message if level is above debug", () => {
            const result = captureAll(() => {
                logTestLine({ levels: { [LOGGER_NAME]: LogLevel.INFO } });
            });

            expect(result.length).equal(0);
        });
    });

    describe("info", () => {
        it("logs a message if level is info", () => {
            const result = logTestLine({
                method: "info",
            });

            expect(result.level).equal(LogLevel.INFO);
        });

        it("doesn't log a message if level is above info", () => {
            const result = logTestLine({
                method: "info",
                levels: { [LOGGER_NAME]: LogLevel.ERROR },
            });

            expect(result).equal(undefined);
        });
    });

    describe("warn", () => {
        it("logs a message if level is warn", () => {
            const result = logTestLine({
                method: "warn",
            });

            expect(result.level).equal(LogLevel.WARN);
        });

        it("doesn't log a message if level is above warn", () => {
            const result = logTestLine({
                method: "warn",
                levels: { [LOGGER_NAME]: LogLevel.ERROR },
            });

            expect(result).equal(undefined);
        });
    });

    describe("error", () => {
        it("logs a message if level is error", () => {
            const result = logTestLine({
                method: "error",
            });

            expect(result.level).equal(LogLevel.ERROR);
        });

        it("doesn't log a message if level is above error", () => {
            const result = logTestLine({
                method: "error",
                levels: { [LOGGER_NAME]: LogLevel.FATAL },
            });

            expect(result).equal(undefined);
        });
    });

    describe("fatal", () => {
        it("logs a message", () => {
            const result = logTestLine({
                method: "fatal",
            });

            expect(result.level).equal(LogLevel.FATAL);
        });
    });

    describe("second logger with info/debug mix", () => {
        before(() => {
            Logger.destinations.second = LogDestination();
        });

        it("logs a message if level is info", () => {
            const result = logTestLine({
                method: "info",
                destination: "second",
            });

            expect(result.level).equal(LogLevel.INFO);
        });

        it("doesn't log a message if level is above info", () => {
            const result = logTestLine({
                method: "info",
                levels: { [LOGGER_NAME]: LogLevel.ERROR },
                destination: "second",
            });

            expect(result).equal(undefined);
        });

        after(() => {
            delete Logger.destinations.second;
        });
    });

    describe("failing destination", () => {
        function withFailingDestination(test: (reached: string[], reports: () => number) => void) {
            const reached = new Array<string>();
            let reports = 0;
            const consoleError = console.error;
            console.error = () => {
                reports++;
            };

            Logger.destinations.failing = LogDestination();
            Logger.destinations.failing.add = () => {
                throw new Error("destination is broken");
            };
            Logger.destinations.surviving = LogDestination();
            Logger.destinations.surviving.add = message => {
                reached.push(String(message));
            };

            try {
                test(reached, () => reports);
            } finally {
                console.error = consoleError;
                delete Logger.destinations.failing;
                delete Logger.destinations.surviving;
            }
        }

        it("does not propagate a destination error to the caller and still reaches other destinations", () => {
            withFailingDestination(reached => {
                expect(() => Logger.get("FailingDestinationTest").error("hello")).not.throws();
                expect(reached.length).equals(1);
            });
        });

        it("reports a persistently failing destination once", () => {
            withFailingDestination((reached, reports) => {
                const logger = Logger.get("FailingDestinationTest");
                logger.error("one");
                logger.error("two");

                expect(reached.length).equals(2);
                expect(reports()).equals(1);
            });
        });

        it("reports a replacement installed under a failed destination's name", () => {
            withFailingDestination((_reached, reports) => {
                const logger = Logger.get("FailingDestinationTest");
                logger.error("one");
                expect(reports()).equals(1);

                Logger.destinations.failing = LogDestination();
                Logger.destinations.failing.add = () => {
                    throw new Error("replacement is broken too");
                };

                logger.error("two");
                expect(reports()).equals(2);
            });
        });

        it("survives a fallback that throws", () => {
            const consoleError = console.error;
            console.error = () => {
                throw new Error("console is broken too");
            };
            Logger.destinations.failing = LogDestination();
            Logger.destinations.failing.add = () => {
                throw new Error("destination is broken");
            };

            try {
                expect(() => Logger.get("FailingDestinationTest").error("hello")).not.throws();
            } finally {
                console.error = consoleError;
                delete Logger.destinations.failing;
            }
        });
    });

    describe("nesting", () => {
        it("nests once", () => {
            Logger.nest(() => {
                const line = logTestLine();
                expect(line).ok;
                expect(line?.message).match(/⎸ test/);
            });
        });

        it("nests twice", () => {
            Logger.nest(() => {
                Logger.nest(() => {
                    const line = logTestLine();
                    expect(line).ok;
                    expect(line?.message).match(/⎸ {3}test/);
                });
            });
        });

        it("unnests", () => {
            // "true" is for eslint
            Logger.nest(() => {
                true;
            });
            const line = logTestLine();
            expect(line).ok;
            expect(line?.message.indexOf("⎸")).equal(-1);
        });
    });

    describe("plainFormat", () => {
        it("formats lines correctly", () => {
            const result = logTestLine();

            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest test");
        });

        it("formats keys correctly", () => {
            const result = logTestDict();

            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest dict test foo: bar biz: 1");
        });

        it("accepts multiple values", () => {
            const result = captureOne(() => {
                logger.debug("value1", "value2");
            });

            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest value1 value2");
        });

        it("converts ByteArray to hex strings", () => {
            const result = captureOne(() => {
                logger.debug(Bytes.fromHex("00deadbeef"));
            });

            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest 00deadbeef");
        });

        it("handles undefined and null correctly", () => {
            const result = captureOne(() => {
                logger.debug(undefined, null);
            });

            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest undefined null");
        });

        it("accepts custom formatters", () => {
            const result = captureOne(() => {
                Logger.setLogFormatterForLogger(
                    "default",
                    (_now, _level, _facility, _nestingPrefix, values) => `${values[0]}`,
                );
                logger.debug("test");
            });

            expect(result.message).equal("test");
        });

        it("logs error stack traces", () => {
            const result = captureOne(() => {
                logger.error("Uh", new Error("oh"));
            });

            const lines = `${result.message}`.split("\n");
            expect(lines.length > 1).ok;
            expect(lines[0]).equal("xxxx-xx-xx xx:xx:xx.xxx ERROR UnitTest Uh oh");
        });

        it("handles missing stack traces", () => {
            const error = new Error("oh");
            delete error.stack;
            const result = captureOne(() => {
                logger.error("Uh", error);
            });

            expect(result.message).equal("xxxx-xx-xx xx:xx:xx.xxx ERROR UnitTest Uh oh");
        });

        it("resolves a value that proxies to a presented value", () => {
            // An object whose [Diagnostic.value] returns a Diagnostic wrapper (e.g. NodeActivity → Diagnostic.list)
            // must render the wrapper's value, not treat the wrapper itself as the list.
            const proxied = {
                get [Diagnostic.value]() {
                    return Diagnostic.list(["one", "two"]);
                },
            };
            const result = captureOne(() => {
                logger.debug("pending", proxied);
            });
            expect(result.message).equals("xxxx-xx-xx xx:xx:xx.xxx DEBUG UnitTest pending\n  one\n  two");
        });

        it("emphasizes", () => {
            const result = captureOne(() => {
                logger.error("THIS IS", Diagnostic.strong("VERY"), "IMPORTANT");
            });
            expect(result.message).equals("xxxx-xx-xx xx:xx:xx.xxx ERROR UnitTest THIS IS VERY IMPORTANT");
        });

        it("marks an added or deleted list entry on its own line", () => {
            expect(
                LogFormat.formats.plain(["x", Diagnostic.list([Diagnostic.deleted("a"), Diagnostic.added("b")])]),
            ).equals("x\n  -a\n  +b");
        });

        it("starts a dictionary after a list on its own line", () => {
            expect(LogFormat.formats.plain(["x", Diagnostic.list(["a"]), Diagnostic.dict({ b: 1, c: 2 })])).equals(
                "x\n  a\nb: 1 c: 2",
            );
        });

        it("starts each dictionary in a list on its own line", () => {
            expect(
                LogFormat.formats.plain(["x", Diagnostic.list([Diagnostic.dict({ a: 1 }), Diagnostic.dict({ b: 2 })])]),
            ).equals("x\n  a: 1\n  b: 2");
        });

        it("leaves out an unset flag entry", () => {
            const unset = Diagnostic.asFlags({ secure: false });
            expect(LogFormat.formats.plain(["x", Diagnostic.list(["a"]), Diagnostic.dict({ f: unset, b: 1 })])).equals(
                "x\n  a\nb: 1",
            );
            expect(LogFormat.formats.plain(["x", Diagnostic.dict({ b: 1, f: unset, c: 2 })])).equals("x b: 1 c: 2");
            expect(LogFormat.formats.plain(["x", Diagnostic.dict({ f: unset }), "y"])).equals("x y");
            expect(LogFormat.formats.plain(["x", Diagnostic.dict({ b: 1, f: Diagnostic.flag(""), c: 2 })])).equals(
                "x b: 1 c: 2",
            );
        });
    });

    describe("ansiFormat", () => {
        it("format lines correctly", () => {
            const result = logTestLine({ format: LogFormat.ANSI });

            expect(result.message).equal(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx DEBUG  \u001b[0;1;90mUnitTest             \u001b[0;90mtest\u001b[0m",
            );
        });

        it("formats keys correctly", () => {
            const result = logTestDict({ method: "notice", format: LogFormat.ANSI });

            expect(result.message).equal(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mdict test \u001b[34mfoo: \u001b[2;39mbar \u001b[0;34mbiz: \u001b[2;39m1\u001b[0m",
            );
        });

        it("truncates facility", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                const logger = Logger.get("ThisIsAFacilityWithAReallyLongName");
                logger.debug("test");
            });

            expect(result.message).equal(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx DEBUG  \u001b[0;1;90mThisIsAFac~yLongName \u001b[0;90mtest\u001b[0m",
            );
        });

        it("emphasizes", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.notice("THIS IS", Diagnostic.strong("VERY"), "IMPORTANT");
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mTHIS IS \u001b[1mVERY \u001b[0;32mIMPORTANT\u001b[0m",
            );
        });

        it("indents properly", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.info(
                    "start",
                    "same line\nnext line\nand more",
                    "and more",
                    Diagnostic.list([
                        "indented\nnext line",
                        Diagnostic.list(["indented deeper\nand more"]),
                        "up again",
                        Diagnostic.list(["and down"]),
                    ]),
                    "and all the way up",
                );
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx INFO   \u001b[0;1;90mUnitTest             \u001b[0mstart same line\n  next line\n  and more \n  and more\n    indented\n    next line\n      indented deeper\n      and more\n    up again\n      and down\n  and all the way up\u001b[0m",
            );
        });

        it("formats errors correctly", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.error("Oops:", new ImplementationError("Hmm you bad at this"));
            });

            const lines = `${result.message}`.split("\n");
            expect(lines.length > 1).ok;
            expect(lines[0]).equal(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx ERROR  \u001b[0;1;90mUnitTest             \u001b[0;31mOops: [\u001b[1mimplementation\u001b[0;31m] Hmm you bad at this",
            );
        });

        it("starts a dictionary after a list on its own line", () => {
            expect(LogFormat.formats.ansi(["x", Diagnostic.list(["a"]), Diagnostic.dict({ b: 1 })])).equals(
                "x\n  a\n\u001b[34mb: \u001b[2;39m1\u001b[0m",
            );
        });
    });

    describe("htmlFormat", () => {
        it("formats lines correctly", () => {
            const result = logTestLine({ format: LogFormat.HTML });

            expect(result.message).equal(
                '<span class="matter-log-line debug"><span class="matter-log-time">xxxx-xx-xx xx:xx:xx.xxx</span> <span class="matter-log-level">DEBUG</span> <span class="matter-log-facility">UnitTest</span> test</span>',
            );
        });

        it("formats keys correctly", () => {
            const result = logTestDict({ format: LogFormat.HTML });

            expect(result.message).equal(
                '<span class="matter-log-line debug"><span class="matter-log-time">xxxx-xx-xx xx:xx:xx.xxx</span> <span class="matter-log-level">DEBUG</span> <span class="matter-log-facility">UnitTest</span> dict test <span class="matter-log-key">foo:</span> <span class="matter-log-value">bar</span> <span class="matter-log-key">biz:</span> <span class="matter-log-value">1</span></span>',
            );
        });

        it("leaves out an unset flag entry", () => {
            const unset = Diagnostic.asFlags({ secure: false });
            expect(LogFormat.formats.html(["x", Diagnostic.dict({ b: 1, f: unset })])).equals(
                'x <span class="matter-log-key">b:</span> <span class="matter-log-value">1</span>',
            );
        });

        it("emphasizes", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.HTML;
                logger.fatal("THIS IS", Diagnostic.strong("VERY"), "IMPORTANT");
            });
            expect(result.message).equals(
                '<span class="matter-log-line fatal"><span class="matter-log-time">xxxx-xx-xx xx:xx:xx.xxx</span> <span class="matter-log-level">FATAL</span> <span class="matter-log-facility">UnitTest</span> THIS IS <em>VERY</em> IMPORTANT</span>',
            );
        });

        it("escapes markup characters", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.HTML;
                logger.info("a < b && c > d");
            });
            expect(result.message).contains(" a &lt; b &amp;&amp; c &gt; d</span>");
        });

        it("escapes the facility", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.HTML;
                Logger.get("A<B&C").info("test");
            });
            expect(result.message).contains('<span class="matter-log-facility">A&lt;B&amp;C</span>');
        });
    });

    describe("flag entries", () => {
        function logFlagEntries(format: string) {
            return capture(
                () =>
                    logger.info(
                        "Flags",
                        Diagnostic.dict({
                            a: 1,
                            flags: Diagnostic.asFlags({ secure: true, test: false }),
                            none: Diagnostic.asFlags({ test: false }),
                            lazy: () => Diagnostic.asFlags({ secure: true }),
                        }),
                    ),
                { format },
            ).message;
        }

        it("renders a flag entry without its key and a lazy one with its key in plain format", () => {
            expect(logFlagEntries(LogFormat.PLAIN)).equals(
                "xxxx-xx-xx xx:xx:xx.xxx INFO UnitTest Flags a: 1 secure lazy: secure",
            );
        });

        it("renders a flag entry without its key and a lazy one with its key in ansi format", () => {
            expect(plainly(logFlagEntries(LogFormat.ANSI))).match(/UnitTest\s+Flags a: 1 secure lazy: secure$/);
        });

        it("renders a flag entry without its key and a lazy one with its key in html format", () => {
            expect(logFlagEntries(LogFormat.HTML)).contains(
                'Flags <span class="matter-log-key">a:</span> <span class="matter-log-value">1</span> <span class="matter-log-value"><span class="matter-log-key">secure</span></span> <span class="matter-log-key">lazy:</span> <span class="matter-log-value"><span class="matter-log-key">secure</span></span></span>',
            );
        });

        it("joins the names of a flag list with spaces in ansi and html format", () => {
            const flags = Diagnostic.asFlags({ "home wifi": true, secure: true });
            expect(plainly(LogFormat.formats.ansi(["x", flags]))).equals("x home wifi secure");
            expect(LogFormat.formats.html(["x", flags])).equals(
                'x <span class="matter-log-key">home wifi secure</span>',
            );
        });
    });

    describe("jsonFormat", () => {
        function record(...values: unknown[]) {
            const { message } = capture(() => logger.info(...values), { format: LogFormat.JSON_LINES });
            expect(message).not.contains("\n");
            return JSON.parse(message);
        }

        function attributes(...values: unknown[]) {
            return record(...values).attributes;
        }

        it("writes the record keys", () => {
            const line = LogFormat.formats.json(
                Diagnostic.message({
                    now: new Date("2026-12-03T10:00:00.000Z"),
                    level: LogLevel.NOTICE,
                    facility: "UnitTest",
                    prefix: "⎸ ",
                    values: ["a", "test"],
                }),
            );
            expect(JSON.parse(line)).deep.equals({
                time: "2026-12-03T10:00:00.000Z",
                level: "notice",
                facility: "UnitTest",
                message: "a test",
            });
        });

        it("names an origin with a parent", () => {
            const child = capture(
                () => Logger.get("OriginTest", { name: "node-1", parent: { name: "root" } }).info("hello"),
                { format: LogFormat.JSON_LINES },
            );
            expect(JSON.parse(child.message)).deep.include({ origin: "node-1" });

            const root = capture(() => Logger.get("OriginTest", { name: "root" }).info("hello"), {
                format: LogFormat.JSON_LINES,
            });
            expect(JSON.parse(root.message)).not.have.any.keys("origin");
        });

        it("keeps a multi-line message in one line", () => {
            expect(record("Failed:", new Error("boom")).message).match(/^Failed: boom\n/);
        });

        it("renders the message like the plain format", () => {
            const cases: unknown[][] = [
                ["Read", Diagnostic.dict({ node: 5, flags: Diagnostic.asFlags({ secure: true }) })],
                ["Invoke", () => Diagnostic.list(["on", "off"])],
                ["Read", () => " padded "],
                ["Read", { [Diagnostic.value]: () => Diagnostic.list(["a", "b"]) }],
                [() => ["Read", Diagnostic.list(["a", "b"]), Diagnostic.dict({ node: 5 })]],
                ["Nested", Diagnostic.dict({ outer: Diagnostic.dict({ inner: [1, 2] }) })],
                ["Multi", "a\nb"],
            ];
            for (const values of cases) {
                const message = Diagnostic.message({ facility: "Test", values });
                const plain = LogFormat.formats.plain(message);
                const line = JSON.parse(LogFormat.formats.json(message));
                expect(line.message).equals(plain.slice(plain.indexOf(" INFO Test ") + " INFO Test ".length));
            }
        });

        it("leaves out attributes when there are none", () => {
            expect(record("hello")).not.have.any.keys("attributes");
        });

        it("adds dictionary entries as attributes", () => {
            expect(
                attributes(
                    "Read",
                    Diagnostic.dict(
                        {
                            node: 5,
                            ok: true,
                            peer: " @1:5 ",
                            id: 1n,
                            data: Bytes.fromHex("0a0b"),
                            none: null,
                            missing: undefined,
                            nan: NaN,
                            at: new Date("2026-12-03T10:00:00.000Z"),
                            strong: Diagnostic.strong(3),
                        },
                        false,
                    ),
                ),
            ).deep.equals({
                node: 5,
                ok: true,
                peer: " @1:5 ",
                id: "1",
                data: "0a0b",
                none: null,
                missing: null,
                nan: "NaN",
                at: "2026-12-03T10:00:00.000Z",
                strong: "3",
            });
        });

        it("adds the entries of a map dictionary", () => {
            expect(
                attributes(
                    "Read",
                    Diagnostic(Diagnostic.Presentation.Dictionary, new Map<unknown, unknown>([[1, "a"]])),
                ),
            ).deep.equals({ 1: "a" });
        });

        it("keeps an entry named __proto__", () => {
            const values = attributes("Read", Diagnostic.dict(JSON.parse('{"__proto__": 1}')));
            expect(Object.hasOwn(values, "__proto__")).true;
            expect(values["__proto__"]).equals(1);
        });

        it("adds each set flag", () => {
            expect(
                attributes(
                    "Started",
                    Diagnostic.asFlags({ offline: true }),
                    Diagnostic.dict({ flags: Diagnostic.asFlags({ secure: true, test: false }) }),
                ),
            ).deep.equals({ offline: true, secure: true });
        });

        it("keeps a flag name with a space as one attribute", () => {
            const flags = Diagnostic.asFlags({ "home wifi": true, secure: true });
            expect(attributes("Started", flags)).deep.equals({ "home wifi": true, secure: true });
            expect(record("Started", flags).message).equals("Started home wifi secure");
        });

        it("adds each name of a flag list and a single flag name", () => {
            expect(attributes("Started", Diagnostic.flag(["offline", "secure"]), Diagnostic.flag("test"))).deep.equals({
                offline: true,
                secure: true,
                test: true,
            });
        });

        it("keeps a multi-line string entry as it is", () => {
            const message = Diagnostic.message({ values: ["Read", Diagnostic.dict({ s: "a\nb" })] });
            expect(JSON.parse(LogFormat.formats.json(message, 1)).attributes).deep.equals({ s: "a\nb" });
        });

        it("adds a lazily produced flag entry as text", () => {
            expect(
                attributes("Read", Diagnostic.dict({ lazy: () => Diagnostic.asFlags({ secure: true }) })),
            ).deep.equals({ lazy: "secure" });
        });

        it("adds an invalid date as text", () => {
            expect(attributes("Read", Diagnostic.dict({ at: new Date(NaN) }))).deep.equals({
                at: "NaN-NaN-NaN NaN:NaN:NaN.NaN",
            });
        });

        it("adds a bigint as text", () => {
            expect(attributes("Read", Diagnostic.dict({ large: 18446744073709551615n }))).deep.equals({
                large: "18446744073709551615",
            });
        });

        it("adds a dictionary inside a presentation or produced lazily", () => {
            let calls = 0;
            const lazy = () => {
                calls++;
                return Diagnostic.dict({ b: 2 });
            };
            const state = {
                get [Diagnostic.value]() {
                    return Diagnostic.dict({ c: 3 });
                },
            };
            const request = { [Diagnostic.value]: () => Diagnostic.dict({ d: 4 }) };

            expect(attributes(Diagnostic.weak(Diagnostic.dict({ a: 1 })), lazy, state, request)).deep.equals({
                a: 1,
                b: 2,
                c: 3,
                d: 4,
            });
            expect(calls).equals(1);
        });

        it("evaluates a lazy entry once", () => {
            let calls = 0;
            const line = record(
                "Read",
                Diagnostic.dict({
                    count: () => {
                        calls++;
                        return 7;
                    },
                }),
            );
            expect(line).deep.include({ message: "Read count: 7", attributes: { count: 7 } });
            expect(calls).equals(1);
        });

        it("keeps the values of an iterator entry", () => {
            function* items() {
                yield "a";
                yield "b";
            }
            expect(record("Read", Diagnostic.dict({ items: items() }))).deep.include({
                message: "Read items: a b",
                attributes: { items: "a b" },
            });
        });

        it("renders a nested dictionary as text", () => {
            expect(
                attributes(
                    "Read",
                    Diagnostic.dict({ outer: Diagnostic.dict({ inner: 1, f: Diagnostic.asFlags({ secure: true }) }) }),
                ),
            ).deep.equals({ outer: "inner: 1 secure" });
        });

        it("does not add a dictionary inside a list", () => {
            const line = record(
                "Invoke",
                Diagnostic.dict({ commands: 2 }),
                Diagnostic.list([Diagnostic.dict({ level: 1 }), Diagnostic.asFlags({ secure: true })]),
            );
            expect(line.attributes).deep.equals({ commands: 2 });
            expect(line.message).contains("level: 1");
        });

        it("leaves out a key with conflicting values", () => {
            const line = record("ACL", [
                Diagnostic.dict({ privilege: 5, fabric: 1 }),
                Diagnostic.dict({ privilege: 3, fabric: 1 }),
                Diagnostic.dict({ privilege: 5, fabric: 1 }),
            ]);
            expect(line.attributes).deep.equals({ fabric: 1 });
            expect(line.message).equals("ACL privilege: 5 fabric: 1 privilege: 3 fabric: 1 privilege: 5 fabric: 1");
        });

        it("renders a nested message as plain text", () => {
            const nested = Diagnostic.message({ facility: "Inner", values: ["x", Diagnostic.dict({ a: 1 })] });
            const line = record("Outer", nested);
            expect(line.message).match(/^Outer \S+ \S+ INFO Inner x a: 1$/);
            expect(line).not.have.any.keys("attributes");
        });

        it("formats a value that is not a message as plain text", () => {
            expect(LogFormat.format(Diagnostic.dict({ foo: "bar", biz: 1 }), LogFormat.JSON_LINES)).equal(
                "foo: bar biz: 1",
            );

            const nested = Diagnostic.message({ now: new Date(0), facility: "Inner", values: ["x"] });
            expect(LogFormat.format(["pre", nested], LogFormat.JSON_LINES)).equal(`pre ${LogFormat.format(nested)}`);
        });

        it("evaluates a value that is not a message as often as the plain format", () => {
            let count = 0;
            const value = {
                get [Diagnostic.value]() {
                    return ++count;
                },
            };
            const plain = LogFormat.format(value);
            const plainCount = count;
            count = 0;
            expect(LogFormat.format(value, LogFormat.JSON_LINES)).equals(plain);
            expect(count).equals(plainCount);
        });

        it("writes a record for a message wrapped in a message presentation", () => {
            const wrapped = Diagnostic(Diagnostic.Presentation.Message, {
                now: new Date("2026-12-03T10:00:00.000Z"),
                level: LogLevel.WARN,
                facility: "Wrapped",
                values: ["hello", Diagnostic.dict({ a: 1 })],
            });
            expect(JSON.parse(LogFormat.formats.json(wrapped))).deep.equals({
                time: "2026-12-03T10:00:00.000Z",
                level: "warn",
                facility: "Wrapped",
                message: "hello a: 1",
                attributes: { a: 1 },
            });
        });

        it("is reported by Logger.format after it is set by name", () => {
            const { format: originalDefault } = LogDestination.defaults;
            const originals = Object.entries(Logger.destinations).map(([name, { format }]) => [name, format] as const);
            try {
                Logger.format = "json";
                expect(Logger.format).equals(LogFormat.JSON_LINES);
            } finally {
                LogDestination.defaults.format = originalDefault;
                for (const [name, format] of originals) {
                    Logger.destinations[name].format = format;
                }
            }
        });
    });

    describe("LogFormat.format", () => {
        it("renders plain string with default format", () => {
            expect(LogFormat.format("hello")).equal("hello");
        });

        it("renders structured value to plain text", () => {
            expect(LogFormat.format(Diagnostic.dict({ foo: "bar", biz: 1 }))).equal("foo: bar biz: 1");
        });

        it("renders with named format", () => {
            expect(LogFormat.format(Diagnostic.strong("hello"), LogFormat.ANSI)).equal("[1mhello[0m");
        });
    });

    describe("setFormat", () => {
        it("throws if format is unknown", () => {
            let message;
            try {
                captureOne(() => {
                    Logger.format = "foo";
                });
            } catch (e: unknown) {
                message = (<any>e).message;
            }
            expect(message).equal('Unsupported log format "foo"');
        });
    });

    describe("toJSON", () => {
        it("works", () => {
            expect(Diagnostic.json("foo")).equal('"foo"');
        });

        it("handles BigInt", () => {
            expect(Diagnostic.json(BigInt(4))).equal('"4"');
        });
    });

    describe("error reporting", () => {
        it("logs stack trace on first report but not second", () => {
            const error = new Error("Oops my bad");
            error.stack = "at someRandomFunction (some-random-file.ts:10:1)";

            const message1 = captureOne(() => logger.error("Oh no:", error));
            expect(message1.message).match(/Oops my bad/);
            expect(message1.message).match(/someRandomFunction/);

            const message2 = captureOne(() => logger.error("Let's make sure you get this", error));
            expect(message2.message).match(/Oops my bad/);
            expect(message2.message).not.match(/someRandomFunction/);
        });

        it("logs stack trace on first report but not second as cause", () => {
            const error = new Error("Oops my bad");
            error.stack = "at someRandomFunction (some-random-file.ts:10:1)";
            const message1 = captureOne(() => logger.error("Oh no:", error));
            expect(message1.message).match(/Oops my bad/);
            expect(message1.message).match(/someRandomFunction/);

            const error2 = new Error("Crap sorry about this too", { cause: error });
            error2.stack = "at someOtherFunction (some-other-function.ts:10:1)";
            const message2 = captureOne(() => logger.error("And then this happened:", error2));
            expect(message2.message).match(/Crap sorry/);
            expect(message2.message).match(/someOtherFunction/);
            expect(message2.message).match(/Oops my bad/);
            expect(message2.message).not.match(/someRandomFunction/);
        });
    });

    describe("renders falsy value", () => {
        it("undefined", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.notice("Not defined:", Diagnostic.strong(undefined));
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mNot defined: \u001b[1mundefined\u001b[0m",
            );
        });

        it("null", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.notice("Not defined:", Diagnostic.strong(null));
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mNot defined: \u001b[1mnull\u001b[0m",
            );
        });

        it("0", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.notice("Not defined:", Diagnostic.strong(0));
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mNot defined: \u001b[1m0\u001b[0m",
            );
        });

        it("bare object", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.notice("Object:", {});
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mObject: {}\u001b[0m",
            );
        });

        it("presentation without value", () => {
            const result = captureOne(() => {
                Logger.format = LogFormat.ANSI;
                logger.notice("Object:", { [Diagnostic.presentation]: "strong" });
            });

            expect(result.message).equals(
                "\u001b[2mxxxx-xx-xx xx:xx:xx.xxx NOTICE \u001b[0;1;90mUnitTest             \u001b[0;32mObject: \u001b[1m{}\u001b[0m",
            );
        });
    });

    function itUsesCorrectConsoleMethod(sourceName: string, sinkName: string = sourceName) {
        it(`maps logger.${sourceName} to console.${sinkName}`, () => {
            const actualWrite = Logger.destinations.default.write;
            const actualConsole = Console.console;

            let result: string | undefined = undefined;
            let calls = 0;
            const mock = (message: string) => {
                calls++;
                result = message;
            };

            try {
                Logger.destinations.default.write = Console.write;
                Console.console = {
                    [sinkName]: mock,
                } as any;
                (<any>logger)[sourceName].call(logger, "test");
            } finally {
                Logger.destinations.default.write = actualWrite;
                Console.console = actualConsole;
            }

            expect(calls).equal(1);
            expect(result).exist;
            expect(result).match(
                new RegExp(
                    `\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d.\\d\\d\\d.*${sourceName.toUpperCase()}.*UnitTest.*test`,
                ),
            );
        });
    }

    describe("origin", () => {
        function captureMessages(fn: () => void) {
            const dest = Logger.destinations.default;
            const original = { ...dest };
            const captured = new Array<Diagnostic.Message>();
            dest.add = message => {
                captured.push(message);
            };
            try {
                fn();
            } finally {
                Object.assign(Logger.destinations.default, original);
            }
            return captured;
        }

        const origin = { name: "node-1", parent: { name: "root" } };

        it("stamps the origin bound to the logger", () => {
            const [message] = captureMessages(() => Logger.get("OriginTest", origin).info("hello"));
            expect(message.origin).equals(origin);
        });

        it("leaves the origin undefined when the logger has none", () => {
            const [message] = captureMessages(() => Logger.get("OriginTest").info("hello"));
            expect(message.origin).equals(undefined);
        });

        it("renders the origin after the facility", () => {
            const line = captureOne(() => Logger.get("OriginTest", origin).info("hello"));
            expect(line.message).match(/INFO OriginTest \[node-1\] hello$/);
        });

        it("keeps the nesting guide in place, labelling the nested text", () => {
            Logger.nest(() => {
                const labelled = captureOne(() => Logger.get("OriginTest", origin).info("hello"));
                const unlabelled = captureOne(() => Logger.get("OriginTest").info("hello"));

                expect(labelled.message).match(/OriginTest ⎸ \[node-1\] hello$/);
                expect(labelled.message.indexOf("⎸")).equals(unlabelled.message.indexOf("⎸"));

                const [message] = captureMessages(() => Logger.get("OriginTest", origin).info("hello"));
                expect(plainly(LogFormat.formats.ansi(message))).match(/OriginTest\s+⎸ \[node-1\] hello$/);
            });
        });

        it("escapes the origin in html", () => {
            const [message] = captureMessages(() =>
                Logger.get("OriginTest", { name: "a<b&c", parent: { name: "root" } }).info("hello"),
            );
            expect(LogFormat.formats.html(message)).contains(">[a&lt;b&amp;c]</span>");
        });

        it("renders nothing for a message with no origin", () => {
            const line = captureOne(() => Logger.get("OriginTest").info("hello"));
            expect(line.message).match(/INFO OriginTest hello$/);
        });

        it("keeps the facility column in place in a format that pads it", () => {
            function ansiLine(origin?: Diagnostic.Origin) {
                const [message] = captureMessages(() => Logger.get("OriginTest", origin).info("hello"));
                return plainly(LogFormat.formats.ansi(message));
            }

            const labelled = ansiLine({ name: "controller-one", parent: { name: "root" } });
            const unlabelled = ansiLine();

            expect(labelled).match(/OriginTest\s+\[controller-one\] hello$/);
            expect(labelled.indexOf("OriginTest")).equals(unlabelled.indexOf("OriginTest"));
            expect(labelled.indexOf("[controller-one]")).equals(unlabelled.indexOf("hello"));
        });

        // ANSI escapes are emitted as differences from the current style, so each part must be styled in output order
        it("styles the facility the same with or without a label", () => {
            function rawAnsi(origin?: Diagnostic.Origin) {
                const [message] = captureMessages(() => Logger.get("OriginTest", origin).info("hello"));
                const line = LogFormat.formats.ansi(message);
                return line.slice(line.indexOf("INFO"), line.indexOf("OriginTest") + "OriginTest".length);
            }

            expect(rawAnsi({ name: "controller-one", parent: { name: "root" } })).equals(rawAnsi());
        });

        it("brackets the origin in every format", () => {
            const [message] = captureMessages(() => Logger.get("OriginTest", origin).info("hello"));

            expect(LogFormat.formats.plain(message)).contains("[node-1]");
            expect(plainly(LogFormat.formats.ansi(message))).contains("[node-1]");
            expect(LogFormat.formats.html(message)).match(
                /matter-log-facility">OriginTest<\/span> <span class="matter-log-origin">\[node-1\]<\/span> hello/,
            );
        });

        // The outermost environment names every message of a single-node process, which distinguishes nothing
        it("renders nothing for an origin with no parent", () => {
            const line = captureOne(() => Logger.get("OriginTest", { name: "root" }).info("hello"));
            expect(line.message).match(/INFO OriginTest hello$/);
        });
    });

    describe("console logging", () => {
        itUsesCorrectConsoleMethod("debug");
        itUsesCorrectConsoleMethod("info");
        itUsesCorrectConsoleMethod("warn");
        itUsesCorrectConsoleMethod("error");
        itUsesCorrectConsoleMethod("fatal", "error");
    });
});
