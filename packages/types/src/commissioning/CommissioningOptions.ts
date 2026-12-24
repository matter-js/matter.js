/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Bytes, Duration } from "@matter/general";
import type { ProductDescription } from "../common/ProductDescription.js";
import { type CommissioningFlowType, INVALID_PASSCODES } from "../schema/PairingCodeSchema.js";

/**
 * Configuration for initial node commissioning.
 */
export interface CommissioningOptions extends Partial<CommissioningOptions.Configuration> {}

export namespace CommissioningOptions {
    export const FORBIDDEN_PASSCODES = INVALID_PASSCODES;

    export interface Configuration {
        /**
         * Allow commissioning of this device by one or more controllers.  This is enabled by default.
         *
         * It only makes sense for a device to be uncommissionable if it is itself a controller.
         */
        readonly enabled: boolean;

        /**
         * Product details included in commissioning advertisements.
         */
        readonly productDescription: ProductDescription;

        /**
         * The commissioning passcode/pin.
         */
        readonly passcode: number;

        /**
         * The discriminator used during initial commissioning.
         */
        readonly discriminator: number;

        /**
         * The Flow type of commissioning used in announcements.
         */
        readonly flowType: CommissioningFlowType;

        /**
         * Vendor-specific BLE advertisement data.
         */
        readonly additionalBleAdvertisementData?: Bytes;

        /**
         * How long a window an uncommissioned node opens itself stays open, from 3 minutes to 48 hours.
         *
         * Defaults to 48 hours.  A window a commissioned node opens itself stays open for 15 minutes.
         *
         * @see {@link MatterSpecification.v161.Core} § 5.4.2.3
         */
        readonly advertisementWindow?: Duration;
    }
}
