/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ImplementationError, Millis, Seconds, type Timer } from "@matter/general";
import type { NodeLifecycle } from "@matter/main";
import { GeneralDiagnosticsServer } from "@matter/main/behaviors/general-diagnostics";
import { IcdManagementServer } from "@matter/main/behaviors/icd-management";
import { IcdManagement } from "@matter/main/clusters";
import { TestGeneralDiagnosticsServer } from "./TestGeneralDiagnosticsServer.js";

// ICD Management cluster test-event-trigger codes (cluster id 0x46 in the high 16 bits).
const ICD_ADD_ACTIVE_MODE = 0x0046000000000001n;
const ICD_REMOVE_ACTIVE_MODE = 0x0046000000000002n;
const ICD_INVALIDATE_HALF_COUNTER_VALUES = 0x0046000000000003n;
const ICD_INVALIDATE_ALL_COUNTER_VALUES = 0x0046000000000004n;
const ICD_DSLS_FORCE_SIT = 0x0046000000000006n;
const ICD_DSLS_WITHDRAW_SIT = 0x0046000000000007n;

/**
 * Root-endpoint behavior for the lit-icd test app. Two jobs:
 *  1. Map ICD TestEventTriggers onto the device-side ICD API.
 *  2. Drive a fixed idle↔active cadence so a registered client receives unsolicited Check-Ins. Production matter.js
 *     ICD is externally driven (never sleeps on its own), so this simulates the scheduled cycling that the CHIP SDK's
 *     ICDManager does natively. The cadence runs on our own timers — a bounded `activeModeDuration` active window then
 *     an `idleModeDuration` idle window — rather than the spec-layer `mayEnterIdleMode` signal, which inbound
 *     subscription traffic keeps deferring (so the device would otherwise never return to idle, and Check-Ins would
 *     not resume promptly after a subscription is torn down — see TC_ICDB_2_2).
 */
export class IcdTestEventServer extends TestGeneralDiagnosticsServer {
    declare protected internal: IcdTestEventServer.Internal;

    override initialize() {
        super.initialize();

        if (this.endpoint.behaviors.has(IcdManagementServer)) {
            const events = this.endpoint.eventsOf(IcdManagementServer);
            this.reactTo(events.activeModeEntered, this.#onActiveEntered, { lock: true });
            this.reactTo(events.idleModeEntered, this.#onIdleEntered, { lock: true });
            this.reactTo((this.endpoint.lifecycle as NodeLifecycle).goingOffline, this.#stopTimers, { lock: true });
        }
    }

    override triggerTestEvent(eventTrigger: number | bigint) {
        const code = BigInt(eventTrigger);
        switch (code) {
            case ICD_ADD_ACTIVE_MODE:
                this.internal.keepActive = true;
                this.agent.get(IcdManagementServer).requestActiveMode();
                return;
            case ICD_REMOVE_ACTIVE_MODE:
                this.internal.keepActive = false;
                return;
            // The amounts CHIP's CheckInCounter advances by: the next Check-In shows half the range used, or repeats
            // the counter of the one before
            case ICD_INVALIDATE_HALF_COUNTER_VALUES:
                this.#advanceCounter(0x7fffffff);
                return;
            case ICD_INVALIDATE_ALL_COUNTER_VALUES:
                this.#advanceCounter(0xffffffff);
                return;
            case ICD_DSLS_FORCE_SIT:
                this.agent.get(IcdManagementServer).setOperatingMode(IcdManagement.OperatingMode.Sit);
                return;
            case ICD_DSLS_WITHDRAW_SIT:
                this.agent.get(IcdManagementServer).withdrawForcedOperatingMode();
                return;
            default:
                // The back-off trigger (…05) is out of scope; delegate the rest to TestGeneralDiagnosticsServer (which
                // handles the reboot trigger and rejects anything unknown).
                super.triggerTestEvent(eventTrigger);
        }
    }

    #advanceCounter(by: number) {
        const counter = this.agent.get(IcdManagementServer).internal.icdCounter;
        if (counter === undefined) {
            throw new ImplementationError("ICD counter triggers need the Check-In Protocol feature");
        }
        counter.advance(by);
    }

    #onActiveEntered() {
        this.#armActiveWindow();
    }

    #armActiveWindow() {
        this.#stopTimers();
        const icd = this.agent.get(IcdManagementServer);
        this.internal.activeTimer = this.reactorTimer(
            "icd-test-active-window",
            Millis(icd.state.activeModeDuration),
            this.#onActiveWindowDone,
            { lock: true },
        ).start();
    }

    #onActiveWindowDone() {
        // AddActiveModeReq holds the device active: re-arm the active window instead of sleeping.
        if (this.internal.keepActive) {
            this.#armActiveWindow();
            return;
        }
        this.agent.get(IcdManagementServer).enterIdleMode();
    }

    #onIdleEntered() {
        this.#stopTimers();
        const icd = this.agent.get(IcdManagementServer);
        this.internal.idleTimer = this.reactorTimer(
            "icd-test-idle-window",
            Seconds(icd.state.idleModeDuration),
            this.#onIdleWindowDone,
            { lock: true },
        ).start();
    }

    #onIdleWindowDone() {
        this.agent.get(IcdManagementServer).requestActiveMode();
    }

    #stopTimers() {
        this.internal.activeTimer?.stop();
        this.internal.idleTimer?.stop();
        this.internal.activeTimer = undefined;
        this.internal.idleTimer = undefined;
    }

    override async [Symbol.asyncDispose]() {
        this.#stopTimers();
        await super[Symbol.asyncDispose]?.();
    }
}

export namespace IcdTestEventServer {
    export class Internal extends GeneralDiagnosticsServer.Internal {
        keepActive = false;
        activeTimer?: Timer;
        idleTimer?: Timer;
    }
}
