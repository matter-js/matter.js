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

    describe("jsonFormat", () => {
        function jsonLine(fn: () => void) {
            const { message } = captureOne(() => {
                Logger.format = LogFormat.JSON;
                fn();
            });
            expect(message).not.contains("\n");
            return JSON.parse(message);
        }

        it("writes the fixed keys", () => {
            const now = new Date("2026-11-29T10:00:00.000Z");
            const line = LogFormat.formats.json(
                Diagnostic.message({ now, level: LogLevel.NOTICE, facility: "UnitTest", values: ["a", "test"] }),
            );
            expect(JSON.parse(line)).deep.equals({
                time: "2026-11-29T10:00:00.000Z",
                level: "notice",
                facility: "UnitTest",
                message: "a test",
            });
        });

        it("keeps a multi-line message in one line", () => {
            const { message } = jsonLine(() => logger.error("Failed:", new Error("boom")));
            expect(message).match(/^Failed: boom\n/);
        });

        it("adds dictionary entries as keys", () => {
            const line = jsonLine(() =>
                logger.info(
                    "Read",
                    Diagnostic.dict({ node: 5, ok: true, peer: "@1:5", id: 1n, data: Bytes.fromHex("0a0b") }),
                ),
            );
            expect(line).deep.include({ node: 5, ok: true, peer: "@1:5", id: "1", data: "0a0b" });
            expect(line.message).equals("Read node: 5 ok: true peer: @1:5 id: 1 data: 0a0b");
        });

        it("adds each set flag as a key", () => {
            const line = jsonLine(() =>
                logger.info(
                    "Started",
                    Diagnostic.dict({
                        flags: Diagnostic.asFlags({ offline: true, secure: true, test: false }),
                        none: Diagnostic.asFlags({ test: false }),
                    }),
                ),
            );
            expect(line).deep.include({ message: "Started offline secure", offline: true, secure: true });
            expect(line).not.have.any.keys("flags", "none", "test");
        });

        it("prefixes entries named like a fixed key", () => {
            const line = jsonLine(() => logger.info("Changed", Diagnostic.dict({ level: 3, message: "x", time: 1 })));
            expect(line).deep.include({
                level: "info",
                message: "Changed level: 3 message: x time: 1",
                "fields.level": 3,
                "fields.message": "x",
                "fields.time": 1,
            });
        });

        it("adds fields of a lazily produced message", () => {
            let calls = 0;
            const line = jsonLine(() =>
                logger.info(() => {
                    calls++;
                    return ["Read", Diagnostic.asFlags({ secure: true }), Diagnostic.dict({ node: 5 })];
                }),
            );
            expect(line).deep.include({ message: "Read secure node: 5", secure: true, node: 5 });
            expect(calls).equals(1);
        });

        it("adds fields of a wrapped dictionary", () => {
            const line = jsonLine(() => logger.info("Read", Diagnostic.weak(Diagnostic.dict({ attributes: 2 }))));
            expect(line).deep.include({ attributes: 2 });
        });

        it("does not add entries of a nested dictionary", () => {
            const line = jsonLine(() =>
                logger.info(
                    "Read",
                    Diagnostic.dict({
                        outer: Diagnostic.dict({ inner: 1, flags: Diagnostic.asFlags({ secure: true }) }),
                    }),
                ),
            );
            expect(line).deep.include({ outer: "inner: 1 secure" });
            expect(line).not.have.any.keys("inner", "secure");
        });

        it("does not add entries of dictionaries in an array", () => {
            const line = jsonLine(() =>
                logger.info("ACL updated", [Diagnostic.dict({ subject: 1 }), Diagnostic.dict({ subject: 2 })]),
            );
            expect(line.message).equals("ACL updated subject: 1 subject: 2");
            expect(line).not.have.key("subject");
        });

        it("adds only the message dictionary when a list follows it", () => {
            const line = jsonLine(() =>
                logger.info(
                    "Invoke",
                    Diagnostic.dict({ commands: 2 }),
                    Diagnostic.list([
                        ["on", Diagnostic.dict({ level: 1 })],
                        ["off", Diagnostic.dict({ level: 2 })],
                    ]),
                ),
            );
            expect(line).deep.include({ commands: 2, level: "info" });
            expect(line).not.have.key("fields.level");
            expect(line.message).contains("on level: 1");
            expect(line.message).contains("off level: 2");
        });

        it("adds fields of a lazily produced dictionary", () => {
            expect(jsonLine(() => logger.info(() => Diagnostic.dict({ node: 5 })))).deep.include({ node: 5 });
        });

        it("adds fields of a lazily produced value next to other values", () => {
            let calls = 0;
            const line = jsonLine(() =>
                logger.info("Read", () => {
                    calls++;
                    return Diagnostic.weak(Diagnostic.dict({ node: 5 }));
                }),
            );
            expect(line).deep.include({ message: "Read node: 5", node: 5 });
            expect(calls).equals(1);
        });

        it("adds fields of a dictionary that a getter creates on each read", () => {
            const state = {
                get [Diagnostic.value]() {
                    return Diagnostic.dict({ node: 5 });
                },
            };
            expect(jsonLine(() => logger.info("State", state))).deep.include({ message: "State node: 5", node: 5 });
            expect(jsonLine(() => logger.info("State", Diagnostic.strong(state)))).deep.include({ node: 5 });
        });

        it("adds fields of a dictionary that a function in the diagnostic value produces", () => {
            const request = {
                isFabricFiltered: true,
                [Diagnostic.value]: () => Diagnostic.dict({ attributes: "1/6/0" }),
            };
            expect(jsonLine(() => logger.info("Read", request))).deep.include({
                message: "Read attributes: 1/6/0",
                attributes: "1/6/0",
            });

            const commands = { [Diagnostic.value]: () => Diagnostic.list([Diagnostic.dict({ level: 1 })]) };
            expect(jsonLine(() => logger.info("Invoke", commands))).not.have.key("fields.level");
        });

        it("renders the message like the plain format", () => {
            const cases: unknown[][] = [
                ["Invoke", () => Diagnostic.list(["on", "off"])],
                ["Read", () => " padded "],
                ["Read", { [Diagnostic.value]: () => Diagnostic.list(["a", "b"]) }],
                [() => ["Read", Diagnostic.list(["a", "b"]), Diagnostic.dict({ node: 5 })]],
                [() => Diagnostic.list(["a", "b"])],
            ];
            for (const values of cases) {
                const line = JSON.parse(LogFormat.formats.json(Diagnostic.message({ facility: "Test", values })));
                expect(line.message).equals(LogFormat.formats.plain(values));
            }
        });

        it("keeps an entry named __proto__", () => {
            const line = jsonLine(() => logger.info("Read", Diagnostic.dict(JSON.parse('{"__proto__": 1}'))));
            expect(Object.hasOwn(line, "__proto__")).true;
            expect(line["__proto__"]).equals(1);
        });

        it("keeps both an entry named like a fixed key and its prefixed name", () => {
            const line = jsonLine(() =>
                logger.info("Changed", Diagnostic.dict({ message: "first", "fields.message": "second" })),
            );
            expect(line).deep.include({ "fields.message": "first", "fields.fields.message": "second" });
        });

        it("names an origin with a parent", () => {
            expect(
                jsonLine(() => Logger.get("OriginTest", { name: "node-1", parent: { name: "root" } }).info("hello")),
            ).deep.include({ origin: "node-1" });
            expect(jsonLine(() => Logger.get("OriginTest", { name: "root" }).info("hello"))).not.have.key("origin");
        });

        it("formats a value that is not a message as plain text", () => {
            expect(LogFormat.format(Diagnostic.dict({ foo: "bar", biz: 1 }), LogFormat.JSON)).equal("foo: bar biz: 1");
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
