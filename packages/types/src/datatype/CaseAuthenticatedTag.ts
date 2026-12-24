/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Branded, hex, Logger } from "@matter/general";
import { ValidationOutOfBoundsError } from "../common/ValidationError.js";
import { TlvUInt32 } from "../tlv/TlvNumber.js";
import { TlvWrapper } from "../tlv/TlvWrapper.js";

const logger = Logger.get("CaseAuthenticatedTag");

/**
 * A CASE Authenticated Tag (CAT) is a special subject distinguished name within the Operational Certificate.
 *
 * @see {@link MatterSpecification.v161.Core} § 6.6.2.1.2.
 */
export type CaseAuthenticatedTag = Branded<number, "CaseAuthenticatedTag">;

/** Creates a CaseAuthenticatedTag from an identifier and version number. */
export function CaseAuthenticatedTag(tag: number, version: number): CaseAuthenticatedTag;

/** Creates a CaseAuthenticatedTag from an id containing identifier and version number. */
export function CaseAuthenticatedTag(id: number): CaseAuthenticatedTag;

export function CaseAuthenticatedTag(idOrTag: number, version?: number): CaseAuthenticatedTag {
    if (version !== undefined) {
        idOrTag = (idOrTag << 16) | version;
    }

    if ((idOrTag & 0xffff) === 0) {
        throw new ValidationOutOfBoundsError("CaseAuthenticatedTag version number must not be 0.");
    }

    /** @see {@link MatterSpecification.v161.Core} § 6.6.2.1.2. */
    // Identifier values 0xF000-0xFFFD (upper 16 bits) are reserved; 0xFFFE and 0xFFFF are assigned for special use cases
    if (idOrTag >>> 16 > 0xefff) {
        logger.warn(
            `CaseAuthenticatedTag Identifier 0x${(idOrTag >>> 16).toString(16).toUpperCase()} SHOULD NOT exceed 0xEFFF. Please choose a lower value.`,
        );
    }
    return idOrTag as CaseAuthenticatedTag;
}

export namespace CaseAuthenticatedTag {
    /**
     * Creates an Administrator Identifier CaseAuthenticatedTag with the given version.
     * If a version is not provided, version 1 is used.
     * @see {@link MatterSpecification.v161.Core} § 6.6.2.1.2.
     */
    export const AdministratorIdentifier = (version = 1) => {
        if (version <= 0 || version > 0xffff) {
            throw new ValidationOutOfBoundsError("CaseAuthenticatedTag version number must be between 1 and 0xffff.");
        }
        return ((0xfffd << 16) | version) as CaseAuthenticatedTag;
    };

    /**
     * Creates an Anchor Identifier CaseAuthenticatedTag with the given version.
     * If a version is not provided, version 1 is used.
     * @see {@link MatterSpecification.v161.Core} § 6.6.2.1.2.
     */
    export const AnchorIdentifier = (version = 1) => {
        if (version <= 0 || version > 0xffff) {
            throw new ValidationOutOfBoundsError("CaseAuthenticatedTag version number must be between 1 and 0xffff.");
        }

        return ((0xfffe << 16) | version) as CaseAuthenticatedTag;
    };

    /** Gets the identifier value (upper 16 bits) of the CaseAuthenticatedTag. */
    export const getIdentifyValue = (tag: CaseAuthenticatedTag) => tag >>> 16;

    /** Gets the version number (lower 16 bits) of the CaseAuthenticatedTag. */
    export const getVersion = (tag: CaseAuthenticatedTag) => tag & 0xffff;

    /**
     * Whether a value is a valid CaseAuthenticatedTag: a 32-bit unsigned integer with a version other than 0.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.6.2.1.2
     */
    export const isValid = (value: number): value is CaseAuthenticatedTag =>
        Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff && (value & 0xffff) !== 0;

    /** Increases the version number (lower 16 bits) of the CaseAuthenticatedTag by 1. */
    export const increaseVersion = (tag: CaseAuthenticatedTag) => {
        const version = getVersion(tag);
        if (version === 0xffff) {
            throw new ValidationOutOfBoundsError("CaseAuthenticatedTag version number must not exceed 0xffff.");
        }
        return CaseAuthenticatedTag(tag + 1);
    };

    /** A CAT list for messages, each tag as 8-digit hex: `[0x00010002]`. */
    export const strOfList = (tags: readonly CaseAuthenticatedTag[] = []) =>
        `[${tags.map(tag => `0x${hex.fixed(tag, 8)}`).join(", ")}]`;

    /** Whether two CAT lists hold the same tags, in any order.  An absent list equals an empty one. */
    export const areEqual = (a: readonly CaseAuthenticatedTag[] = [], b: readonly CaseAuthenticatedTag[] = []) => {
        if (a.length !== b.length) {
            return false;
        }
        const sortedB = [...b].sort((x, y) => x - y);
        return [...a].sort((x, y) => x - y).every((tag, index) => tag === sortedB[index]);
    };

    /** Validates a list of CaseAuthenticatedTags according to Matter specification rules. */
    export const validateNocTagList = (tags: readonly CaseAuthenticatedTag[]) => {
        if (tags.length > 3) {
            throw new ValidationOutOfBoundsError(`Too many CaseAuthenticatedTags (${tags.length}).`);
        }
        // Get only the tags: upper 16 bits are identifier value, lower 16 bits are tag version
        const tagIdentifierValues = new Set<number>(tags.map(cat => CaseAuthenticatedTag.getIdentifyValue(cat)));
        if (tagIdentifierValues.size !== tags.length) {
            throw new ValidationOutOfBoundsError("CASEAuthenticatedTags field contains duplicate identifier values.");
        }
    };
}

/** Tlv schema for an CASE Authenticated Tag. */
class TlvCaseAuthenticatedTagSchema extends TlvWrapper<CaseAuthenticatedTag, number> {
    constructor() {
        super(
            TlvUInt32,
            caseAuthenticatedTag => caseAuthenticatedTag,
            value => CaseAuthenticatedTag(value),
        );
    }

    override validate(value: CaseAuthenticatedTag) {
        super.validate(value);

        // verify that lower 16 bit are not 0
        if ((value & 0xffff) === 0) {
            throw new ValidationOutOfBoundsError("CaseAuthenticatedTag version number must not be 0.");
        }
    }
}

export const TlvCaseAuthenticatedTag = new TlvCaseAuthenticatedTagSchema();
