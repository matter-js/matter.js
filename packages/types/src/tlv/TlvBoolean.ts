/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { UnexpectedDataError } from "@matter/general";
import { ValidationDatatypeMismatchError } from "../common/ValidationError.js";
import { type TlvTag, TlvType, type TlvTypeLength } from "./TlvCodec.js";
import { type TlvReader, TlvSchema, type TlvWriter } from "./TlvSchema.js";

/**
 * Schema to encode a boolean in TLV.
 *
 * @see {@link MatterSpecification.v161.Core} § A.11.3
 */
export class BooleanSchema extends TlvSchema<boolean> {
    override encodeTlvInternal(writer: TlvWriter, value: boolean, tag?: TlvTag): void {
        writer.writeTag({ type: TlvType.Boolean, value }, tag);
    }

    override decodeTlvInternalValue(_reader: TlvReader, typeLength: TlvTypeLength) {
        if (typeLength.type !== TlvType.Boolean) throw new UnexpectedDataError(`Unexpected type ${typeLength.type}.`);
        return typeLength.value;
    }

    override validate(value: boolean): void {
        if (typeof value !== "boolean")
            throw new ValidationDatatypeMismatchError(`Expected boolean, got ${typeof value}.`);
    }

    /** @deprecated Part of old ClusterType() compat layer.  Scheduled for removal in 0.19. */
    override get element(): TlvSchema.Element {
        return { type: "bool" };
    }
}

/** Boolean TLV schema. */
export const TlvBoolean = new BooleanSchema();
