/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { MdnsWithdrawal, WITHDRAWN_RECORD_LIFETIME_MS } from "../../src/chip/mdns-withdrawal.js";

describe("MdnsWithdrawal", () => {
    function withdrawalAt(start: number) {
        const clock = { now: start };
        const slept = new Array<number>();
        const withdrawal = new MdnsWithdrawal({
            now: () => clock.now,
            sleep: async ms => {
                slept.push(ms);
                clock.now += ms;
            },
        });
        return { clock, slept, withdrawal };
    }

    it("does not wait before any device closed", async () => {
        const { slept, withdrawal } = withdrawalAt(0);

        await withdrawal.recordsExpired();

        expect(slept).deep.equal([]);
    });

    it("waits for the rest of the record lifetime", async () => {
        const { clock, slept, withdrawal } = withdrawalAt(5_000);
        withdrawal.deviceClosed();
        clock.now += 200;

        await withdrawal.recordsExpired();

        expect(slept).deep.equal([WITHDRAWN_RECORD_LIFETIME_MS - 200]);
    });

    it("does not wait once the record lifetime has passed", async () => {
        const { clock, slept, withdrawal } = withdrawalAt(5_000);
        withdrawal.deviceClosed();
        clock.now += WITHDRAWN_RECORD_LIFETIME_MS;

        await withdrawal.recordsExpired();

        expect(slept).deep.equal([]);
    });

    it("measures from the device closed last", async () => {
        const { clock, slept, withdrawal } = withdrawalAt(0);
        withdrawal.deviceClosed();
        clock.now += 1_000;
        withdrawal.deviceClosed();

        await withdrawal.recordsExpired();

        expect(slept).deep.equal([WITHDRAWN_RECORD_LIFETIME_MS]);
    });
});
