/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ValueModel } from "@matter/model";

/**
 * The union of every bit position a field of a bitmap covers.  A bit outside this mask is reserved.
 *
 * Returns undefined if a field's bit range is unknown or does not fit into 32 bits, because JavaScript bitwise
 * operators are 32-bit.  Callers then cannot tell reserved bits from defined ones.
 */
export function definedBitmapMask(fields: Iterable<ValueModel>): number | undefined {
    let mask: number | undefined = 0;
    for (const field of fields) {
        const constraint = field.effectiveConstraint;
        if (typeof constraint.min === "number" && typeof constraint.max === "number") {
            mask = addBitsToMask(mask, constraint.min, constraint.max - constraint.min + 1);
        } else if (typeof constraint.value === "number") {
            mask = addBitsToMask(mask, constraint.value, 1);
        } else {
            return undefined;
        }
    }
    return mask;
}

function addBitsToMask(mask: number | undefined, start: number, length: number): number | undefined {
    if (mask === undefined || start < 0 || length <= 0 || start + length > 32) {
        return undefined;
    }
    const lowMask = length >= 32 ? 0xffffffff : 2 ** length - 1;
    return (mask | ((lowMask << start) >>> 0)) >>> 0;
}
