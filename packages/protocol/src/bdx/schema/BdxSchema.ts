/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Bytes, DataReadError } from "@matter/general";
import { BdxStatusCode, Schema } from "@matter/types";
import { BdxError } from "../BdxError.js";

/**
 * Base schema of the BDX messages.  Decoding a message that ends before one of its fields throws a {@link BdxError}
 * with BAD_MESSAGE_CONTENTS, so the session tells the peer why it ends the transfer.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.22.3.2
 */
export abstract class BdxSchema<T> extends Schema<T> {
    override decode(encoded: Bytes, validate = true): T {
        try {
            return super.decode(encoded, validate);
        } catch (error) {
            DataReadError.accept(error);
            throw new BdxError(`Truncated BDX message: ${error.message}`, BdxStatusCode.BadMessageContent);
        }
    }
}
