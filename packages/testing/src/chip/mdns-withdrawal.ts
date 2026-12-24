/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { delay } from "../util/async.js";

/**
 * How long a closed device's DNS-SD records may stay visible: the one second RFC 6762 § 10.1 keeps a withdrawn record
 * in a cache, plus a margin for the delivery of the withdrawal.
 */
export const WITHDRAWN_RECORD_LIFETIME_MS = 1_250;

export interface MdnsWithdrawalOptions {
    /** Monotonic clock in milliseconds. */
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Keeps the devices of one test out of the discovery of the next.
 *
 * Every primary test device advertises the same discriminator, so a controller that still finds the records of a closed
 * device cannot tell that device from the current one.
 *
 * This covers only records that were withdrawn by the time the device closed. Records that were never withdrawn stay
 * visible until their own lifetime ends.
 */
export class MdnsWithdrawal {
    #closedAt?: number;
    #now: () => number;
    #sleep: (ms: number) => Promise<unknown>;

    constructor({ now = () => performance.now(), sleep = ms => delay(ms).promise }: MdnsWithdrawalOptions = {}) {
        this.#now = now;
        this.#sleep = sleep;
    }

    /** Call once a device closed. */
    deviceClosed() {
        this.#closedAt = this.#now();
    }

    /** Resolves once the records of the device closed last have expired. The time since then counts towards the wait. */
    async recordsExpired() {
        if (this.#closedAt === undefined) {
            return;
        }
        const remaining = this.#closedAt + WITHDRAWN_RECORD_LIFETIME_MS - this.#now();
        if (remaining > 0) {
            await this.#sleep(remaining);
        }
    }
}
