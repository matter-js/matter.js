/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * An object that supports custom deep equality.
 */
export interface DeepComparable {
    /**
     * Deep-compare this object to another.
     */
    [DeepComparable.equals](other: unknown): boolean;
}

export namespace DeepComparable {
    export const equals = Symbol("deepEquals");
}

// TODO - implement more efficient specialization for Array and ArrayBuffer
// TODO - currently will hang on self-referential data structures
export function isDeepEqual(a: unknown, b: unknown, ignoreUndefinedProperties = false): boolean {
    const aIsObject = typeof a === "object" && a !== null;
    if (aIsObject) {
        if (DeepComparable.equals in a) {
            return (a as DeepComparable)[DeepComparable.equals](b);
        }
    }

    const bIsObject = typeof b === "object" && b !== null;
    if (bIsObject) {
        if (DeepComparable.equals in b) {
            return (b as DeepComparable)[DeepComparable.equals](a);
        }
    }

    if (!aIsObject || !bIsObject) {
        return a === b;
    }

    // These hold their content in internal slots, which the own properties compared below do not reach
    if (a instanceof Date || b instanceof Date) {
        if (!(a instanceof Date && b instanceof Date && a.getTime() === b.getTime())) {
            return false;
        }
    } else if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
        if (!(a instanceof ArrayBuffer && b instanceof ArrayBuffer && isDeepEqualBuffer(a, b))) {
            return false;
        }
    } else if (a instanceof Map || b instanceof Map) {
        if (!(a instanceof Map && b instanceof Map && isDeepEqualMap(a, b, ignoreUndefinedProperties))) {
            return false;
        }
    } else if (a instanceof Set || b instanceof Set) {
        if (!(a instanceof Set && b instanceof Set && isDeepEqualSet(a, b, ignoreUndefinedProperties))) {
            return false;
        }
    }

    // Create arrays of property names
    const aProps = Object.getOwnPropertyNames(a);
    const bProps = Object.getOwnPropertyNames(b);

    // If number of properties is different, objects are not equivalent
    if (aProps.length !== bProps.length && !ignoreUndefinedProperties) {
        return false;
    }

    for (let i = 0; i < aProps.length; i++) {
        const propName = aProps[i];

        const aprop = (a as Record<string, unknown>)[propName];
        const bprop = (b as Record<string, unknown>)[propName];

        if (typeof aprop !== typeof bprop) {
            return false;
        }
        if (typeof aprop === "object") {
            if (!isDeepEqual(aprop, bprop)) {
                return false;
            }
        } else {
            // If values of same property are not equal, objects are not equivalent
            if (aprop !== bprop) {
                return false;
            }
        }
    }

    // If we made it this far, objects are considered equal
    return true;
}

function isDeepEqualMap(a: Map<unknown, unknown>, b: Map<unknown, unknown>, ignoreUndefinedProperties: boolean) {
    if (a.size !== b.size) {
        return false;
    }
    for (const [key, value] of a) {
        if (!b.has(key) || !isDeepEqual(value, b.get(key), ignoreUndefinedProperties)) {
            return false;
        }
    }
    return true;
}

function isDeepEqualSet(a: Set<unknown>, b: Set<unknown>, ignoreUndefinedProperties: boolean) {
    if (a.size !== b.size) {
        return false;
    }
    const unmatched = new Set(b);
    outer: for (const entry of a) {
        if (unmatched.delete(entry)) {
            continue;
        }
        for (const candidate of unmatched) {
            if (isDeepEqual(entry, candidate, ignoreUndefinedProperties)) {
                unmatched.delete(candidate);
                continue outer;
            }
        }
        return false;
    }
    return true;
}

function isDeepEqualBuffer(a: ArrayBuffer, b: ArrayBuffer) {
    if (a.byteLength !== b.byteLength) {
        return false;
    }
    const aBytes = new Uint8Array(a);
    const bBytes = new Uint8Array(b);
    return aBytes.every((byte, index) => byte === bBytes[index]);
}
