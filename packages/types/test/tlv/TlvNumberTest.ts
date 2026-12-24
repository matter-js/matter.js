/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ValidationError } from "#common/ValidationError.js";
import { TlvAny } from "#tlv/TlvAny.js";
import { ArraySchema } from "#tlv/TlvArray.js";
import {
    MATTER_EPOCH_OFFSET_S,
    MATTER_EPOCH_OFFSET_US,
    TlvDouble,
    TlvEpochS,
    TlvEpochUs,
    TlvFloat,
    TlvInt64,
    TlvInt8,
    type TlvNumberSchema,
    type TlvNumericSchema,
    TlvUInt32,
    TlvUInt64,
    TlvUInt8,
} from "#tlv/TlvNumber.js";
import { TlvByteArrayReader, type TlvSchema } from "#tlv/TlvSchema.js";
import { Bytes, ImplementationError } from "@matter/general";

type CodecVectorNumber<I, E> = {
    [valueDescription: string]: { schema: TlvNumberSchema; encoded: I; decoded: E };
};
type CodecVectorNumeric<I, E> = {
    [valueDescription: string]: { schema: TlvNumericSchema<number | bigint>; encoded: I; decoded: E };
};
type TestVector<I, E> = { [testName: string]: { input: I; out: E } };

const codecVectorNumeric: CodecVectorNumeric<string, number | bigint> = {
    "an 1 byte signed int": { schema: TlvInt64, decoded: -1, encoded: "00ff" },
    "a 2 bytes signed int": { schema: TlvInt64, decoded: 0x0100, encoded: "010001" },
    "a 4 bytes signed int": { schema: TlvInt64, decoded: 0x01000000, encoded: "0200000001" },
    "a 8 bytes signed int": { schema: TlvInt64, decoded: BigInt(0x01000000000000), encoded: "030000000000000100" },
    "an 1 byte unsigned int": { schema: TlvUInt64, decoded: 1, encoded: "0401" },
    "a 2 bytes unsigned int": { schema: TlvUInt64, decoded: 0x0100, encoded: "050001" },
    "a 4 bytes unsigned int": { schema: TlvUInt64, decoded: 0x01000000, encoded: "0600000001" },
    "a 8 bytes unsigned int": { schema: TlvUInt64, decoded: BigInt(0x01000000000000), encoded: "070000000000000100" },
};

const codecVectorNumber: CodecVectorNumber<string, number> = {
    "a float": { schema: TlvFloat, decoded: 6546.25390625, encoded: "0a0892cc45" },
    "a double": { schema: TlvDouble, decoded: 6546.254, encoded: "0b2fdd24064192b940" },
};

const validateTestVector: TestVector<number, boolean> = {
    "validates a value between min and max": { input: 6, out: false },
    "throws an error if the value is too low": { input: 1, out: true },
    "throws an error if the value is too high": { input: 12, out: true },
};

describe("TlvNumber", () => {
    describe("encode", () => {
        for (const valueDescription in codecVectorNumber) {
            const { schema, encoded, decoded } = codecVectorNumber[valueDescription];
            it(`encodes ${valueDescription}`, () => {
                expect(Bytes.toHex(schema.encode(decoded))).equal(encoded);
            });
        }
        for (const valueDescription in codecVectorNumeric) {
            const { schema, encoded, decoded } = codecVectorNumeric[valueDescription];
            it(`encodes ${valueDescription}`, () => {
                expect(Bytes.toHex(schema.encode(decoded))).equal(encoded);
            });
        }
    });

    describe("calculate byte length", () => {
        for (const valueDescription in codecVectorNumber) {
            const { schema, encoded, decoded } = codecVectorNumber[valueDescription];
            it(`calculate byte length ${valueDescription}`, () => {
                const tlvEncoded = schema.encodeTlv(decoded);
                expect(TlvAny.getEncodedByteLength(tlvEncoded)).equal(encoded.length / 2);
            });
        }
        for (const valueDescription in codecVectorNumeric) {
            const { schema, encoded, decoded } = codecVectorNumeric[valueDescription];
            it(`calculate byte length ${valueDescription}`, () => {
                const tlvEncoded = schema.encodeTlv(decoded);
                expect(TlvAny.getEncodedByteLength(tlvEncoded)).equal(encoded.length / 2);
            });
        }
    });

    describe("decode", () => {
        for (const valueDescription in codecVectorNumber) {
            const { schema, encoded, decoded } = codecVectorNumber[valueDescription];
            it(`decodes ${valueDescription}`, () => {
                expect(schema.decode(Bytes.fromHex(encoded))).equal(decoded);
            });
        }
        for (const valueDescription in codecVectorNumeric) {
            const { schema, encoded, decoded } = codecVectorNumeric[valueDescription];
            it(`decodes ${valueDescription}`, () => {
                expect(schema.decode(Bytes.fromHex(encoded))).equal(decoded);
            });
        }
    });

    describe("decode", () => {
        it("decodes a 8 bytes small value as a number", () => {
            expect(TlvUInt32.decode(Bytes.fromHex("070100000000000000"))).equal(1);
        });
    });

    describe("validate bound ranges", () => {
        const BoundedUint = TlvUInt32.bound({ min: 5, max: 10 });

        for (const testName in validateTestVector) {
            const { input, out: throwException } = validateTestVector[testName];
            it(testName, () => {
                const test = () => BoundedUint.validate(input);
                if (throwException) {
                    expect(test).throw();
                } else {
                    expect(test).not.throw();
                }
            });
        }
    });

    describe("bound", () => {
        it("states the same schema for the same bound", () => {
            expect(TlvUInt64.bound({ max: 100n })).equals(TlvUInt64.bound({ max: 100n }));
            expect(TlvUInt32.bound({ max: 100 })).equals(TlvUInt32.bound({ max: 100 }));
        });

        it("refuses a bound a number states only approximately", () => {
            // Rounds down to 2^63, which would admit a value above the maximum the caller stated
            expect(() => TlvUInt64.bound({ max: Number(9223372036854775807n) })).throws(
                ImplementationError,
                /must be a bigint/,
            );

            // Rounds up past the type, so the bound would be clamped away and constrain nothing
            expect(() => TlvUInt64.bound({ max: Number(18446744073709551614n) })).throws(ImplementationError);
            expect(() => TlvInt64.bound({ min: Number(-9223372036854775807n) })).throws(ImplementationError);
        });

        it("accepts a bound a number states exactly", () => {
            expect(() => TlvUInt64.bound({ max: 100 })).not.throws();
            expect(() => TlvUInt64.bound({ max: 18446744073709551614n })).not.throws();
            expect(() => TlvUInt32.bound({ max: 4294967295 })).not.throws();
        });

        it("keeps the base type of the schema it bounds", () => {
            const bounded = TlvUInt64.bound({ max: 100n });

            expect(bounded.baseTypeMin).equals(TlvUInt64.baseTypeMin);
            expect(bounded.baseTypeMax).equals(TlvUInt64.baseTypeMax);
            expect(bounded.max).equals(100n);
        });

        it("states the datatype of a bounded 64 bit schema", () => {
            expect(TlvUInt64.bound({ max: 100n }).element).deep.equals({
                type: "uint64",
                constraint: { max: 100n },
            });
        });
    });

    describe("validate", () => {
        it("throws an error if the value is not a number", () => {
            expect(() => TlvUInt32.validate("a" as any)).throw(ValidationError, "Expected number, got string.");
        });

        it("throws an error if the value is not a bigint", () => {
            expect(() => TlvUInt64.validate("a" as any)).throw(ValidationError, "Expected number, got string.");
        });

        it("throws an error if the value is not a bigint", () => {
            expect(() => TlvUInt32.validate(BigInt(12345678790) as any)).throw(
                ValidationError,
                "Expected number, got bigint.",
            );
        });

        it("does not throw an error if the value is a number", () => {
            expect(TlvUInt64.validate(12345)).undefined;
        });

        it("does not throw an error if the value is a bigint", () => {
            expect(TlvUInt64.validate(BigInt(12345678790))).undefined;
        });
    });

    describe("Epoch types test", () => {
        it("encodes an TlvEpochS and validates that it is converted correctly", () => {
            const now = Math.floor(MockTime.nowMs / 1000);
            const encodedNow = TlvEpochS.encode(now);

            const decodedAsUInt32 = TlvUInt32.decode(encodedNow);
            expect(decodedAsUInt32).equal(now - MATTER_EPOCH_OFFSET_S);

            const decodedEpochS = TlvEpochS.decode(encodedNow);
            expect(decodedEpochS).equal(now);
        });

        it("Throws when self-converting EpochS values", () => {
            const now = Math.floor(MockTime.nowMs / 1000);
            expect(() => TlvEpochS.encode(now - MATTER_EPOCH_OFFSET_S)).throw(
                "Do not convert Epoch-values yourself, use TlvEpochS directly with unix epoch values.",
            );
        });

        it("encodes an TlvEpochUs and validates that it is converted correctly", () => {
            const nowUs = BigInt(MockTime.nowMs * 1_000);
            const encodedNowUs = TlvEpochUs.encode(nowUs);

            const decodedAsUInt64 = TlvUInt64.decode(encodedNowUs);
            expect(decodedAsUInt64).equal(nowUs - MATTER_EPOCH_OFFSET_US);

            const decodedEpochUs = TlvEpochUs.decode(encodedNowUs);
            expect(decodedEpochUs).equal(nowUs);
        });

        it("Throws when self-converting EpochUs values", () => {
            const nowUs = BigInt(MockTime.nowMs * 1_000);
            expect(() => TlvEpochUs.encode(nowUs - MATTER_EPOCH_OFFSET_US)).throw(
                "Do not convert Epoch-values yourself, use TlvEpochUs directly with unix epoch values.",
            );
        });
    });

    describe("relaxNumberTypeChecks", () => {
        function decode(schema: TlvSchema<any>, hex: string, relaxNumberTypeChecks = false) {
            return schema.decodeTlvInternal(new TlvByteArrayReader(Bytes.fromHex(hex), { relaxNumberTypeChecks }))
                .value;
        }

        it("accepts a signed-encoded positive value for an unsigned schema when relaxed", () => {
            expect(decode(TlvUInt8, "0005", true)).equal(5);
        });

        it("rejects a signed-encoded value for an unsigned schema by default", () => {
            expect(() => decode(TlvUInt8, "0005")).throw("Unexpected type 0, was expecting 4.");
        });

        it("rejects a signed-encoded negative value for an unsigned schema even when relaxed", () => {
            expect(() => decode(TlvUInt8, "00ff", true)).throw(ValidationError);
        });

        it("accepts an unsigned-encoded in-range value for a signed schema when relaxed", () => {
            expect(decode(TlvInt8, "0405", true)).equal(5);
        });

        it("rejects an unsigned-encoded out-of-range value for a signed schema even when relaxed", () => {
            expect(() => decode(TlvInt8, "04c8", true)).throw(ValidationError);
        });

        it("rejects a float-encoded value for an integer schema even when relaxed", () => {
            expect(() => decode(TlvUInt8, "0a0892cc45", true)).throw("Unexpected type 10, was expecting 4.");
        });

        it("accepts a signed-encoded enum value when relaxed", () => {
            expect(decode(TlvUInt32, "0005", true)).equal(5);
        });

        it("threads relax options through chunked array element decode", () => {
            const arr = new ArraySchema(TlvUInt8);
            const chunks = () => [
                { listIndex: undefined, element: arr.encodeTlv([]) },
                { listIndex: null, element: TlvInt8.encodeTlv(5) },
            ];
            expect(() => arr.decodeFromChunkedArray(chunks())).throw("Unexpected type 0, was expecting 4.");
            expect(arr.decodeFromChunkedArray(chunks(), undefined, { relaxNumberTypeChecks: true })).deep.equal([5]);
        });
    });
});
