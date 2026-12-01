/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { certTest } from "@matter/testing";
import { checkMdns, expectMdns } from "../../src/cert/mdns-check.js";
import { CertCheckFailedError } from "../cert/tc-support.js";

const WITHDRAWAL_WINDOW_MS = 10_000;

certTest("FRAMEWORK-MDNS-CHECK", { plan: "n/a", pics: [], app: "all-clusters" })
    .step(1, "Uncommissioned DUT advertises commissionable via mDNS", async cx => {
        const th = cx.devices.th;

        const result = await expectMdns(th, { commissionable: true }, { timeoutMs: 15_000 });
        cx.recorder.check(result);

        if (result.verdict !== "pass") {
            throw new CertCheckFailedError(
                `Expected a commissionable mDNS advertisement, got ${JSON.stringify(result)}`,
            );
        }
    })
    .step(2, "Commissioned DUT answers for its operational mDNS record, withdrawn on decommission", async cx => {
        const dut = cx.controllers.dut;
        const th = cx.devices.th;

        const ref = await dut.commission({
            passcode: th.commissioning.passcode,
            discriminator: th.commissioning.discriminator,
        });

        // Leaving a fabric/session behind on this shared, host-network process can stall an
        // unrelated test's own commissioning/decommissioning later in the same run (see smoke.test.ts).
        let fabricLive = true;
        try {
            const operationalInstanceName = await dut.node(ref).operationalMdnsInstanceName();
            const { check: present, control } = await checkMdns(
                th,
                { operationalRecords: 1 },
                { timeoutMs: 15_000, operationalInstanceName },
            );
            cx.recorder.check(present);
            if (present.verdict !== "pass") {
                throw new CertCheckFailedError(
                    `Expected the operational mDNS record to answer, got ${JSON.stringify(present)}`,
                );
            }

            const liveContradictsAbsence = await expectMdns(
                th,
                { operationalRecords: 0 },
                { timeoutMs: WITHDRAWAL_WINDOW_MS, operationalInstanceName, control },
            );
            if (liveContradictsAbsence.verdict !== "fail") {
                throw new CertCheckFailedError(
                    "An absence check against a live record must fail, got " + JSON.stringify(liveContradictsAbsence),
                );
            }
            // Recorded as the pass it is for this step — the raw "fail" record would read as a
            // defect inside a passing step.
            cx.recorder.check({
                type: "network",
                verdict: "pass",
                detail: `absence check against a live record correctly failed (${liveContradictsAbsence.detail})`,
            });

            await dut.node(ref).decommission();
            fabricLive = false;

            const withdrawn = await expectMdns(
                th,
                { operationalRecords: 0 },
                { timeoutMs: WITHDRAWAL_WINDOW_MS, operationalInstanceName, control },
            );
            cx.recorder.check(withdrawn);
            if (withdrawn.verdict !== "pass") {
                throw new CertCheckFailedError(
                    `Expected the operational record withdrawn after decommission, got ${JSON.stringify(withdrawn)}`,
                );
            }
        } finally {
            if (fabricLive) {
                try {
                    await dut.node(ref).decommission();
                } catch (error) {
                    // Best-effort: the step's own failure is the one mocha must report
                    console.warn("FRAMEWORK-MDNS-CHECK could not decommission its fabric:", error);
                }
            }
        }
    });
