/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Bytes, ImplementationError, serialize, UnexpectedDataError } from "@matter/general";
import { ValidationDatatypeMismatchError, ValidationOutOfBoundsError } from "../common/ValidationError.js";
import { TlvCodec, type TlvTag, type TlvToPrimitive, TlvType, type TlvTypeLength } from "./TlvCodec.js";
import { type TlvReader, TlvSchema, type TlvWriter } from "./TlvSchema.js";

type LengthConstraints = {
    minLength?: number;
    maxLength?: number;
    length?: number;
};

const stringBoundCache = new WeakMap<StringSchema<any>, Map<string, StringSchema<any>>>();

const DEFAULT_MAX_STRING_LENGTH = 65_536;

/**
 * Unicode `INFORMATION SEPARATOR 1` / ASCII `Unit Separator`. Per {@link MatterSpecification.v161.Core} § 7.19.2.40,
 * only the code points before the first IS1 are the textual content of a character string, and conformant
 * implementations never emit IS1.
 */
const INFORMATION_SEPARATOR_1 = "\u001f";

function byteLengthOf(value: string | Bytes) {
    return typeof value === "string" ? Bytes.utf8Length(value) : value.byteLength;
}

/**
 * Schema to encode an octet string or a UTF-8 character string in TLV.
 *
 * All lengths count bytes, also for a character string: the TLV length field, `minLength`, `maxLength` and the default
 * maximum of 65,536 count UTF-8 bytes, not characters.
 *
 * @see {@link MatterSpecification.v161.Core} § A.11.2
 * @see {@link MatterSpecification.v161.Core} § 7.18.3.3
 * @see {@link MatterSpecification.v161.Core} § 7.18.3.6
 */
export class StringSchema<T extends TlvType.ByteString | TlvType.Utf8String> extends TlvSchema<TlvToPrimitive[T]> {
    constructor(
        readonly type: T,
        readonly minLength: number = 0,

        // Formally, Matter Spec defines 2^64-1 as length limit, but we want to protect against memory overflow as default
        readonly maxLength: number = DEFAULT_MAX_STRING_LENGTH,
    ) {
        super();

        if (minLength < 0) throw new ImplementationError("Minimum length should be a positive number.");
        if (maxLength < 0) throw new ImplementationError("Maximum length should be a positive number.");
        if (minLength > maxLength)
            throw new ImplementationError("Minimum length should be smaller than maximum length.");
    }

    override encodeTlvInternal(writer: TlvWriter, value: TlvToPrimitive[T], tag?: TlvTag): void {
        const length = byteLengthOf(value);
        const typeLength: TlvTypeLength = { type: this.type, length: TlvCodec.getUIntTlvLength(length) };
        writer.writeTag(typeLength, tag);
        writer.writePrimitive(typeLength, value);
    }

    override decodeTlvInternalValue(reader: TlvReader, typeLength: TlvTypeLength): TlvToPrimitive[T] {
        if (typeLength.type !== this.type) throw new UnexpectedDataError(`Unexpected type ${typeLength.type}.`);
        const value: TlvToPrimitive[T] = reader.readPrimitive(typeLength);
        if (this.type === TlvType.Utf8String && typeof value === "string") {
            const separatorIndex = value.indexOf(INFORMATION_SEPARATOR_1);
            if (separatorIndex !== -1) {
                const length = byteLengthOf(value);
                if (length > this.maxLength)
                    throw new ValidationOutOfBoundsError(
                        `String ${serialize(value)} is too long: ${length} bytes, max ${this.maxLength}.`,
                    );
                return value.slice(0, separatorIndex) as TlvToPrimitive[T];
            }
        }
        return value;
    }

    override validate(value: TlvToPrimitive[T]): void {
        if (this.type === TlvType.Utf8String && typeof value !== "string")
            throw new ValidationDatatypeMismatchError(`Expected string, got ${typeof value}.`);
        if (this.type === TlvType.ByteString && !Bytes.isBytes(value))
            throw new ValidationDatatypeMismatchError(`Expected bytes, got ${typeof value}.`);
        if (this.type === TlvType.Utf8String && typeof value === "string" && value.includes(INFORMATION_SEPARATOR_1))
            throw new ValidationDatatypeMismatchError(
                "Character string must not contain Information Separator 1 (0x1F).",
            );
        const length = byteLengthOf(value);
        if (length > this.maxLength)
            throw new ValidationOutOfBoundsError(
                `String ${serialize(value)} is too long: ${length} bytes, max ${this.maxLength}.`,
            );
        if (length < this.minLength)
            throw new ValidationOutOfBoundsError(
                `String ${serialize(value)} is too short: ${length} bytes, min ${this.minLength}.`,
            );
    }

    /** @deprecated Part of old ClusterType() compat layer.  Scheduled for removal in 0.19. */
    override get element(): TlvSchema.Element {
        const result: TlvSchema.Element = {
            type: this.type === TlvType.Utf8String ? "string" : "octstr",
        };

        const constraint: { min?: number; max?: number } = {};
        if (this.minLength > 0) {
            constraint.min = this.minLength;
        }
        if (this.maxLength !== DEFAULT_MAX_STRING_LENGTH) {
            constraint.max = this.maxLength;
        }
        if (constraint.min !== undefined || constraint.max !== undefined) {
            result.constraint = constraint;
        }

        return result;
    }

    bound({ minLength, maxLength, length }: LengthConstraints) {
        const effectiveMin = length ?? minLength ?? this.minLength;
        const effectiveMax = length ?? maxLength ?? this.maxLength;
        const key = `${effectiveMin}:${effectiveMax}`;

        let inner = stringBoundCache.get(this);
        if (inner === undefined) {
            inner = new Map();
            stringBoundCache.set(this, inner);
        }

        let result = inner.get(key);
        if (result === undefined) {
            result = new StringSchema(this.type, effectiveMin, effectiveMax);
            inner.set(key, result);
        }
        return result;
    }
}

/** ByteString TLV schema. */
export const TlvByteString = new StringSchema(TlvType.ByteString);

/** String TLV schema. */
export const TlvString = new StringSchema(TlvType.Utf8String);
