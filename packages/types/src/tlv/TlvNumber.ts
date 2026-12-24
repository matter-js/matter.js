/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    Days,
    FLOAT32_MAX,
    FLOAT32_MIN,
    FLOAT64_MAX,
    FLOAT64_MIN,
    INT16_MAX,
    INT16_MIN,
    INT32_MAX,
    INT32_MIN,
    INT64_MAX,
    INT64_MIN,
    INT8_MAX,
    INT8_MIN,
    ImplementationError,
    Logger,
    Seconds,
    UINT16_MAX,
    UINT24_MAX,
    UINT32_MAX,
    UINT64_MAX,
    UINT8_MAX,
    UnexpectedDataError,
    maxValue,
    minValue,
} from "@matter/general";
import type { Constraint } from "@matter/model";
import { ValidationDatatypeMismatchError, ValidationOutOfBoundsError } from "../common/ValidationError.js";
import { type BitSchema, BitmapSchema, type TypeFromPartialBitSchema } from "../schema/BitmapSchema.js";
import type { Schema } from "../schema/Schema.js";
import { TlvCodec, TlvLength, type TlvTag, TlvType, type TlvTypeLength } from "./TlvCodec.js";
import { type TlvReader, TlvSchema, type TlvWriter } from "./TlvSchema.js";
import { TlvWrapper } from "./TlvWrapper.js";

const logger = Logger.get("TlvCodec");

const isIntegerType = (type: TlvType) => type === TlvType.SignedInt || type === TlvType.UnsignedInt;

const numericTypeByMax = new Map<number | bigint, string>([
    [UINT8_MAX, "uint8"],
    [UINT16_MAX, "uint16"],
    [UINT24_MAX, "uint24"],
    [UINT32_MAX, "uint32"],
    [UINT64_MAX, "uint64"],
    [INT8_MAX, "int8"],
    [INT16_MAX, "int16"],
    [INT32_MAX, "int32"],
    [INT64_MAX, "int64"],
    [FLOAT32_MAX, "single"],
    [FLOAT64_MAX, "double"],
]);

const boundCache = new WeakMap<TlvNumericSchema<any>, Map<string, TlvNumericSchema<any>>>();

/**
 * Schema to encode an unsigned integer in TLV.
 *
 * @see {@link MatterSpecification.v161.Core} § A.11.1
 */
export class TlvNumericSchema<T extends bigint | number> extends TlvSchema<T> {
    #min?: T;
    #max?: T;

    constructor(
        readonly type: TlvType.UnsignedInt | TlvType.SignedInt | TlvType.Float,
        protected readonly lengthProvider: (value: T) => TlvLength,
        readonly baseTypeMin: T,
        readonly baseTypeMax: T,
        min?: T,
        max?: T,
    ) {
        super();
        if (min !== undefined && min > baseTypeMin) {
            this.#min = min;
        }
        if (max !== undefined && max < baseTypeMax) {
            this.#max = max;
        }
    }

    get min() {
        return this.#min ?? this.baseTypeMin;
    }

    get max() {
        return this.#max ?? this.baseTypeMax;
    }

    /** @deprecated Part of old ClusterType() compat layer.  Scheduled for removal in 0.19. */
    override get element(): TlvSchema.Element | undefined {
        const typeName = numericTypeByMax.get(this.baseTypeMax);
        if (typeName === undefined) {
            return undefined;
        }

        const result: TlvSchema.Element = { type: typeName };

        const constraint: Constraint.Ast = {};
        if (this.min !== this.baseTypeMin) {
            constraint.min = this.min;
        }
        if (this.max !== this.baseTypeMax) {
            constraint.max = this.max;
        }
        if (constraint.min !== undefined || constraint.max !== undefined) {
            result.constraint = constraint;
        }

        return result;
    }

    override encodeTlvInternal(writer: TlvWriter, value: T, tag?: TlvTag): void {
        const typeLength = { type: this.type, length: this.lengthProvider(value) } as TlvTypeLength;
        writer.writeTag(typeLength, tag);
        writer.writePrimitive(typeLength, value);
    }

    override decodeTlvInternalValue(reader: TlvReader, typeLength: TlvTypeLength): T {
        if (typeLength.type !== this.type) {
            if (
                !reader.options?.relaxNumberTypeChecks ||
                !isIntegerType(this.type) ||
                !isIntegerType(typeLength.type)
            ) {
                throw new UnexpectedDataError(`Unexpected type ${typeLength.type}, was expecting ${this.type}.`);
            }
            // Tolerate signed/unsigned mismatch from non-compliant devices; the boundary check below rejects values
            // that do not fit the schema (e.g. a negative value for an unsigned field).
            const value = reader.readPrimitive<TlvTypeLength, T>(typeLength);
            this.validateBoundaries(value);
            logger.info(
                `Relaxed integer decode: accepted ${TlvType[typeLength.type]} for ${TlvType[this.type]} schema (value ${value}). Still non-compliant, report to vendor.`,
            );
            return value;
        }
        return reader.readPrimitive(typeLength);
    }

    override validate(value: T): void {
        if (typeof value !== "number" && typeof value !== "bigint")
            throw new ValidationDatatypeMismatchError(`Expected number, got ${typeof value}.`);
        this.validateBoundaries(value);
    }

    validateBoundaries(value: T): void {
        if (this.min !== undefined && value < this.min)
            throw new ValidationOutOfBoundsError(`Invalid value: ${value} is below the minimum, ${this.min}.`);
        if (this.max !== undefined && value > this.max)
            throw new ValidationOutOfBoundsError(`Invalid value: ${value} is above the maximum, ${this.max}.`);
    }

    /** Restrict value range. */
    bound({ min, max }: NumericConstraints<T>): TlvNumericSchema<T> {
        this.#assertStatable(min);
        this.#assertStatable(max);

        const effectiveMin = maxValue(min, this.min) as T;
        const effectiveMax = minValue(max, this.max) as T;
        const key = `${effectiveMin}:${effectiveMax}`;

        let inner = boundCache.get(this);
        if (inner === undefined) {
            inner = new Map();
            boundCache.set(this, inner);
        }

        let result = inner.get(key) as TlvNumericSchema<T> | undefined;
        if (result === undefined) {
            result = this.constrain(effectiveMin, effectiveMax);
            inner.set(key, result);
        }
        return result;
    }

    /**
     * A bound a number states only approximately is not the bound the caller wrote.
     *
     * A 64 bit type holds magnitudes a number rounds, and rounding one silently moves the bound: 9223372036854775807
     * becomes 2^63, admitting a value above the stated maximum, and 18446744073709551614 rounds up past the type and
     * drops the bound entirely.  Such a bound must be stated as a bigint.
     */
    #assertStatable(bound: number | bigint | undefined) {
        if (typeof bound !== "number" || typeof this.baseTypeMax !== "bigint" || Number.isSafeInteger(bound)) {
            return;
        }

        throw new ImplementationError(
            `Bound ${bound} of ${TlvType[this.type]} states a magnitude no number holds exactly, so it must be a bigint`,
        );
    }

    /**
     * A schema of this type admitting only the given range.
     *
     * The base type of the result is the base type of this schema, not the range: a nullable type reserves its
     * sentinel from the base type, and a constrained value must not lose the type it is constrained within.
     */
    protected constrain(min: T, max: T): TlvNumericSchema<T> {
        return new TlvNumericSchema(this.type, this.lengthProvider, this.baseTypeMin, this.baseTypeMax, min, max);
    }
}

export type NumericConstraints<T extends number | bigint = number | bigint> = {
    min?: T;
    max?: T;
};

export class TlvNumberSchema extends TlvNumericSchema<number> {
    constructor(
        type: TlvType.UnsignedInt | TlvType.SignedInt | TlvType.Float,
        lengthProvider: (value: number) => TlvLength,
        baseTypeMin: number,
        baseTypeMax: number,
        min?: number,
        max?: number,
    ) {
        super(type, lengthProvider, baseTypeMin, baseTypeMax, min, max);
    }

    override decodeTlvInternalValue(reader: TlvReader, typeLength: TlvTypeLength) {
        const value = super.decodeTlvInternalValue(reader, typeLength);
        return typeof value === "bigint" ? Number(value) : value;
    }

    protected override constrain(min: number, max: number): TlvNumericSchema<number> {
        return new TlvNumberSchema(this.type, this.lengthProvider, this.baseTypeMin, this.baseTypeMax, min, max);
    }

    override validate(value: number): void {
        if (typeof value !== "number")
            throw new ValidationDatatypeMismatchError(`Expected number, got ${typeof value}.`);
        this.validateBoundaries(value);
    }
}

export const TlvLongNumberSchema = TlvNumericSchema<number | bigint>;

/** Unsigned integer TLV schema. */
export const TlvFloat = new TlvNumberSchema(TlvType.Float, _value => TlvLength.FourBytes, FLOAT32_MIN, FLOAT32_MAX);
export const TlvDouble = new TlvNumberSchema(TlvType.Float, _value => TlvLength.EightBytes, FLOAT64_MIN, FLOAT64_MAX);
export const TlvInt8 = new TlvNumberSchema(
    TlvType.SignedInt,
    value => TlvCodec.getIntTlvLength(value),
    INT8_MIN,
    INT8_MAX,
);
export const TlvInt16 = new TlvNumberSchema(
    TlvType.SignedInt,
    value => TlvCodec.getIntTlvLength(value),
    INT16_MIN,
    INT16_MAX,
);
export const TlvInt32 = new TlvNumberSchema(
    TlvType.SignedInt,
    value => TlvCodec.getIntTlvLength(value),
    INT32_MIN,
    INT32_MAX,
);
export const TlvInt64 = new TlvLongNumberSchema(
    TlvType.SignedInt,
    value => TlvCodec.getIntTlvLength(value),
    INT64_MIN,
    INT64_MAX,
);
export const TlvUInt8 = new TlvNumberSchema(
    TlvType.UnsignedInt,
    value => TlvCodec.getUIntTlvLength(value),
    0,
    UINT8_MAX,
);
export const TlvUInt16 = new TlvNumberSchema(
    TlvType.UnsignedInt,
    value => TlvCodec.getUIntTlvLength(value),
    0,
    UINT16_MAX,
);
export const TlvUInt24 = new TlvNumberSchema(
    TlvType.UnsignedInt,
    value => TlvCodec.getUIntTlvLength(value),
    0,
    UINT24_MAX,
);
export const TlvUInt32 = new TlvNumberSchema(
    TlvType.UnsignedInt,
    value => TlvCodec.getUIntTlvLength(value),
    0,
    UINT32_MAX,
);
export const TlvUInt64 = new TlvLongNumberSchema(
    TlvType.UnsignedInt,
    value => TlvCodec.getUIntTlvLength(value),
    0,
    UINT64_MAX,
);

// We use internally 32bit here - in fact encoding is done by real value length anyway
export const TlvEnum = <T>() => TlvUInt32 as TlvSchema<number> as TlvSchema<T>;

/**
 * TLV wrapper for a bitmap. Tracks the underlying numeric schema and the bit schema so a nullable
 * variant can reserve the most-significant bit per spec.
 */
export class BitmapWrapper<D> extends TlvWrapper<D, number> {
    constructor(
        readonly numericSchema: TlvNumericSchema<number>,
        private readonly bitmapSchema: Schema<D, number>,
    ) {
        super(
            numericSchema,
            bitmapData => bitmapSchema.encode(bitmapData),
            value => bitmapSchema.decode(value),
        );
    }

    /**
     * Returns a variant that reserves the most-significant bit (it encodes NULL for nullable
     * bitmaps, shrinking the usable range).
     *
     * @see {@link MatterSpecification.v161.Core} § 7.19.1.2
     */
    withReservedMsb(): BitmapWrapper<D> {
        const { baseTypeMax } = this.numericSchema;
        return new BitmapWrapper(this.numericSchema.bound({ max: Math.floor(baseTypeMax / 2) }), this.bitmapSchema);
    }
}

export const TlvBitmap = <T extends BitSchema>(underlyingSchema: TlvNumberSchema, bitSchema: T) => {
    // BitmapSchema supports encoding partial bit schemas but specifies its
    // type as TypeFromBitSchema.  Changing to TypeFromPartialBitSchema there
    // probably the right thing to do but this would force us to treat all
    // decoded values as potentially having missing fields.
    //
    // Best would probably be to support different types on decode and encode.
    // In the meantime though we can just cast here as this utility function is
    // only used in places where we want to support partial bitmaps.
    const bitmapSchema = BitmapSchema(bitSchema) as Schema<TypeFromPartialBitSchema<T>, number>;

    return new BitmapWrapper(underlyingSchema, bitmapSchema);
};

// Relative Number types
export const TlvPercent = TlvUInt8.bound({ max: 100 });
export const TlvPercent100ths = TlvUInt16.bound({ max: 10000 });

// Time Number types
export const TlvPosixMs = TlvUInt64;
export const TlvSysTimeUs = TlvUInt64;
export const TlvSysTimeMS = TlvUInt64;

/** Milliseconds from Unix epoch (1970-01-01) to Matter epoch (2000-01-01) */
export const MATTER_EPOCH_OFFSET = Days(10_957);

/** Seconds from Unix epoch (1970-01-01) to Matter epoch (2000-01-01) */
export const MATTER_EPOCH_OFFSET_S = Seconds.of(MATTER_EPOCH_OFFSET);

/** Microseconds from Unix epoch (1970-01-01) to Matter epoch (2000-01-01) */
export const MATTER_EPOCH_OFFSET_US = BigInt(MATTER_EPOCH_OFFSET * 1_000);

/**
 * TLV Schema for Epoch time in seconds since Matter epoch (2000-01-01). You can just use the normal unix epoch
 * time (since 1970-01-01) number and it will be converted automatically.
 */
export const TlvEpochS = new TlvWrapper<number, number>(
    new TlvNumberSchema(
        TlvType.UnsignedInt,
        value => TlvCodec.getUIntTlvLength(value),
        0, // too low values will be caught in the wrapper
        UINT32_MAX + MATTER_EPOCH_OFFSET_S,
    ),
    unixEpoch => {
        const value = unixEpoch - MATTER_EPOCH_OFFSET_S;
        if (value < 0) {
            throw new ImplementationError(
                "Do not convert Epoch-values yourself, use TlvEpochS directly with unix epoch values.",
            );
        }
        return value;
    },
    epochS => epochS + MATTER_EPOCH_OFFSET_S,
);

/**
 * TLV Schema for Epoch time in microseconds since Matter epoch (2000-01-01). You can just use the unix epoch as
 * microseconds (since 1970-01-01) number and it will be converted automatically.
 */
export const TlvEpochUs = new TlvWrapper<number | bigint, number | bigint>(
    new TlvLongNumberSchema(
        TlvType.UnsignedInt,
        value => TlvCodec.getUIntTlvLength(value),
        0, // too low values will be caught in the wrapper
        UINT64_MAX + MATTER_EPOCH_OFFSET_US,
    ),
    unixEpoch => {
        const result = BigInt(unixEpoch) - MATTER_EPOCH_OFFSET_US;
        if (result < BigInt(0)) {
            throw new ImplementationError(
                "Do not convert Epoch-values yourself, use TlvEpochUs directly with unix epoch values.",
            );
        }
        return result;
    },
    epochUs => BigInt(epochUs) + MATTER_EPOCH_OFFSET_US,
);
