/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Duration, Environment, ImplementationError, Millis } from "@matter/main";
import { CommissionableMdnsScanner, MdnsService, type CommissionableDevice } from "@matter/main/protocol";
import type { CertDevice, CheckRecord } from "@matter/testing";
import {
    assertCheckWindow,
    checkCommissionable,
    checkOperationalRecords,
    type ExpectationResult,
    MdnsMark,
} from "./mdns-evidence.js";

export { MdnsMark } from "./mdns-evidence.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export interface MdnsExpectations {
    /** How many of `options.operationalInstanceName` currently answer for their `_matter._tcp` SRV record. */
    operationalRecords?: number;
    /**
     * Whether `device`'s own discriminator is currently advertised under `_matterc._udp`, by one of the instances
     * `options.commissionableInstanceNames` names if it names any.
     */
    commissionable?: boolean;
}

/** What the `commissionable` expectation needs from a {@link CertDevice}. */
export interface CommissionableIdentity {
    commissioning: { discriminator: number };
}

/**
 * Marks now as the point from which a later {@link expectMdns} call given it as `options.since` counts evidence.
 * Take it before the action the check proves, so a goodbye the device sends during that action is seen.
 *
 * The mark belongs to the current `MdnsService`; a check given a mark from a service that was closed since throws
 * `ImplementationError`.
 */
export async function markMdns(): Promise<MdnsMark> {
    const mdns = Environment.default.get(MdnsService);
    await mdns.construction;
    return MdnsMark.take(mdns.names);
}

/**
 * Observes mDNS for `device`'s network-visible state, resolving once every requested expectation in
 * `expectations` matches or `options.timeoutMs` elapses.
 *
 * **Only evidence received in the window counts, never a record that was only cached before it.** The checks query
 * the instances without known answers, so a live device answers even while the shared cache holds its records:
 *
 * - Presence (`commissionable: true`, `operationalRecords: n > 0`) needs an answer received at or after
 *   `options.since` (default: the call's start). It settles as soon as every expected instance answered.
 * - Absence (`commissionable: false`, `operationalRecords: 0`) settles on the state at the end of the window, which
 *   must be at least 4 s. Answers count from 1 s after the call's start, inclusive; an earlier one may reply to a
 *   query sent before the call. An instance is withdrawn when an SRV goodbye received after `options.since` retracted
 *   its last counted answer, or when 2 queries sent after that answer went unanswered, the last of them 1.5 s or more
 *   after it (with no counted answer: after the 1 s point). Two queries, because RFC 6762 §6 lets a live device hold
 *   back an answer for one second after its last one. Otherwise the instance is not withdrawn. Take `since` with
 *   {@link markMdns} before the action under test to see the goodbye the device sent during it.
 *
 * The detail names per instance what decided it: when it answered, the SRV goodbye, the unanswered queries, or that
 * there was neither an answer nor enough queries.
 *
 * `commissionable` is scoped to `device` by `device.commissioning.discriminator`: an instance counts when the
 * discriminator's `_L<d>` subtype PTR points to it or its TXT `D` names it. The discriminator alone also matches
 * another device that advertises it;
 * `options.commissionableInstanceNames` narrows the check to the DNS-SD instances a device names.
 *
 * `operationalRecords` needs `options.operationalInstanceName`: attributing an operational `_matter._tcp`
 * SRV record to a specific node needs its compressed fabric id and assigned node id, and {@link CertDevice}
 * exposes neither (only pre-commissioning `commissioning.discriminator`/`passcode`) — a network-wide scan
 * for "any operational SRV record" is not a usable proxy for "this device's" once other Matter traffic is on
 * the network (verified: a real interface saw dozens of unrelated operational instances). A commissioned
 * node's own {@link CertNodeApi.operationalMdnsInstanceName} (on `ControllerAdapter.node(ref)`) gives the
 * exact instance name to check instead; a step must obtain and pass it explicitly. A device commissioned onto
 * several fabrics advertises one instance per fabric, so `operationalInstanceName` also accepts an array —
 * `operationalRecords: n` then means exactly `n` of the given instance names answer. A count below the number of
 * names holds the whole window.
 *
 * Never throws for a mismatch — returns a `"fail"` {@link CheckRecord} instead, so a step decides whether
 * the mismatch aborts the step (by asserting on the result) or is itself the condition under test.
 *
 * @throws ImplementationError when no expectation is given, `operationalRecords` comes without instance names, or an
 * absence window is shorter than 4 s
 */
export async function expectMdns(
    device: CommissionableIdentity,
    expectations: MdnsExpectations,
    options?: {
        timeoutMs?: number;
        operationalInstanceName?: string | string[];
        commissionableInstanceNames?: string[];
        since?: MdnsMark;
    },
): Promise<CheckRecord> {
    if (expectations.commissionable === undefined && expectations.operationalRecords === undefined) {
        throw new ImplementationError("expectMdns requires at least one of commissionable/operationalRecords");
    }

    const timeout = Millis(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const since = options?.since;
    const { commissionable, operationalRecords } = expectations;
    let instanceNames: string[] | undefined;
    if (operationalRecords !== undefined) {
        const { operationalInstanceName } = options ?? {};
        if (operationalInstanceName === undefined) {
            throw new ImplementationError(
                "expectMdns requires options.operationalInstanceName to check operationalRecords — obtain it " +
                    "from ControllerAdapter.node(ref).operationalMdnsInstanceName() once the node is commissioned",
            );
        }
        instanceNames = Array.isArray(operationalInstanceName) ? operationalInstanceName : [operationalInstanceName];
        if (instanceNames.length === 0) {
            throw new ImplementationError(
                "expectMdns requires at least one operationalInstanceName to check operationalRecords",
            );
        }
        assertCheckWindow(operationalRecords > 0, timeout);
    }
    if (commissionable !== undefined) {
        assertCheckWindow(commissionable, timeout);
    }

    const mdns = Environment.default.get(MdnsService);
    await mdns.construction;
    const names = mdns.names;

    const checks = new Array<Promise<ExpectationResult>>();
    if (commissionable !== undefined) {
        checks.push(
            checkCommissionable(
                names,
                device.commissioning.discriminator,
                commissionable,
                timeout,
                options?.commissionableInstanceNames ?? [],
                since,
            ),
        );
    }
    if (operationalRecords !== undefined && instanceNames !== undefined) {
        checks.push(checkOperationalRecords(names, operationalRecords, instanceNames, timeout, since));
    }

    // Every check runs to its end before a failure of one is thrown, so none outlives the call
    const settled = await Promise.allSettled(checks);
    const results = settled.map(outcome => {
        if (outcome.status === "rejected") {
            throw outcome.reason;
        }
        return outcome.value;
    });
    return {
        type: "network",
        verdict: results.every(result => result.matched) ? "pass" : "fail",
        detail: results.map(result => result.detail).join("; "),
    };
}

/**
 * The first commissionable record for `discriminator` that `accept` takes, or `undefined` if none arrives
 * within `timeout`. Records already in the shared cache are offered first, so `accept` is how a caller
 * tells the device it means from an earlier one that advertised the same discriminator.
 */
export async function discoverCommissionable(
    discriminator: number,
    timeout: Duration,
    accept: (device: CommissionableDevice) => boolean = () => true,
): Promise<CommissionableDevice | undefined> {
    const mdns = Environment.default.get(MdnsService);
    await mdns.construction;
    const scanner = new CommissionableMdnsScanner(mdns.names);
    try {
        let found: CommissionableDevice | undefined;
        let resolveEarly!: () => void;
        const earlySignal = new Promise<void>(resolve => (resolveEarly = resolve));

        await scanner.findCommissionableDevicesContinuously(
            { longDiscriminator: discriminator },
            device => {
                if (found === undefined && accept(device)) {
                    found = device;
                    resolveEarly();
                }
            },
            timeout,
            earlySignal,
        );
        return found;
    } finally {
        await scanner.close();
    }
}
