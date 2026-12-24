/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Constraint } from "#aspects/Constraint.js";
import type { FieldValue } from "#common/FieldValue.js";

interface ValueTest {
    test: FieldValue;
    ok: boolean;
}

type NameResolver = (name: string) => unknown;

const TEST_CONSTRAINTS: [
    text: string,
    ast: Constraint.Ast,
    expectedText?: string,
    valueTests?: ValueTest[],
    resolver?: NameResolver,
][] = [
    [
        "0",
        { value: 0 },
        undefined,
        [
            { test: 0, ok: true },
            { test: 1, ok: false },
        ],
    ],
    ["desc", { desc: true }],
    [
        "4",
        { value: 4 },
        undefined,
        [
            { test: 4, ok: true },
            { test: 3, ok: false },
        ],
    ],
    [
        "-4",
        { value: -4 },
        undefined,
        [
            { test: -4, ok: true },
            { test: 4, ok: false },
        ],
    ],
    ["+4", { value: 4 }, "4"],
    ["4%", { value: { type: "percent", value: 4 } }],
    ["4°C", { value: { type: "celsius", value: 4 } }],
    ["3.141592", { value: 3.141592 }],
    [
        "min 4",
        { min: 4 },
        undefined,
        [
            { test: 5, ok: true },
            { test: 4, ok: true },
            { test: 3, ok: false },
        ],
    ],
    [
        "max 4",
        { max: 4 },
        undefined,
        [
            { test: 3, ok: true },
            { test: 4, ok: true },
            { test: 5, ok: false },
        ],
    ],
    [
        "4 to 44",
        { min: 4, max: 44 },
        undefined,
        [
            { test: 3, ok: false },
            { test: 4, ok: true },
            { test: 24, ok: true },
            { test: 44, ok: true },
            { test: 45, ok: false },
        ],
    ],
    ["0x4 to 0x44", { min: 4, max: 68 }, "4 to 68"],
    ["0xff to 0xffff", { min: 255, max: 65535 }, "255 to 65535"],
    ["4[44]", { value: 4, entry: { value: 44 } }],
    ["4{44}", { value: 4, cpMax: 44 }],
    ["4, 44", { parts: [{ value: 4 }, { value: 44 }] }],
    ["in foo", { in: { type: "reference", name: "foo" } }],
    ["-2.5°C to 2.5°C", { min: { type: "celsius", value: -2.5 }, max: { type: "celsius", value: 2.5 } }],
    ["max 0b1", { max: 1 }, "max 1"],
    ["max 0b00111111", { max: 63 }, "max 63"],
    [
        "0 to NumberOfPositions-1",
        { min: 0, max: { type: "-", lhs: { type: "reference", name: "numberOfPositions" }, rhs: 1 } },
        "0 to numberOfPositions - 1",
    ],
    [
        "4[44, 444], 5[max 55, min 555]",
        {
            parts: [
                {
                    value: 4,
                    entry: {
                        parts: [{ value: 44 }, { value: 444 }],
                    },
                },
                {
                    value: 5,
                    entry: {
                        parts: [{ max: 55 }, { min: 555 }],
                    },
                },
            ],
        },
    ],
    [
        "foo - 2",
        {
            value: {
                type: "-",
                lhs: {
                    type: "reference",
                    name: "foo",
                },
                rhs: 2,
            },
        },
    ],
    [
        "4 to foo + 2",
        {
            min: 4,

            max: {
                type: "+",
                lhs: {
                    type: "reference",
                    name: "foo",
                },
                rhs: 2,
            },
        },
    ],
    [
        "2 + 3 * 4",
        {
            value: {
                type: "+",
                lhs: 2,
                rhs: {
                    type: "*",
                    lhs: 3,
                    rhs: 4,
                },
            },
        },
        "2 + (3 * 4)",
    ],
    [
        "foo - 2 + 3",
        {
            value: {
                type: "+",
                lhs: {
                    type: "-",
                    lhs: {
                        type: "reference",
                        name: "foo",
                    },
                    rhs: 2,
                },
                rhs: 3,
            },
        },
        "(foo - 2) + 3",
    ],
    [
        "min maxOf(holdTimeMin, 10)",
        {
            min: {
                type: "maxOf",

                args: [
                    {
                        type: "reference",
                        name: "holdTimeMin",
                    },

                    10,
                ],
            },
        },
    ],
    [
        "2^10",
        {
            value: {
                type: "^",
                lhs: 2,
                rhs: 10,
            },
        },
        undefined,
        [
            { test: 1024, ok: true },
            { test: 1024n, ok: true },
            { test: 1023, ok: false },
        ],
    ],
    [
        "2^62",
        {
            value: {
                type: "^",
                lhs: 2,
                rhs: 62,
            },
        },
        undefined,
        [
            { test: 2 ** 62, ok: true },
            { test: 2n ** 62n, ok: true },
            { test: 0, ok: false },
        ],
    ],
    [
        "-2^62 to 2^62",
        {
            min: {
                type: "^",
                lhs: -2,
                rhs: 62,
            },
            max: {
                type: "^",
                lhs: 2,
                rhs: 62,
            },
        },
        undefined,
        [
            { test: 0, ok: true },
            { test: Number.MIN_SAFE_INTEGER, ok: true },
            { test: Number.MAX_SAFE_INTEGER, ok: true },
            { test: -(2 ** 62), ok: true },
            { test: 2 ** 62, ok: true },
            { test: -(2n ** 62n), ok: true },
            { test: 2n ** 62n, ok: true },
            { test: -(2n ** 62n) - 1n, ok: false },
            { test: 2n ** 62n + 1n, ok: false },
        ],
    ],
    [
        "-2^53 to 2^53",
        {
            min: {
                type: "^",
                lhs: -2,
                rhs: 53,
            },
            max: {
                type: "^",
                lhs: 2,
                rhs: 53,
            },
        },
        undefined,
        [
            { test: 0, ok: true },
            { test: Number.MIN_SAFE_INTEGER, ok: true },
            { test: Number.MAX_SAFE_INTEGER, ok: true },
            { test: -(2n ** 53n), ok: true },
            { test: 2n ** 53n, ok: true },
            { test: -(2n ** 53n) - 1n, ok: false },
            { test: 2n ** 53n + 1n, ok: false },
        ],
    ],
    [
        "0 to 2^62",
        {
            min: 0,
            max: {
                type: "^",
                lhs: 2,
                rhs: 62,
            },
        },
        undefined,
        [
            { test: 0, ok: true },
            { test: 2n ** 62n, ok: true },
            { test: -1, ok: false },
            { test: 2n ** 62n + 1n, ok: false },
        ],
    ],
    [
        "min (2^62) + 1",
        {
            min: {
                type: "+",
                lhs: {
                    type: "^",
                    lhs: 2,
                    rhs: 62,
                },
                rhs: 1,
            },
        },
        "min (2^62) + 1",
        [
            { test: 2n ** 62n, ok: false },
            { test: 2n ** 62n + 1n, ok: true },
            { test: 2n ** 62n + 2n, ok: true },
        ],
    ],
    [
        "0 to segmentDuration / 2",
        {
            min: 0,
            max: {
                type: "/",
                lhs: {
                    type: "reference",
                    name: "segmentDuration",
                },
                rhs: 2,
            },
        },
    ],
    [
        "-1 * panMax to panMax",
        {
            min: {
                type: "*",
                lhs: -1,
                rhs: {
                    type: "reference",
                    name: "panMax",
                },
            },
            max: {
                type: "reference",
                name: "panMax",
            },
        },
    ],
    [
        "max (2^62) - 1",
        {
            max: {
                type: "-",
                lhs: {
                    type: "^",
                    lhs: 2,
                    rhs: 62,
                },
                rhs: 1,
            },
        },
        "max (2^62) - 1",
        [
            { test: 0, ok: true },
            { test: 2n ** 62n - 1n, ok: true },
            { test: 2n ** 62n, ok: false },
        ],
    ],
    [
        "2 * 3 ^ 4",
        {
            value: {
                type: "*",
                lhs: 2,
                rhs: {
                    type: "^",
                    lhs: 3,
                    rhs: 4,
                },
            },
        },
        "2 * (3^4)",
    ],
    [
        "holdTimeLimits.holdTimeMin to holdTimeLimits.holdTimeMax",
        {
            min: {
                type: ".",

                lhs: {
                    type: "reference",
                    name: "holdTimeLimits",
                },
                rhs: {
                    type: "reference",
                    name: "holdTimeMin",
                },
            },

            max: {
                type: ".",

                lhs: {
                    type: "reference",
                    name: "holdTimeLimits",
                },
                rhs: {
                    type: "reference",
                    name: "holdTimeMax",
                },
            },
        },
        undefined,
        [
            { test: 9, ok: false },
            { test: 10, ok: true },
            { test: 50, ok: true },
            { test: 100, ok: true },
            { test: 101, ok: false },
            { test: 0, ok: false },
            { test: 65535, ok: false },
        ],
        name => (name === "holdTimeLimits" ? { holdTimeMin: 10, holdTimeMax: 100 } : undefined),
    ],
    [
        "soilMoistureMeasurementLimits.minMeasuredValue to soilMoistureMeasurementLimits.maxMeasuredValue",
        {
            min: {
                type: ".",
                lhs: { type: "reference", name: "soilMoistureMeasurementLimits" },
                rhs: { type: "reference", name: "minMeasuredValue" },
            },

            max: {
                type: ".",
                lhs: { type: "reference", name: "soilMoistureMeasurementLimits" },
                rhs: { type: "reference", name: "maxMeasuredValue" },
            },
        },
        undefined,
        [
            { test: 19, ok: false },
            { test: 20, ok: true },
            { test: 80, ok: true },
            { test: 81, ok: false },
            { test: 255, ok: false },
        ],
        name => (name === "soilMoistureMeasurementLimits" ? { minMeasuredValue: 20, maxMeasuredValue: 80 } : undefined),
    ],
];

describe("Constraint", () => {
    TEST_CONSTRAINTS.forEach(([text, ast, expectedText, valueTests, resolver]) => {
        describe(text, () => {
            it("parses", () => {
                expect(new Constraint(text)).deep.equal(new Constraint({ ...ast, definition: text }));
            });

            it("serializes", () => {
                expect(new Constraint(ast).toString()).deep.equal(expectedText ?? text);
            });

            if (valueTests) {
                const constraint = new Constraint(text);

                for (const vt of valueTests) {
                    const label = typeof vt.test === "bigint" ? `${vt.test}n` : `${vt.test}`;
                    it(`${vt.ok ? "accepts" : "rejects"} ${label}`, () => {
                        expect(constraint.test(vt.test, resolver)).equal(vt.ok);
                    });
                }
            }
        });
    });

    describe("a bare word", () => {
        it("states a name, including one the specification's tables use outside the constraint language", () => {
            for (const [definition, name] of [
                ["anyValue", "anyValue"],
                ["any", "any"],
                ["MS", "ms"],
            ]) {
                const constraint = new Constraint(definition);

                expect(constraint.isEmpty, definition).false;
                expect(constraint.value, definition).deep.equals({ type: "reference", name });
            }
        });
    });

    describe("constantOf", () => {
        it("computes an expression of numbers", () => {
            expect(Constraint.constantOf(new Constraint("max 2^62").max)).equal(4611686018427387904n);
            expect(Constraint.constantOf(new Constraint("min -2^62").min)).equal(-4611686018427387904n);
            expect(Constraint.constantOf(new Constraint("max (2^62) - 1").max)).equal(4611686018427387903n);
            expect(Constraint.constantOf(new Constraint("max minOf(3, 2)").max)).equal(2);
        });

        it("computes nothing from a name", () => {
            expect(Constraint.constantOf(new Constraint("max Limit - 1").max)).equal(undefined);
            expect(Constraint.constantOf(new Constraint("max minOf(Limit, 2)").max)).equal(undefined);
        });

        it("computes nothing from a unit", () => {
            expect(Constraint.constantOf(new Constraint("max 100% - 1%").max)).equal(undefined);
        });

        it("computes nothing that is no number", () => {
            expect(Constraint.constantOf(new Constraint("max 1 / 0").max)).equal(undefined);
            expect(Constraint.constantOf(new Constraint("max 0^-1").max)).equal(undefined);
        });

        it("compares a bigint with a number in a function", () => {
            expect(Constraint.constantOf(new Constraint("max maxOf(2^62, 2)").max)).equal(4611686018427387904n);
            expect(Constraint.constantOf(new Constraint("max minOf(2^62, 2)").max)).equal(2);
        });

        it("multiplies a bigint", () => {
            expect(Constraint.constantOf(new Constraint("max 2^62 * 2").max)).equal(9223372036854775808n);
        });

        it("computes a fractional power beyond the safe integers as a number", () => {
            expect(typeof Constraint.constantOf(new Constraint("max 1.5^100").max)).equal("number");
        });

        it("leaves a number as stated", () => {
            expect(Constraint.constantOf(new Constraint("max 5").max)).equal(undefined);
        });
    });

    describe("a bound wider than a number states exactly", () => {
        it("keeps the magnitude of a decimal bound", () => {
            const constraint = new Constraint("0 to 18446744073709551615");

            expect(constraint.min).equal(0);
            expect(constraint.max).equal(18446744073709551615n);
        });

        it("keeps the magnitude of a hexadecimal bound", () => {
            expect(new Constraint("max 0xFFFFFFFFFFFFFFFF").max).equal(18446744073709551615n);
        });

        it("keeps the magnitude of a negative bound", () => {
            const constraint = new Constraint("-9223372036854775808 to 9223372036854775807");

            expect(constraint.min).equal(-9223372036854775808n);
            expect(constraint.max).equal(9223372036854775807n);
        });

        // A code point count is bounded by what a message carries, so it states itself as a number
        it("states a code point maximum as a number", () => {
            expect(new Constraint("max 128{18446744073709551615}").cpMax).equal(18446744073709552000);
        });

        // A bound a number states exactly stays a number, so a reader sees the shape it always did
        it("states a narrower bound as a number", () => {
            const constraint = new Constraint("-128 to 255");

            expect(constraint.min).equal(-128);
            expect(constraint.max).equal(255);
            expect(new Constraint(`max ${Number.MAX_SAFE_INTEGER}`).max).equal(Number.MAX_SAFE_INTEGER);
        });

        // Runtime validation judges a value against the bound this states, so the magnitude has to survive to here
        it("judges a value against a bound only a bigint states", () => {
            const constraint = new Constraint("0 to 18446744073709551614");

            expect(constraint.test(18446744073709551614n)).true;
            expect(constraint.test(18446744073709551615n)).false;
        });

        // The number rounds to an integer and the integer is not the value, so neither form states what was written
        it("reports a fraction of a magnitude no number holds", () => {
            expect(new Constraint("max 18446744073709551614.5").errors?.map(error => error.code)).contains(
                "INVALID_NUMBER",
            );
            expect(new Constraint("max 18446744073709551614.0").errors).equal(undefined);
            expect(new Constraint("max 12.5").errors).equal(undefined);
        });

        it("survives serialization", () => {
            const constraint = new Constraint("0 to 18446744073709551615");

            expect(`${constraint}`).equal("0 to 18446744073709551615");
            expect(new Constraint(`${constraint}`).max).equal(18446744073709551615n);
        });
    });

    describe("a number the syntax does not state", () => {
        // The bound reads as the digits before the word, which is why the parser must report the rest of it
        it("reports a word following a number", () => {
            expect(new Constraint("max 1e300").errors?.map(error => error.code)).contains(
                "UNEXPECTED_CONSTRAINT_TOKEN",
            );
        });

        it("accepts the suffixes the syntax does state", () => {
            for (const text of ["max 100", "0 to 12.7°C", "min 0.01%", "max 0x1F", "max 2^62", "max 4[max 10]"]) {
                expect(new Constraint(text).errors, text).equal(undefined);
            }
        });
    });

    describe("reference to a field named like a keyword", () => {
        it("survives serialization", () => {
            const constraint = new Constraint("Min to 100.00%");
            expect(`${constraint}`).equal("Min to 100%");
            expect(constraint.errors).equal(undefined);

            const reparsed = new Constraint(`${constraint}`);
            expect(`${reparsed}`).equal("Min to 100%");
            expect(reparsed.errors).equal(undefined);
        });

        it("remains distinct from the keyword", () => {
            expect(`${new Constraint("min 1")}`).equal("min 1");
        });
    });

    describe("the names it states", () => {
        it("states the segments of a member access as one path", () => {
            expect(Constraint.referencesOf(new Constraint("min A.B"))).deep.equals([
                { path: ["a", "b"], position: "bound" },
            ]);
        });

        it("states the operand of a membership set as one naming an element", () => {
            expect(Constraint.referencesOf(new Constraint("in Supported"))).deep.equals([
                { path: ["supported"], position: "set" },
            ]);
        });

        // An access no evaluation can take states no name: the access itself is what is reported
        it("states no name an access to a computed value holds", () => {
            expect(Constraint.referencesOf(new Constraint("min minOf(A, B).C"))).deep.equals([]);
            expect(Constraint.referencesOf(new Constraint("min A.minOf(B, C)"))).deep.equals([]);
        });

        it("reports an access to a computed value as unevaluable", () => {
            expect(Constraint.hasUnevaluableAccess(new Constraint("min minOf(A, B).C"))).true;
            expect(Constraint.hasUnevaluableAccess(new Constraint("min A.minOf(B, C)"))).true;
        });

        // An access takes one member of one element; the specification defines no member of a member
        it("reports a nested access as unevaluable", () => {
            expect(Constraint.hasUnevaluableAccess(new Constraint("min A.B.C"))).true;
            expect(Constraint.hasUnevaluableAccess(new Constraint("min A.(B.C)"))).true;
        });

        it("reports a complete access as evaluable", () => {
            expect(Constraint.hasUnevaluableAccess(new Constraint("min A.B"))).false;
            expect(Constraint.hasUnevaluableAccess(new Constraint("min minOf(A, B)"))).false;
        });

        it("states a name each member of a membership set holds", () => {
            expect(Constraint.referencesOf(new Constraint("0, 1, Add"))).deep.equals([
                { path: ["add"], position: "bound" },
            ]);
        });

        // The entry constraint bounds the entries, so its names belong to the type of the entry.  The alternative
        // states one of its own, which does not
        it("states no name an entry bound of an alternative holds", () => {
            expect(Constraint.referencesOf(new Constraint("Foo to 4[min Alpha], 8 to 9[max Beta]"))).deep.equals([
                { path: ["foo"], position: "bound" },
            ]);
        });
    });
});
