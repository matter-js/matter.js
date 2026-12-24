/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Status } from "../../globals/Status.js";
import { TlvEnum } from "../../tlv/TlvNumber.js";
import { TlvField, TlvObject, TlvOptionalField } from "../../tlv/TlvObject.js";

/** @see {@link MatterSpecification.v161.Core}, section 10.6.17 */

export const TlvStatus = TlvObject({
    // StatusIB
    status: TlvField(0, TlvEnum<Status>()), // 8Bit
    clusterStatus: TlvOptionalField(1, TlvEnum<Status>()),
});
