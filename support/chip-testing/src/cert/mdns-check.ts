/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Abort, Duration, Environment, ImplementationError, Millis } from "@matter/main";
import { CommissionableMdnsScanner, MdnsService, type CommissionableDevice } from "@matter/main/protocol";
import type { CertDevice, CheckRecord } from "@matter/testing";
import {
    assertProbeOptions,
    commissionableTarget,
    type MdnsProbeResult,
    operationalTarget,
    probeMdns,
} from "./mdns-probe.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export interface MdnsExpectations {
    /**
     * How many of `options.operationalInstanceName` answer for their `_matter._tcp` SRV record: all of them, or 0 for
     * none.
     */
    operationalRecords?: number;
    /**
     * Whether `device`'s own discriminator is advertised under `_matterc._udp`, by one of the instances
     * `options.commissionableInstanceNames` names if it names any.
     */
    commissionable?: boolean;
}

/** What the `commissionable` expectation needs from a {@link CertDevice}. */
export interface CommissionableIdentity {
    commissioning: { discriminator: number };
}

/** The result of {@link expectMdns}. */
export interface MdnsCheckRecord extends CheckRecord {
    /**
     * The probe targets that answered during the check: operational instance qnames and `_L<d>` subtype qnames, lower
     * case. A later absence check takes the record as `options.control`.
     */
    readonly answered: readonly string[];
}

/**
 * Probes mDNS on the wire for `device`'s network-visible state and resolves once every expectation in `expectations`
 * matches or `options.timeoutMs` elapses. The rule that decides is the one of {@link probeMdns}: only answers received
 * after the call started count, never a cached record.
 *
 * - Presence (`commissionable: true`, `operationalRecords: n > 0`) passes once every target answered.
 * - Absence (`commissionable: false`, `operationalRecords: 0`) needs `options.control`, the result of a presence check
 *   for the same names run before the action under test, and a window of at least 4 s. A name that did not answer the
 *   control fails the check.
 *
 * `commissionable` probes the `_L<d>` subtype PTR of `device.commissioning.discriminator`. The discriminator alone also
 * matches another device that advertises it; `options.commissionableInstanceNames` narrows the check to the PTR
 * answers that name one of these DNS-SD instances.
 *
 * `operationalRecords` needs `options.operationalInstanceName`: attributing an operational `_matter._tcp` SRV record
 * to a specific node needs its compressed fabric id and assigned node id, and {@link CertDevice} exposes neither. A
 * commissioned node's own {@link CertNodeApi.operationalMdnsInstanceName} (on `ControllerAdapter.node(ref)`) gives the
 * exact instance name. A device commissioned onto several fabrics advertises one instance per fabric, so
 * `operationalInstanceName` also accepts an array.
 *
 * Never throws for a mismatch — returns a `"fail"` {@link CheckRecord} instead, so a step decides whether the mismatch
 * aborts the step or is itself the condition under test.
 *
 * @throws ImplementationError when no expectation is given, `operationalRecords` comes without instance names or is
 * neither 0 nor their number, or an absence check has no `options.control` or a window shorter than 4 s
 * @throws the reason of `options.abort` when it aborts the check
 */
export async function expectMdns(
    device: CommissionableIdentity,
    expectations: MdnsExpectations,
    options?: {
        timeoutMs?: number;
        operationalInstanceName?: string | string[];
        commissionableInstanceNames?: string[];
        control?: MdnsCheckRecord;
        abort?: Abort.Signal;
    },
): Promise<MdnsCheckRecord> {
    if (expectations.commissionable === undefined && expectations.operationalRecords === undefined) {
        throw new ImplementationError("expectMdns requires at least one of commissionable/operationalRecords");
    }

    const window = Millis(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const control = options?.control?.answered;
    const abort = options?.abort;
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
        if (operationalRecords !== 0 && operationalRecords !== instanceNames.length) {
            throw new ImplementationError(
                `expectMdns checks that all or none of the operational instances answer; operationalRecords ` +
                    `${operationalRecords} is neither 0 nor ${instanceNames.length}`,
            );
        }
        assertProbeOptions(operationalRecords > 0, window, control);
    }
    if (commissionable !== undefined) {
        assertProbeOptions(commissionable, window, control);
    }

    const mdns = Environment.default.get(MdnsService);
    await mdns.construction;
    const { socket } = mdns.names;

    const checks = new Array<Promise<{ what: string; result: MdnsProbeResult }>>();
    if (commissionable !== undefined) {
        const { discriminator } = device.commissioning;
        const scope = options?.commissionableInstanceNames ?? [];
        const target = commissionableTarget(discriminator, scope);
        checks.push(
            probeMdns(socket, [target], { expectsLive: commissionable, window, control, abort }).then(result => ({
                what:
                    `commissionable (discriminator ${discriminator}` +
                    `${scope.length ? `, instance ${scope.join(" or ")}` : ""})`,
                result,
            })),
        );
    }
    if (operationalRecords !== undefined && instanceNames !== undefined) {
        const what = `operationalRecords ${operationalRecords} (${instanceNames.join(", ")})`;
        checks.push(
            probeMdns(socket, instanceNames.map(operationalTarget), {
                expectsLive: operationalRecords > 0,
                window,
                control,
                abort,
            }).then(result => ({ what, result })),
        );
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
        verdict: results.every(({ result }) => result.matched) ? "pass" : "fail",
        detail: results.map(({ what, result }) => `${what}: ${result.detail}`).join("; "),
        answered: results.flatMap(({ result }) => result.answered),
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
