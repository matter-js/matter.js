/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Branded, hex } from "@matter/general";
import { ValidationError, ValidationOutOfBoundsError, validatorOf } from "../common/ValidationError.js";
import { TlvUInt32 } from "../tlv/TlvNumber.js";
import { TlvWrapper } from "../tlv/TlvWrapper.js";
import { Mei } from "./ManufacturerExtensibleIdentifier.js";
import type { VendorId } from "./VendorId.js";

/**
 * A Cluster Identifier is a 32 bit number and SHALL reference a single cluster specification and
 * SHALL define conformance to that specification.
 *
 * @see {@link MatterSpecification.v161.Core} § 7.10
 */
export type ClusterId = Branded<number, "ClusterId">;

export function ClusterId(clusterId: number, validate = true): ClusterId {
    if (!validate) {
        return clusterId as ClusterId;
    }
    const { vendorPrefix, typeSuffix } = Mei.fromMei(clusterId);
    if (vendorPrefix === 0) {
        if (typeSuffix <= 0x7fff) {
            return clusterId as ClusterId;
        }
        throw new ValidationOutOfBoundsError(
            `Invalid cluster ID 0x${hex.fixed(clusterId, 8)}: a standard cluster suffix must be 0x0000 - 0x7fff`,
        );
    }
    if (typeSuffix >= 0xfc00 && typeSuffix <= 0xfffe) {
        return clusterId as ClusterId;
    }
    throw new ValidationOutOfBoundsError(
        `Invalid cluster ID 0x${hex.fixed(clusterId, 8)}: a vendor-specific cluster suffix must be 0xfc00 - 0xfffe`,
    );
}

export namespace ClusterId {
    export const isVendorSpecific = (clusterId: ClusterId): boolean => {
        try {
            const { vendorPrefix } = Mei.fromMei(clusterId);
            return vendorPrefix !== 0;
        } catch (e) {
            ValidationError.accept(e);
            return false;
        }
    };

    export const isValid = validatorOf(ClusterId);

    export const buildVendorSpecific = (vendorPrefix: VendorId, clusterSuffix: number) => {
        return ClusterId(Mei.asMei(vendorPrefix, clusterSuffix));
    };
}

/** Tlv schema for a cluster Id. */
export const TlvClusterId = new TlvWrapper<ClusterId, number>(
    TlvUInt32,
    clusterId => clusterId,
    value => ClusterId(value, false), // No automatic validation on decode
);
