/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ImplementationError, UnexpectedDataError } from "@matter/general";
import { Bytes, camelize, isObject } from "@matter/main";
import { MATTER_EPOCH_OFFSET_S, MATTER_EPOCH_OFFSET_US } from "@matter/main/types";
import {
    type ClusterModel,
    type FieldModel,
    FieldValue,
    Metatype,
    SchemaImplementationError,
    type ValueModel,
} from "@matter/model";

/** Octet-string prefix: chip-tool's own results always carry `base64:`; `CustomArgument` input accepts `hex:`. */
export type OctetEncoding = "hex" | "base64";

const enum ConvKind {
    Passthrough,
    Unsigned,
    Signed,
    Float,
    Double,
    Text,
    EpochS,
    EpochUS,
    Bytes,
    Bitmap,
    Struct,
    List,
}

const modelKindCache = new WeakMap<ValueModel, ConvKind>();

function classifyModel(model: ValueModel): ConvKind {
    let kind = modelKindCache.get(model);
    if (kind !== undefined) return kind;

    // A list may state no type of its own and be one through its base: `listOf()`, or a derived cluster's override
    if (model.type === "list" || model.effectiveMetatype === Metatype.array) {
        kind = ConvKind.List;
    } else if (model.metabase?.name === "struct") {
        kind = ConvKind.Struct;
    } else if (model.metabase?.metatype === "bitmap") {
        kind = ConvKind.Bitmap;
    } else if (model.metabase?.metatype === "bytes") {
        kind = ConvKind.Bytes;
    } else if (model.metabase?.metatype === "integer") {
        kind =
            model.type === "epoch-s"
                ? ConvKind.EpochS
                : model.type === "epoch-us"
                  ? ConvKind.EpochUS
                  : model.metabase.name.startsWith("uint")
                    ? ConvKind.Unsigned
                    : ConvKind.Signed;
    } else if (model.metabase?.metatype === "float") {
        kind = model.metabase.name === "double" ? ConvKind.Double : ConvKind.Float;
    } else if (model.metabase?.metatype === "string") {
        kind = ConvKind.Text;
    } else {
        kind = ConvKind.Passthrough;
    }

    modelKindCache.set(model, kind);
    return kind;
}

interface StructMemberEntry {
    readonly name: string;
    readonly id: number;
    readonly model: ValueModel;
}

/** Precomputed struct member info for the encode direction: avoids re-walking `model.members` per value. */
const structMemberCache = new WeakMap<ValueModel, StructMemberEntry[]>();

function getStructMembers(model: ValueModel): StructMemberEntry[] {
    let members = structMemberCache.get(model);
    if (members !== undefined) return members;

    members = new Array<StructMemberEntry>();
    for (const member of model.members) {
        if (member.name !== undefined && member.id !== undefined) {
            members.push({ name: member.propertyName, id: member.id, model: member });
        }
    }
    structMemberCache.set(model, members);
    return members;
}

/** Struct member lookup by numeric field id, for the decode direction. */
const structMembersByIdCache = new WeakMap<ValueModel, Map<number, ValueModel>>();

function getStructMembersById(model: ValueModel): Map<number, ValueModel> {
    let members = structMembersByIdCache.get(model);
    if (members !== undefined) return members;

    members = new Map();
    for (const member of model.members) {
        if (member.id !== undefined) members.set(member.id, member);
    }
    structMembersByIdCache.set(model, members);
    return members;
}

/**
 * Cached bitmap member resolution. Bit fields resolve via the cluster scope rather than the model
 * alone, so the cache is keyed by clusterModel first, then model.
 */
const bitmapMemberCache = new WeakMap<ClusterModel, WeakMap<ValueModel, FieldModel[]>>();

function getBitmapMembers(model: ValueModel, clusterModel: ClusterModel): FieldModel[] {
    let byModel = bitmapMemberCache.get(clusterModel);
    if (byModel === undefined) {
        byModel = new WeakMap();
        bitmapMemberCache.set(clusterModel, byModel);
    }

    let members = byModel.get(model);
    if (members !== undefined) return members;

    members = [...clusterModel.scope.membersOf(model)];
    byModel.set(model, members);
    return members;
}

/**
 * A bitmap member's key in the decoded object.
 *
 * `FeatureMap`'s bits are named by their (non-abbreviated) title rather than the short feature-code
 * `propertyName` every other bitmap uses.
 */
function bitmapMemberName(member: FieldModel, model: ValueModel): string | undefined {
    if (member.name !== undefined && model.name !== "FeatureMap") {
        return member.propertyName;
    }
    return member.title !== undefined ? camelize(member.title) : undefined;
}

/**
 * A bitmap member's value in an object being encoded. Unlike decode, encode tries `propertyName`
 * first regardless of `FeatureMap`, falling back to the title: the object may have come from
 * anywhere, not just this codec's own decode.
 */
function bitmapMemberValue(member: FieldModel, value: Record<string, unknown>): unknown {
    if (member.name !== undefined && Object.hasOwn(value, member.propertyName)) {
        return value[member.propertyName];
    }
    const memberTitle = member.title !== undefined ? camelize(member.title) : undefined;
    return memberTitle !== undefined ? value[memberTitle] : undefined;
}

/**
 * The number chip-tool carries for a bitmap -> the matter.js bitmap object. Bit arithmetic runs on bigint: a bitmap64
 * reaches bit 63, and JS shifts work on 32-bit signed integers.
 */
export function decodeBitmap(
    value: number | bigint,
    model: ValueModel,
    clusterModel: ClusterModel,
): Record<string, boolean | number> {
    const bits = BigInt(value);
    const bitmapValue: Record<string, boolean | number> = {};
    for (const member of getBitmapMembers(model, clusterModel)) {
        const memberName = bitmapMemberName(member, model);
        if (memberName === undefined) continue;

        const constraintValue = FieldValue.countValue(member.constraint.value);
        if (constraintValue !== undefined) {
            bitmapValue[memberName] = ((bits >> BigInt(constraintValue)) & 1n) === 1n;
        } else {
            const minBit = FieldValue.countValue(member.constraint.min) ?? 0;
            const maxBit = FieldValue.countValue(member.constraint.max);
            if (maxBit !== undefined) {
                bitmapValue[memberName] = Number((bits & bitFieldMask(minBit, maxBit)) >> BigInt(minBit));
            } else {
                bitmapValue[memberName] = ((bits >> BigInt(minBit)) & 1n) === 1n;
            }
        }
    }
    return bitmapValue;
}

/** A matter.js bitmap object -> the number chip-tool carries for it, a bigint where it exceeds the safe range. */
export function encodeBitmap(
    value: Record<string, unknown>,
    model: ValueModel,
    clusterModel: ClusterModel,
): number | bigint {
    let bits = 0n;
    for (const member of getBitmapMembers(model, clusterModel)) {
        const memberValue = bitmapMemberValue(member, value);
        if (memberValue === undefined || memberValue === null || memberValue === false || memberValue === 0) continue;
        if (typeof memberValue !== "boolean" && typeof memberValue !== "number") {
            throw new ImplementationError(
                `Bitmap member "${member.propertyName}" of "${model.name}" must be boolean or number, got ${typeof memberValue}`,
            );
        }
        if (typeof memberValue === "number" && (!Number.isSafeInteger(memberValue) || memberValue < 0)) {
            throw new ImplementationError(
                `Bitmap member "${member.propertyName}" of "${model.name}" must be a non-negative integer, got ${memberValue}`,
            );
        }

        const constraintValue = FieldValue.countValue(member.constraint.value);
        if (constraintValue !== undefined) {
            bits |= 1n << BigInt(constraintValue);
        } else {
            const minBit = FieldValue.countValue(member.constraint.min) ?? 0;
            const maxBit = FieldValue.countValue(member.constraint.max);
            const raw = BigInt(typeof memberValue === "boolean" ? 1 : memberValue) << BigInt(minBit);
            bits |= maxBit !== undefined ? raw & bitFieldMask(minBit, maxBit) : raw;
        }
    }
    return bits <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bits) : bits;
}

function bitFieldMask(minBit: number, maxBit: number): bigint {
    return ((1n << BigInt(maxBit - minBit + 1)) - 1n) << BigInt(minBit);
}

function listElementModel(model: ValueModel): ValueModel {
    const member = model.members.at(0);
    if (member === undefined) {
        throw new SchemaImplementationError(model, "list model declares no element type");
    }
    return member;
}

function decodeOctetString(value: string): Bytes {
    // chip-tool's own JSON encoder (`TlvJson.cpp`, `kTLVType_ByteString` case) writes the `base64:`
    // header only inside `if (encodedLen)`: `Base64Encode` of a zero-length span returns 0, so a
    // zero-length octet string comes back as `""` with no prefix at all.
    if (value === "") {
        return Bytes.fromHex("");
    }
    if (value.startsWith("base64:")) {
        return Bytes.fromBase64(value.slice(7));
    }
    if (value.startsWith("hex:")) {
        return Bytes.fromHex(value.slice(4));
    }
    throw new UnexpectedDataError(`Octet string "${value}" has neither a "base64:" nor a "hex:" prefix`);
}

/** chip tag-based JSON value -> matter.js value, driven by the model. */
export function chipJsonToMatter(value: unknown, model: ValueModel, clusterModel: ClusterModel): unknown {
    if (value === null) {
        return null;
    }

    const kind = classifyModel(model);
    switch (kind) {
        case ConvKind.List: {
            if (!Array.isArray(value)) return value;
            const memberModel = listElementModel(model);
            return value.map(v => chipJsonToMatter(v, memberModel, clusterModel));
        }

        case ConvKind.Struct: {
            if (!isObject(value)) return value;
            const memberById = getStructMembersById(model);
            const result: { [key: string]: unknown } = {};
            for (const key of Object.keys(value)) {
                const member = /^\d+$/.test(key) ? memberById.get(Number(key)) : undefined;
                if (member !== undefined) {
                    result[member.propertyName] = chipJsonToMatter(value[key], member, clusterModel);
                } else {
                    result[key] = value[key];
                }
            }
            return result;
        }

        case ConvKind.Bitmap:
            return typeof value === "number" || typeof value === "bigint"
                ? decodeBitmap(value, model, clusterModel)
                : value;

        case ConvKind.Bytes:
            return typeof value === "string" ? decodeOctetString(value) : value;

        case ConvKind.Unsigned:
        case ConvKind.Signed:
        case ConvKind.Float:
        case ConvKind.Double:
        case ConvKind.Text:
            return value;

        case ConvKind.EpochS:
            return typeof value === "number" ? value + MATTER_EPOCH_OFFSET_S : value;

        case ConvKind.EpochUS:
            return typeof value === "number" || typeof value === "bigint"
                ? BigInt(value) + MATTER_EPOCH_OFFSET_US
                : value;

        case ConvKind.Passthrough:
            return value;
    }
}

/**
 * `CustomArgumentParser` reads a plain JSON number's TLV type off the value alone
 * (`examples/chip-tool/commands/clusters/CustomArgument.h`): jsoncpp's `isUInt()` first, then
 * `isInt()`, then a double. Both predicates are 32-bit, and `isUInt()` comes first, so a plain number
 * reaches an unsigned TLV integer up to this bound — **whatever the field's declared type is** — a
 * signed one only when it is negative and no smaller than `INT32_MIN`, and a float everywhere else.
 * A peer decoding the field's declared type rejects anything else: CHIP's own `TLVReader::Get(int64_t)`
 * answers `CHIP_ERROR_WRONG_TLV_TYPE` for an unsigned element.
 */
const CHIP_TOOL_PLAIN_UNSIGNED_MAX = 0xffffffffn;
const CHIP_TOOL_PLAIN_SIGNED_MIN = -0x80000000n;

/**
 * How much of a prefixed value chip-tool keeps: each of its `u:`/`s:`/`f:`/`d:` parsers copies the
 * text after the prefix into a `char[21]` before `stoull`/`stoll`/`stof`/`stod`, and `CopyString`
 * truncates to fit rather than failing. The widest integer a Matter field can hold survives exactly —
 * `18446744073709551615` and `-9223372036854775808` are both 20 characters — but a float need not:
 * the largest finite double renders as 23. Truncation there is silent and yields a well-formed number
 * that is not the one asked for, so a value this cannot carry is refused instead.
 */
const CHIP_TOOL_PREFIXED_TEXT_MAX = 20;

/**
 * The value chip-tool encodes as the TLV type `model` declares. `u:`/`s:`/`f:`/`d:` are its own
 * prefixes for stating that type explicitly, which is the only way to reach a type its inference
 * cannot; a value it already infers correctly stays a plain JSON number.
 */
function chipTypedNumber(value: number | bigint, kind: ConvKind, model: ValueModel): unknown {
    const prefixed = (prefix: string, text: string) => {
        if (text.length > CHIP_TOOL_PREFIXED_TEXT_MAX) {
            throw new ImplementationError(
                `Field "${model.name}" value ${text} is ${text.length} characters, more than the ` +
                    `${CHIP_TOOL_PREFIXED_TEXT_MAX} chip-tool keeps of a "${prefix}:" value`,
            );
        }
        return `${prefix}:${text}`;
    };

    if (kind === ConvKind.Float || kind === ConvKind.Double) {
        return prefixed(kind === ConvKind.Float ? "f" : "d", `${value}`);
    }

    if (typeof value === "number" && !Number.isInteger(value)) {
        throw new ImplementationError(`Field "${model.name}" is an integer but was given ${value}`);
    }
    const magnitude = BigInt(value);

    if (kind === ConvKind.Signed) {
        // A non-negative value is the case that looks safe and is not: `isUInt()` runs first, so zero
        // and every positive int32 would go out as an unsigned element.
        return magnitude >= 0 || magnitude < CHIP_TOOL_PLAIN_SIGNED_MIN ? prefixed("s", `${magnitude}`) : value;
    }

    if (magnitude < 0) {
        throw new ImplementationError(`Field "${model.name}" is unsigned but was given ${value}`);
    }
    return magnitude > CHIP_TOOL_PLAIN_UNSIGNED_MAX ? prefixed("u", `${magnitude}`) : value;
}

/** chip-tool's prefixes for stating a value's type, which it reads before it reads a char string. */
const CHIP_TOOL_TYPE_PREFIXES = ["hex:", "u:", "s:", "f:", "d:"];

/**
 * A char string whose own text starts with one of chip-tool's type prefixes reaches the peer as that
 * type instead of as a string, and nothing on the wire says so. There is no escape for it, so the
 * value is refused here rather than silently retyped.
 */
function chipText(value: string, model: ValueModel): string {
    const prefix = CHIP_TOOL_TYPE_PREFIXES.find(candidate => value.startsWith(candidate));
    if (prefix !== undefined) {
        throw new ImplementationError(
            `Field "${model.name}" carries "${value}", which chip-tool reads as a "${prefix}" value rather than a string`,
        );
    }
    return value;
}

/**
 * matter.js value -> chip tag-based JSON value. `octets` picks the octet-string prefix: chip-tool's
 * `CustomArgument` input parser accepts `hex:`, its own result output always carries `base64:`.
 */
export function matterToChipJson(
    value: unknown,
    model: ValueModel,
    clusterModel: ClusterModel,
    octets: OctetEncoding,
): unknown {
    if (value === null) {
        return null;
    }

    const kind = classifyModel(model);
    switch (kind) {
        case ConvKind.List: {
            if (!Array.isArray(value)) return value;
            const memberModel = listElementModel(model);
            return value.map(v => matterToChipJson(v, memberModel, clusterModel, octets));
        }

        case ConvKind.Struct: {
            if (!isObject(value)) return value;
            const result: { [key: string]: unknown } = {};
            for (const { name, id, model: memberModel } of getStructMembers(model)) {
                if (Object.hasOwn(value, name)) {
                    result[id] = matterToChipJson(value[name], memberModel, clusterModel, octets);
                }
            }
            return result;
        }

        case ConvKind.Bitmap:
            return isObject(value)
                ? chipTypedNumber(encodeBitmap(value, model, clusterModel), ConvKind.Unsigned, model)
                : value;

        case ConvKind.Bytes:
            return Bytes.isBytes(value)
                ? `${octets}:${octets === "hex" ? Bytes.toHex(value) : Bytes.toBase64(value)}`
                : value;

        case ConvKind.EpochS:
            return typeof value === "number" ? value - MATTER_EPOCH_OFFSET_S : value;

        case ConvKind.EpochUS:
            return typeof value === "number" || typeof value === "bigint"
                ? chipTypedNumber(BigInt(value) - MATTER_EPOCH_OFFSET_US, ConvKind.Unsigned, model)
                : value;

        case ConvKind.Unsigned:
        case ConvKind.Signed:
        case ConvKind.Float:
        case ConvKind.Double:
            return typeof value === "number" || typeof value === "bigint" ? chipTypedNumber(value, kind, model) : value;

        case ConvKind.Text:
            return typeof value === "string" ? chipText(value, model) : value;

        case ConvKind.Passthrough:
            return value;
    }
}

/**
 * A per-call marker for round-tripping a value through a string placeholder (`JSON.parse`'s reviver,
 * or a post-`stringify` text replacement). Generated fresh each call — a fixed marker could collide
 * with a legitimate string value that happens to contain it.
 */
function uniqueMarker(prefix: string): string {
    return `${prefix}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/**
 * `JSON.parse` that survives integers above `Number.MAX_SAFE_INTEGER`: a chip-tool reply can carry a
 * uint64 value (e.g. an attribute's data version or a NOC's fabric id) that `JSON.parse` would
 * otherwise silently round. Digit runs of 15 or more outside string literals are pre-extracted and
 * parsed as `BigInt`; those exceeding the safe integer range come back as `bigint`, everything else as
 * a `number`.
 */
export function parseChipJson(json: string): unknown {
    const marker = uniqueMarker("chip-bigint-");
    const result = new Array<string>();
    let i = 0;
    let inString = false;

    while (i < json.length) {
        const char = json[i];

        if (inString) {
            if (char === "\\") {
                result.push(char);
                i++;
                if (i < json.length) {
                    result.push(json[i]);
                    i++;
                }
            } else if (char === '"') {
                result.push(char);
                inString = false;
                i++;
            } else {
                result.push(char);
                i++;
            }
            continue;
        }

        if (char === '"') {
            result.push(char);
            inString = true;
            i++;
            continue;
        }

        if (char >= "0" && char <= "9") {
            const hasMinus = result.length > 0 && result[result.length - 1] === "-";
            if (hasMinus) {
                result.pop();
            }

            const start = i;
            while (i < json.length && json[i] >= "0" && json[i] <= "9") {
                i++;
            }

            let isFloat = false;
            if (i < json.length && json[i] === ".") {
                isFloat = true;
                i++;
                while (i < json.length && json[i] >= "0" && json[i] <= "9") {
                    i++;
                }
            }
            if (i < json.length && (json[i] === "e" || json[i] === "E")) {
                isFloat = true;
                i++;
                if (i < json.length && (json[i] === "+" || json[i] === "-")) {
                    i++;
                }
                while (i < json.length && json[i] >= "0" && json[i] <= "9") {
                    i++;
                }
            }

            const numberStr = (hasMinus ? "-" : "") + json.slice(start, i);
            if (!isFloat && numberStr.length - (hasMinus ? 1 : 0) >= 15) {
                const num = BigInt(numberStr);
                if (num > Number.MAX_SAFE_INTEGER || num < Number.MIN_SAFE_INTEGER) {
                    result.push(`"${marker}${numberStr}"`);
                } else {
                    result.push(numberStr);
                }
            } else {
                result.push(numberStr);
            }
            continue;
        }

        result.push(char);
        i++;
    }

    return JSON.parse(result.join(""), (_key, value) => {
        if (typeof value === "string" && value.startsWith(marker)) {
            return BigInt(value.slice(marker.length));
        }
        return value;
    });
}

/**
 * `JSON.stringify` that emits a `bigint` as an unquoted integer literal (chip JSON, unlike JS JSON,
 * has no numeric type wide enough to survive quoting) rather than throwing or silently truncating it.
 * A `bigint` within the safe integer range is emitted as a plain number.
 */
export function stringifyChipJson(value: unknown): string {
    const marker = uniqueMarker("chip-bigint-");
    const replacements = new Array<{ from: string; to: string }>();
    const stringified = JSON.stringify(value, (_key, v) => {
        if (typeof v === "bigint") {
            if (v > Number.MAX_SAFE_INTEGER || v < Number.MIN_SAFE_INTEGER) {
                replacements.push({ from: `"${marker}${v.toString()}"`, to: v.toString() });
                return `${marker}${v.toString()}`;
            }
            return Number(v);
        }
        return v;
    });
    if (stringified === undefined) {
        throw new ImplementationError(`stringifyChipJson cannot serialize a top-level ${typeof value}`);
    }

    let result = stringified;
    for (const { from, to } of replacements) {
        result = result.replaceAll(from, to);
    }

    return result;
}
