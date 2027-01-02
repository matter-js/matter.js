/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ValueSupervisor } from "#behavior/supervision/ValueSupervisor.js";
import { NetworkRuntime } from "#behavior/system/network/NetworkRuntime.js";
import type { ServerNetworkRuntime } from "#behavior/system/network/ServerNetworkRuntime.js";
import { BasicInformationBehavior } from "#behaviors/basic-information";
import { NetworkCommissioningServer } from "#behaviors/network-commissioning";
import { TimeSynchronizationBehavior } from "#behaviors/time-synchronization";
import type { Endpoint } from "#endpoint/Endpoint.js";
import type { NodeLifecycle } from "#node/NodeLifecycle.js";
import { InteractionServer } from "#node/server/InteractionServer.js";
import {
    Bytes,
    Duration,
    Hours,
    ImplementationError,
    ipv4ToBytes,
    ipv6ToBytes,
    Logger,
    type MaybePromise,
    Millis,
    Minutes,
    Network,
    Seconds,
    Time,
    type Timer,
    Timespan,
    type Timestamp,
    UINT16_MAX,
    UINT32_MAX,
} from "@matter/general";
import { FieldElement, Specification } from "@matter/model";
import { assertRemoteActor, MdnsService, SessionManager, Val } from "@matter/protocol";
import {
    CommandId,
    DEFAULT_MAX_PATHS_PER_INVOKE,
    FabricIndex,
    Status,
    StatusResponseError,
    TlvInvokeResponse,
    TlvOfModel,
} from "@matter/types";
import { GeneralDiagnostics } from "@matter/types/clusters/general-diagnostics";
import { GeneralDiagnosticsBehavior } from "./GeneralDiagnosticsBehavior.js";

const logger = Logger.get("GeneralDiagnosticsServer");

// Enable DataModelTest feature by default because we use MaxPathsPerInvoke > 1 by default
const Base = GeneralDiagnosticsBehavior.with(GeneralDiagnostics.Feature.DataModelTest);

// Enhance the Schema to store the real operational hours counter we internally use and persist this
const schema = Base.schema.extend(
    {},
    FieldElement({ name: "totalOperationalHoursCounter", type: "uint64", quality: "N", conformance: "M" }),
);

/**
 * The node's System Time: time since the node came online, or zero while it is offline.
 *
 * UpTime and the SystemTimeMs of TimeSnapshot both read this, so they share one base.
 *
 * Takes whichever clock elapsed more so a suspend (wall clock advances, monotonic clock does not) is counted.  A
 * forward wall-clock step is folded in the same way, which can make the value run ahead of real elapsed time; accepted
 * since it has no deadline consequences.  The high-water mark then keeps a later backward step from lowering what was
 * already reported.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.12.6.3
 */
function systemTime(internal: GeneralDiagnosticsServer.Internal): Duration {
    const { onlineAtUs, onlineAtMs } = internal;
    if (onlineAtUs === undefined || onlineAtMs === undefined) {
        return 0;
    }

    const elapsed = Duration.max(
        Duration.max(elapsedSince(onlineAtUs, Time.nowUs), elapsedSince(onlineAtMs, Time.nowMs)),
        internal.systemTimeHighWaterMark,
    );
    internal.systemTimeHighWaterMark = elapsed;
    return elapsed;
}

/**
 * Time elapsed between {@link start} and {@link end}, floored at zero.
 *
 * A backward wall-clock step (e.g. an NTP correction) would otherwise make this negative, which would push the
 * persisted operational-hours counter below its uint64 minimum and make upTime negative.
 */
function elapsedSince(start: Timestamp, end: Timestamp): Duration {
    return Duration.max(0, Timespan(start, end).duration);
}

const ENABLE_KEY_LENGTH = 16;

function isAllZero(bytes: Bytes) {
    return Bytes.of(bytes).every(byte => byte === 0);
}

/**
 * Compares the whole key in constant time, so the response time does not reveal how many leading bytes matched.  Keys
 * of any length other than 16 bytes never match.
 */
function enableKeysMatch(received: Bytes, configured: Bytes) {
    const a = Bytes.of(received);
    const b = Bytes.of(configured);
    if (a.length !== ENABLE_KEY_LENGTH || b.length !== ENABLE_KEY_LENGTH) {
        return false;
    }
    let difference = 0;
    for (let i = 0; i < ENABLE_KEY_LENGTH; i++) {
        difference |= a[i] ^ b[i];
    }
    return difference === 0;
}

/**
 * This is the default server implementation of GeneralDiagnosticsBehavior.
 *
 * The implementation provides convenience methods to register and clear hardware, radio, and network faults and to
 * handle test Event triggers.
 *
 * To handle test Event triggers please override the triggerTestEvent method. If these test events are used in
 * certification please also set the EnableKey in the enhanced state as `deviceTestEnableKey` before the behavior
 * initializes.  The testEventTriggersEnabled attribute follows from that key: it is true exactly when the key is not
 * all zeros.
 *
 * To register or clear hardware, radio, and network faults, please use the provided convenience methods:
 * * registerHardwareFault and clearHardwareFault
 * * registerRadioFault and clearRadioFault
 * * registerNetworkFault and clearNetworkFault
 * If you want to send events when faults are registered or cleared you need to enable these events when the Root
 * Endpoint gets initialized.
 */
export class GeneralDiagnosticsServer extends Base {
    declare protected internal: GeneralDiagnosticsServer.Internal;
    declare readonly state: GeneralDiagnosticsServer.State;
    static override readonly schema = schema;

    override initialize() {
        const { deviceTestEnableKey } = this.state;
        const testEventTriggersEnabled = !isAllZero(deviceTestEnableKey);
        if (this.state.testEventTriggersEnabled && !testEventTriggersEnabled) {
            throw new ImplementationError("Test event triggers are enabled but no deviceTestEnableKey is set.");
        }
        if (testEventTriggersEnabled && deviceTestEnableKey.byteLength !== ENABLE_KEY_LENGTH) {
            throw new ImplementationError(
                `The deviceTestEnableKey must be ${ENABLE_KEY_LENGTH} bytes long, but it has ${deviceTestEnableKey.byteLength}.`,
            );
        }
        this.state.testEventTriggersEnabled = testEventTriggersEnabled;
        if (testEventTriggersEnabled) {
            logger.warn("Test event triggers are enabled. Make sure to disable them in production.");
        }

        if (this.state.rebootCount === undefined) {
            this.state.rebootCount = 0;
        } else {
            this.state.rebootCount++;
        }

        const lifecycle = this.endpoint.lifecycle as NodeLifecycle;
        this.reactTo(lifecycle.online, this.#online, { lock: true });
        this.reactTo(lifecycle.goingOffline, this.#goingOffline, { lock: true });
        this.reactTo(this.env.get(Network).interfacesChanged, this.#interfacesChanged, {
            lock: true,
            offline: true,
        });

        this.maybeReactTo(this.events.activeHardwareFaults$Changed, this.#triggerActiveHardwareFaultsChangedEvent);

        this.maybeReactTo(this.events.activeRadioFaults$Changed, this.#triggerActiveRadioFaultsChangedEvent);

        this.maybeReactTo(this.events.activeNetworkFaults$Changed, this.#triggerActiveNetworkFaultsChangedEvent);
    }

    /**
     * DataModelTest is mandatory above a maxPathsPerInvoke of one.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.12.4.1
     * @throws {@link ImplementationError} if the feature is absent above a maxPathsPerInvoke of one
     */
    #assertDataModelTest() {
        const maxPathsPerInvoke =
            this.endpoint.maybeStateOf(BasicInformationBehavior)?.maxPathsPerInvoke ?? DEFAULT_MAX_PATHS_PER_INVOKE;

        if (!this.features.dataModelTest) {
            if (maxPathsPerInvoke > 1) {
                throw new ImplementationError(
                    `The DataModelTest feature is mandatory with a maxPathsPerInvoke of ${maxPathsPerInvoke}; select it with GeneralDiagnosticsServer.with("DataModelTest") or set maxPathsPerInvoke to 1`,
                );
            }
            return;
        }

        if (maxPathsPerInvoke === 1) {
            logger.info(
                "The DataModelTest feature is enabled but is only required when maxPathsPerInvoke is greater than 1; disable it with GeneralDiagnosticsServer.with() if you do not want to advertise it",
            );
        }
    }

    /**
     * The gate of both test commands, so the commands accept exactly when testEventTriggersEnabled reports true.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.12.7.1.1, § 11.12.7.4
     * @throws {@link StatusResponseError} with CONSTRAINT_ERROR if test event triggers are disabled, or the key is all
     *   zeros or does not match
     */
    #assertEnableKey(enableKey: Bytes) {
        if (!this.state.testEventTriggersEnabled) {
            throw new StatusResponseError("Test event triggers are disabled", Status.ConstraintError);
        }
        if (isAllZero(enableKey)) {
            throw new StatusResponseError("Invalid test enable key, all zeros", Status.ConstraintError);
        }
        if (!enableKeysMatch(enableKey, this.state.deviceTestEnableKey)) {
            throw new StatusResponseError("Invalid test enable key", Status.ConstraintError);
        }
    }

    override testEventTrigger({ eventTrigger, enableKey }: GeneralDiagnostics.TestEventTriggerRequest): MaybePromise {
        this.#assertEnableKey(enableKey);

        this.triggerTestEvent(eventTrigger);
    }

    protected triggerTestEvent(eventTrigger: number | bigint) {
        throw new StatusResponseError(`Unsupported test event trigger ${eventTrigger}`, Status.InvalidCommand);
    }

    override timeSnapshot(): MaybePromise<GeneralDiagnostics.TimeSnapshotResponse> {
        const time = Time.nowMs;

        // TC_DGGEN_2_4.py fails us if we set this without TimeSynchronizationCluster support.  Spec is worded poorly
        // but my read of "SHALL only if" is "may not unless" and not "SHALL if and only if".  But conforming to tests
        // for now
        const posixTimeMs =
            this.agent.has(TimeSynchronizationBehavior) &&
            this.agent.get(TimeSynchronizationBehavior).state.utcTime !== null
                ? time
                : null;

        return {
            systemTimeMs: Math.floor(systemTime(this.internal)),
            posixTimeMs,
        };
    }

    override payloadTestRequest({
        enableKey,
        value,
        count,
    }: GeneralDiagnostics.PayloadTestRequest): MaybePromise<GeneralDiagnostics.PayloadTestResponse> {
        this.#assertEnableKey(enableKey);

        const payload = new Uint8Array(count).fill(value);

        // In our case encoding is done completely on an upper layer, so we need to build a dummy single response to get the size
        // Formal note: This is not 100% accurate and we might be some bytes to huge (moreChunkedMessages, commandRef)
        // but near enough
        const responseSize = TlvInvokeResponse.encode({
            suppressResponse: false,
            interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
            moreChunkedMessages: true,
            invokeResponses: [
                {
                    command: {
                        commandPath: {
                            endpointId: this.endpoint.number,
                            clusterId: GeneralDiagnostics.id,
                            commandId: CommandId(0x04), // Hardcode for now
                        },
                        commandRef: 0,
                        commandFields: TlvOfModel(
                            GeneralDiagnostics.schema.commands.require("PayloadTestResponse"),
                        ).encodeTlv({
                            payload,
                        }),
                    },
                },
            ],
        }).byteLength;

        assertRemoteActor(this.context);
        const { exchange } = this.context;

        if (responseSize > exchange.maxPayloadSize) {
            throw new StatusResponseError("Response too large", Status.ResourceExhausted);
        }

        return {
            payload,
        };
    }

    /**
     * Register a hardware fault. This convenience method updates the activeHardwareFaults attribute and sends out the
     * HardwareFaultChange event. Make sure to clear the fault when it is resolved.
     * This method requires that the activeHardwareFaults attribute is activated when the cluster gets initialized.
     *
     * @param faultType The hardware fault to register.
     */
    registerHardwareFault(faultType: GeneralDiagnostics.HardwareFault) {
        const currentFaults = this.requireAttributeEnabled("activeHardwareFaults");
        if (!currentFaults.includes(faultType)) {
            this.state.activeHardwareFaults = [...currentFaults, faultType];
        }
    }

    /**
     * Clear a hardware fault. This convenience method updates the activeHardwareFaults attribute and sends out the
     * HardwareFaultChange event.
     *
     * @param faultType The hardware fault to clear.
     */
    clearHardwareFault(faultType: GeneralDiagnostics.HardwareFault) {
        const currentFaults = this.requireAttributeEnabled("activeHardwareFaults");
        this.state.activeHardwareFaults = currentFaults.filter(fault => fault !== faultType);
    }

    #triggerActiveHardwareFaultsChangedEvent(
        current: GeneralDiagnostics.HardwareFault[],
        previous: GeneralDiagnostics.HardwareFault[],
    ) {
        this.events.hardwareFaultChange?.emit(
            {
                current,
                previous,
            },
            this.context,
        );
    }

    /**
     * Register a radio fault. This convenience method updates the activeRadioFaults attribute and sends out the
     * RadioFaultChange event. Make sure to clear the fault when it is resolved.
     * This method requires that the activeRadioFaults attribute is activated when the cluster gets initialized.
     *
     * @param faultType The radio fault to register.
     */
    registerRadioFault(faultType: GeneralDiagnostics.RadioFault) {
        const currentFaults = this.requireAttributeEnabled("activeRadioFaults");
        if (!currentFaults.includes(faultType)) {
            this.state.activeRadioFaults = [...currentFaults, faultType];
        }
    }

    /**
     * Clear a radio fault. This convenience method updates the activeRadioFaults attribute and sends out the
     * RadioFaultChange event.
     *
     * @param faultType The radio fault to clear.
     */
    clearRadioFault(faultType: GeneralDiagnostics.RadioFault) {
        const currentFaults = this.requireAttributeEnabled("activeRadioFaults");
        this.state.activeRadioFaults = currentFaults.filter(fault => fault !== faultType);
    }

    #triggerActiveRadioFaultsChangedEvent(
        current: GeneralDiagnostics.RadioFault[],
        previous: GeneralDiagnostics.RadioFault[],
    ) {
        this.events.radioFaultChange?.emit(
            {
                current,
                previous,
            },
            this.context,
        );
    }

    /**
     * Register a network fault. This convenience method updates the activeNetworkFaults attribute and sends out the
     * NetworkFaultChange event. Make sure to clear the fault when it is resolved.
     * This method requires that the activeNetworkFaults attribute is activated when the cluster gets initialized.
     *
     * @param faultType The network fault to register.
     */
    registerNetworkFault(faultType: GeneralDiagnostics.NetworkFault) {
        const currentFaults = this.requireAttributeEnabled("activeNetworkFaults");
        if (!currentFaults.includes(faultType)) {
            this.state.activeNetworkFaults = [...currentFaults, faultType];
        }
    }

    /**
     * Clear a network fault. This convenience method updates the activeNetworkFaults attribute and sends out the
     * NetworkFaultChange event.
     *
     * @param faultType The network fault to clear.
     */
    clearNetworkFault(faultType: GeneralDiagnostics.NetworkFault) {
        const currentFaults = this.requireAttributeEnabled("activeNetworkFaults");
        this.state.activeNetworkFaults = currentFaults.filter(fault => fault !== faultType);
    }

    #triggerActiveNetworkFaultsChangedEvent(
        current: GeneralDiagnostics.NetworkFault[],
        previous: GeneralDiagnostics.NetworkFault[],
    ) {
        this.events.networkFaultChange?.emit(
            {
                current,
                previous,
            },
            this.context,
        );
    }

    async #online() {
        this.#assertDataModelTest();

        this.events.bootReason.emit(
            { bootReason: this.state.bootReason ?? GeneralDiagnostics.BootReason.Unspecified },
            this.context,
        );

        // Update the timestamps now that node is really online.
        const now = Time.nowUs;
        this.internal.lastTotalOperationalHoursCounterUpdateTime = now;
        this.internal.onlineAtUs = now;
        this.internal.onlineAtMs = Time.nowMs;
        this.internal.systemTimeHighWaterMark = 0;

        this.internal.lastTotalOperationalHoursTimer?.stop();
        this.internal.lastTotalOperationalHoursTimer = this.periodicReactorTimer(
            "GeneralDiagnostics.operationalHours",
            Minutes(5),
            this.#updateTotalOperationalHoursCounter,
            { lock: true },
        ).start();

        await this.#updateNetworkList();
    }

    #goingOffline() {
        if (this.internal.onlineAtUs === undefined) {
            return;
        }
        this.internal.lastTotalOperationalHoursTimer?.stop();
        this.#updateTotalOperationalHoursCounter();
        this.internal.onlineAtUs = undefined;
        this.internal.onlineAtMs = undefined;
    }

    async #interfacesChanged() {
        // The network runtime exists only between start and stop, and coming online reads the interfaces again
        if (!this.env.has(NetworkRuntime)) {
            return;
        }
        try {
            await this.#updateNetworkList();
        } catch (error) {
            logger.warn("Cannot update the network interfaces after an interface change", error);
        }
    }

    #updateTotalOperationalHoursCounter() {
        const now = Time.nowUs;
        const elapsedTime = elapsedSince(this.internal.lastTotalOperationalHoursCounterUpdateTime, now);
        // The field is a persisted uint64, so floor the fractional milliseconds Time.nowUs contributes.
        this.state.totalOperationalHoursCounter = Millis(
            Math.floor(this.state.totalOperationalHoursCounter + elapsedTime),
        );
        this.internal.lastTotalOperationalHoursCounterUpdateTime = now;
    }

    async #updateNetworkList() {
        await using services = this.env.asDependent();
        const mdnsService = services.get(MdnsService);
        const mdnsLimitedToNetworkInterfaces = mdnsService.limitedToNetInterface;

        const networkRuntime = this.env.get(NetworkRuntime) as ServerNetworkRuntime;
        const systemNetworkInterfaces = await networkRuntime.getNetworkInterfaces();

        // Determine the network type for all interfaces based on the Network Commissioning Server on the root endpoint
        // TODO: Find a way if needed to handle devices connected with multiple technologies and report that correctly
        //       but irrelevant for now because noone expects that (including chip)
        let networkType = GeneralDiagnostics.InterfaceType.Ethernet;
        if (this.endpoint.behaviors.has(NetworkCommissioningServer)) {
            const networkCommissioning = this.agent.get(NetworkCommissioningServer);
            if (
                "wiFiNetworkInterface" in networkCommissioning.features &&
                networkCommissioning.features.wiFiNetworkInterface
            ) {
                networkType = GeneralDiagnostics.InterfaceType.WiFi;
            } else if (
                "threadNetworkInterface" in networkCommissioning.features &&
                networkCommissioning.features.threadNetworkInterface
            ) {
                networkType = GeneralDiagnostics.InterfaceType.Thread;
            }
        }

        // If we only announce on one network interface, also consider this onw as only operational one (because noone
        // else should connect to the others even if we listen
        const isOperationalReachable =
            mdnsLimitedToNetworkInterfaces === undefined
                ? () => true
                : (name: string) => {
                      return name === mdnsLimitedToNetworkInterfaces;
                  };

        // Filter all unassigned MACs out, sort operational on top, limit to 8 entries and map to the required format.
        this.state.networkInterfaces = systemNetworkInterfaces
            .filter(({ mac }) => mac !== "00:00:00:00:00:00")
            .sort(({ name: nameA }, { name: nameB }) => {
                // sort operational entries on top, others to bottom
                if (isOperationalReachable(nameA) && !isOperationalReachable(nameB)) {
                    return -1;
                }
                if (!isOperationalReachable(nameA) && isOperationalReachable(nameB)) {
                    return 1;
                }
                return 0;
            })
            .slice(0, 8)
            .map(({ name, mac, ipV4, ipV6, type }) => ({
                name: Bytes.truncateUtf8(name, 32),
                isOperational: isOperationalReachable(name),
                offPremiseServicesReachableIPv4: null, // null means unknown or not supported
                offPremiseServicesReachableIPv6: null, // null means unknown or not supported
                hardwareAddress: Bytes.fromHex(mac.replace(/[^\da-f]/gi, "")),
                iPv4Addresses: ipV4.slice(0, 4).map(ip => ipv4ToBytes(ip)),
                iPv6Addresses: ipV6.slice(0, 8).map(ip => ipv6ToBytes(ip)),
                type: type ?? networkType,
            }));
    }
}

export namespace GeneralDiagnosticsServer {
    export class Internal {
        /** Last time the total operational hours counter was updated, on the monotonic clock ({@link Time.nowUs}). */
        lastTotalOperationalHoursCounterUpdateTime = Time.nowUs;

        /** Timer to update the total operational hours counter every 5 minutes. */
        lastTotalOperationalHoursTimer: Timer | undefined;

        /**
         * Time the node came online, on the monotonic clock ({@link Time.nowUs}); used for {@link systemTime}.
         *
         * Unlike {@link NodeLifecycle.onlineAt}, which is a wall-clock {@link Date}, this is unaffected by a clock
         * step where {@link Time.nowUs} is monotonic.  Where it falls back to the wall clock, a step still moves
         * upTime, and only the clamp keeps it from going negative.
         */
        onlineAtUs: Timestamp | undefined;

        /**
         * Time the node came online, on the wall clock ({@link Time.nowMs}); used for {@link systemTime}.
         *
         * Where the monotonic clock does not advance while the host is suspended (Node on Linux, and several other
         * runtimes), {@link onlineAtUs} alone would stop counting upTime for the duration of a suspend.  Comparing
         * against this wall-clock timestamp folds suspend time back in wherever the wall clock actually advanced past
         * it.
         */
        onlineAtMs: Timestamp | undefined;

        /**
         * Highest System Time computed since the node came online.
         *
         * A suspend makes {@link onlineAtMs}'s elapsed time jump ahead of {@link onlineAtUs}'s; a later backward
         * wall-clock step (an NTP correction) must not then make upTime or SystemTimeMs, already reported at the
         * higher value, go down again.
         */
        systemTimeHighWaterMark: Duration = 0;
    }

    export class State extends Base.State {
        /** Internal counter of the total time, updated every 5 minutes. */
        totalOperationalHoursCounter: Duration = 0;

        /**
         * The 16-byte EnableKey of the test commands.  The default of all zeros disables them.  testEventTriggersEnabled
         * is derived from this key when the behavior initializes, so a key set later leaves the commands disabled.
         */
        deviceTestEnableKey: Bytes = new Uint8Array(ENABLE_KEY_LENGTH);

        [Val.properties](endpoint: Endpoint, session: ValueSupervisor.Session) {
            // Invoked on the underlying state, so read our own values from here.  Reading them via the endpoint would
            // require naming this behavior's type, and a type naming features the application did not select is absent
            const state = this;

            return {
                /**
                 * Report uptime
                 *
                 * This value is not available for subscription so we compute dynamically.
                 *
                 * As of 1.4 the spec does not specify what should be considered the "start time" for computing uptime.
                 * They just say "since the device's last reboot".  This could be from power on, or from when the device
                 * is first usable by a user, when it's first available online, etc.
                 *
                 * The tests however expect uptime to reset after factory reset.  So we consider "time brought online"
                 * our boot time.
                 */
                get upTime() {
                    return Seconds.of(systemTime(endpoint.behaviors.internalsOf(GeneralDiagnosticsServer)));
                },

                /**
                 * Dynamically calculate the operating Hours from our internal counter. This is ok because the attribute
                 * is not send out via subscriptions anyway.
                 */
                get totalOperationalHours() {
                    const { lastTotalOperationalHoursCounterUpdateTime } =
                        endpoint.behaviors.internalsOf(GeneralDiagnosticsServer);

                    const timeSinceLastUpdate = elapsedSince(lastTotalOperationalHoursCounterUpdateTime, Time.nowUs);

                    const timeAsOfLastUpdate = state.totalOperationalHoursCounter;

                    const totalOperationalTime = Millis(timeAsOfLastUpdate + timeSinceLastUpdate);

                    return Hours.of(totalOperationalTime);
                },

                /**
                 * Dynamically compute device load metrics (Matter 1.6, cluster rev 3) from InteractionServer counters
                 * and SessionManager.  Quality "C" means changes are not pushed to subscribers; clients re-read.
                 *
                 * Returns a zeroed struct before the interaction server is online (so the attribute appears in the
                 * attributeList).  Throws if the node is online but the required services are unexpectedly absent.
                 */
                get deviceLoadStatus() {
                    const isOnline = (endpoint.lifecycle as NodeLifecycle).isOnline;

                    if (!endpoint.env.has(InteractionServer) || !endpoint.env.has(SessionManager)) {
                        if (isOnline) {
                            throw new StatusResponseError(
                                "DeviceLoadStatus unavailable: InteractionServer or SessionManager missing",
                                Status.Failure,
                            );
                        }
                        return {
                            currentSubscriptions: 0,
                            currentSubscriptionsForFabric: 0,
                            totalSubscriptionsEstablished: 0,
                            totalInteractionModelMessagesSent: 0,
                            totalInteractionModelMessagesReceived: 0,
                        };
                    }

                    const sessionManager = endpoint.env.get(SessionManager);
                    const { counters } = endpoint.env.get(InteractionServer);
                    const accessingFabric = session.fabric ?? FabricIndex.NO_FABRIC;

                    let currentSubscriptions = 0;
                    let currentSubscriptionsForFabric = 0;
                    for (const sess of sessionManager.registeredSessions) {
                        const count = sess.subscriptions.size;
                        currentSubscriptions += count;
                        if (sess.fabric?.fabricIndex === accessingFabric) {
                            currentSubscriptionsForFabric += count;
                        }
                    }

                    return {
                        currentSubscriptions: Math.min(currentSubscriptions, UINT16_MAX),
                        currentSubscriptionsForFabric: Math.min(currentSubscriptionsForFabric, UINT16_MAX),
                        totalSubscriptionsEstablished: Math.min(counters.totalSubscriptionsEstablished, UINT32_MAX),
                        totalInteractionModelMessagesSent: Math.min(
                            counters.totalInteractionModelMessagesSent,
                            UINT32_MAX,
                        ),
                        totalInteractionModelMessagesReceived: Math.min(
                            counters.totalInteractionModelMessagesReceived,
                            UINT32_MAX,
                        ),
                    };
                },
            };
        }
    }

    export declare const ExtensionInterface: {
        triggerTestEvent(eventTrigger: number | bigint): void;
        registerHardwareFault(faultType: GeneralDiagnostics.HardwareFault): void;
        registerRadioFault(faultType: GeneralDiagnostics.RadioFault): void;
        registerNetworkFault(faultType: GeneralDiagnostics.NetworkFault): void;
        clearHardwareFault(faultType: GeneralDiagnostics.HardwareFault): void;
        clearRadioFault(faultType: GeneralDiagnostics.RadioFault): void;
        clearNetworkFault(faultType: GeneralDiagnostics.NetworkFault): void;
    };
}
