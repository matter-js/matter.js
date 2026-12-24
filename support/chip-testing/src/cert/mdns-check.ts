/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Abort, type Duration, Environment, ImplementationError, Millis } from "@matter/main";
import { CommissionableMdnsScanner, MdnsService, type CommissionableDevice } from "@matter/main/protocol";
import type { CertDevice, CheckRecord } from "@matter/testing";
import {
    assertProbeOptions,
    commissionableTarget,
    MdnsControl,
    MIN_ABSENCE_WINDOW,
    operationalTarget,
    probeMdns,
    type MdnsProbeResult,
} from "./mdns-probe.js";

export { MdnsControl } from "./mdns-probe.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export interface MdnsExpectations {
    /**
     * How many of `options.operationalInstanceName` answer for their `_matter._tcp` SRV record: all of them, or 0 for
     * none.
     */
    operationalRecords?: number;
    /**
     * Whether `device`'s own discriminator is advertised under `_matterc._udp`, for presence by one of the instances
     * `options.commissionableInstanceNames` names if it names any.
     */
    commissionable?: boolean;
}

/** What the `commissionable` expectation needs from a {@link CertDevice}. */
export interface CommissionableIdentity {
    commissioning: { discriminator: number };
}

export interface MdnsCheckOptions {
    timeoutMs?: number;
    operationalInstanceName?: string | string[];
    /** Presence only; an absence check takes its scope from `control`. */
    commissionableInstanceNames?: string[];
    /** Absence only: the control of a presence check of the same targets, run before the action under test. */
    control?: MdnsControl;
    abort?: Abort.Signal;
}

/**
 * {@link checkMdns} for a caller that needs only the {@link CheckRecord}.
 *
 * @throws see {@link checkMdns}
 */
export async function expectMdns(
    device: CommissionableIdentity,
    expectations: MdnsExpectations,
    options?: MdnsCheckOptions,
): Promise<CheckRecord> {
    return (await checkMdns(device, expectations, options)).check;
}

/**
 * Probes mDNS on the wire for `device`'s network-visible state with {@link probeMdns}, whose JSDoc states the rule
 * that decides, and resolves once every expectation in `expectations` matches or `options.timeoutMs` elapses.
 *
 * - Presence (`commissionable: true`, `operationalRecords: n > 0`) returns, as `control`, what it proved.
 * - Absence (`commissionable: false`, `operationalRecords: 0`) needs that `control` from a presence check of the same
 *   targets, run before the action under test, and a window of at least {@link MIN_ABSENCE_WINDOW}.
 *
 * `commissionable` probes the `_L<d>` subtype PTR of `device.commissioning.discriminator`. For presence,
 * `options.commissionableInstanceNames` narrows the check to PTR answers naming one of these DNS-SD instances. An
 * absence check counts a PTR answer naming any instance, so a device that advertises again under a new name fails it,
 * and so does another device that advertises the same discriminator.
 *
 * `operationalRecords` needs `options.operationalInstanceName`: attributing an operational `_matter._tcp` SRV record
 * to a specific node needs its compressed fabric id and assigned node id, and {@link CertDevice} exposes neither. A
 * commissioned node's own {@link CertNodeApi.operationalMdnsInstanceName} (on `ControllerAdapter.node(ref)`) gives the
 * exact instance name. A device commissioned onto several fabrics advertises one instance per fabric, so
 * `operationalInstanceName` also accepts an array; `operationalRecords` is then their number or 0.
 *
 * Never throws for a mismatch — returns a `"fail"` {@link CheckRecord} instead, so a step decides whether the
 * mismatch aborts the step or is itself the condition under test.
 *
 * @throws ImplementationError when no expectation is given, `operationalRecords` comes without instance names or is
 * neither 0 nor their number, an absence check has no `options.control` or a window shorter than
 * {@link MIN_ABSENCE_WINDOW}, or `commissionable: false` comes with `options.commissionableInstanceNames`
 * @throws the reason of `options.abort` when it aborts the check
 */
export async function checkMdns(
    device: CommissionableIdentity,
    expectations: MdnsExpectations,
    options?: MdnsCheckOptions,
): Promise<{ check: CheckRecord; control: MdnsControl }> {
    if (expectations.commissionable === undefined && expectations.operationalRecords === undefined) {
        throw new ImplementationError("An mDNS check requires at least one of commissionable/operationalRecords");
    }

    const window = Millis(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const control = options?.control;
    const abort = options?.abort;
    const { commissionable, operationalRecords } = expectations;
    let instanceNames: string[] | undefined;
    if (operationalRecords !== undefined) {
        const { operationalInstanceName } = options ?? {};
        if (operationalInstanceName === undefined) {
            throw new ImplementationError(
                "An mDNS check requires options.operationalInstanceName to check operationalRecords — obtain it " +
                    "from ControllerAdapter.node(ref).operationalMdnsInstanceName() once the node is commissioned",
            );
        }
        instanceNames = Array.isArray(operationalInstanceName) ? operationalInstanceName : [operationalInstanceName];
        if (instanceNames.length === 0) {
            throw new ImplementationError(
                "An mDNS check requires at least one operationalInstanceName to check operationalRecords",
            );
        }
        if (operationalRecords !== 0 && operationalRecords !== instanceNames.length) {
            throw new ImplementationError(
                `An mDNS check proves that all or none of the operational instances answer; operationalRecords ` +
                    `${operationalRecords} is neither 0 nor ${instanceNames.length}`,
            );
        }
        assertProbeOptions(operationalRecords > 0, window, control);
    }
    const scope = options?.commissionableInstanceNames ?? [];
    if (commissionable !== undefined) {
        assertProbeOptions(commissionable, window, control);
        if (!commissionable && scope.length) {
            throw new ImplementationError(
                "A commissionable absence check takes its scope from options.control, not commissionableInstanceNames",
            );
        }
    }

    const mdns = Environment.default.get(MdnsService);
    await mdns.construction;
    const { socket } = mdns.names;

    const checks = new Array<Promise<{ what: string; result: MdnsProbeResult }>>();
    if (commissionable !== undefined) {
        const { discriminator } = device.commissioning;
        const target = commissionableTarget(discriminator, scope);
        const what =
            `commissionable (discriminator ${discriminator}` +
            `${scope.length ? `, instance ${scope.join(" or ")}` : ""})`;
        checks.push(
            probeMdns(socket, [target], { expectsLive: commissionable, window, control, abort }).then(result => ({
                what,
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
        check: {
            type: "network",
            verdict: results.every(({ result }) => result.matched) ? "pass" : "fail",
            detail: results.map(({ what, result }) => `${what}: ${result.detail}`).join("; "),
        },
        control: results.reduce((merged, { result }) => merged.with(result.control), new MdnsControl()),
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
