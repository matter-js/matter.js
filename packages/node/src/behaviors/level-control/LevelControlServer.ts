/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { ActionContext } from "#behavior/context/ActionContext.js";
import { Transitions } from "#behavior/Transitions.js";
import { ColorControlServer } from "#behaviors/color-control";
import { GeneralDiagnosticsBehavior } from "#behaviors/general-diagnostics";
import { OnOffServer } from "#behaviors/on-off";
import { ScenesManagementServer } from "#behaviors/scenes-management";
import { Endpoint } from "#endpoint/Endpoint.js";
import { AggregatorEndpoint } from "#endpoints/aggregator";
import { ServerNode } from "#node/ServerNode.js";
import {
    AsyncObservable,
    cropValueRange,
    type Duration,
    Identity,
    Logger,
    MaybePromise,
    Millis,
    Seconds,
    type Transaction,
    type Timestamp,
} from "@matter/general";
import { Val } from "@matter/protocol";
import { Status, StatusResponseError } from "@matter/types";
import { GeneralDiagnostics } from "@matter/types/clusters/general-diagnostics";
import { LevelControl } from "@matter/types/clusters/level-control";
import { LevelControlBehavior } from "./LevelControlBehavior.js";

const logger = Logger.get("LevelControlServer");

/**
 * What one transaction couples to the level.
 *
 * `turnsOff` records the direction of the latest level change, because only a change that ends at the minimum level
 * turns the device off, and the level itself is not there yet while a transition is underway.
 */
interface CouplingParticipant extends Transaction.Participant {
    turnsOff: boolean;
    colorTemperature: boolean;
}

function isCoupling(participant: Transaction.Participant): participant is CouplingParticipant {
    return "turnsOff" in participant && "colorTemperature" in participant;
}

const LevelControlBase = LevelControlBehavior.with(LevelControl.Feature.OnOff, LevelControl.Feature.Lighting);

/**
 * This is the default server implementation of {@link LevelControlBehavior}.
 *
 * You should use {@link LevelControlServer.with} to specialize the class for the features your implementation supports.
 *
 * This implementation includes all features of {@link LevelControl.Cluster} and all mandatory commands. It also handles
 * the OnOff cluster dependency and the ColorControl dependency as defined by the Matter specification.
 *
 * By default, this implementation ignores transition times and sets levels immediately.  You can set
 * {@link LevelControl.State#managedTransitionTimeHandling} to enable higher-level logic in Matter.js to manage level
 * changes.
 *
 * If your hardware supports transitions natively, you may override {@link createTransitions} to return a
 * {@link Transitions} implementation adapted to your hardware.  This allows matter.js to handle Matter requirements
 * such as remaining time and level reporting.
 *
 * Alternatively, you may override the following methods in this class to implement lower-level logic yourself.
 * Implementing a cluster in this way will disable much of the logic matter.js implements for you in the default
 * implementations.
 *
 * * {@link transition} is the generic method call for all below kind of transitions and contains the general transition logic
 * * {@link LevelControlBaseServer.moveToLevelLogic} moves the value to a defined level with a transition time
 * * {@link LevelControlBaseServer.moveLogic} moves the value up or down with a defined rate
 * * {@link LevelControlBaseServer.stepLogic} steps the value up or down with a defined step size and transition
 * * {@link LevelControlBaseServer.stopLogic} stops any currently running transitions
 * * {@link LevelControlBaseServer.couple} couples the current level with other clusters (e.g. ColorControl)
 * * {@link LevelControlBaseServer.handleOnOffChange} applies the effect of a change of the OnOff attribute on the level
 *
 * All overridable methods may be implemented sync or async by returning a Promise.
 */
export class LevelControlBaseServer extends LevelControlBase {
    declare protected internal: LevelControlBaseServer.Internal;
    declare readonly state: LevelControlBaseServer.State;
    declare readonly events: LevelControlBaseServer.Events;

    /** Returns the minimum level, including feature specific fallback value handling. */
    get minLevel() {
        return this.state.minLevel ?? (this.features.lighting ? 1 : 0);
    }

    /** Returns the maximum level, including feature specific fallback value handling. */
    get maxLevel() {
        return this.state.maxLevel ?? 0xfe;
    }

    /**
     * The current level value as number.
     *
     * Throws a {@link StatusResponseError} with FAILURE when CurrentLevel is null.
     */
    get currentLevel(): number {
        if (this.state.currentLevel === null) {
            throw new StatusResponseError(
                "The currentLevel value is null, so we cannot operate on it.",
                Status.Failure,
            );
        }
        return this.state.currentLevel;
    }

    override initialize(): MaybePromise {
        // Spec 1.5.1 made minLevel/maxLevel mandatory at rev 7 — ensure defaults are set
        if (this.state.minLevel === undefined) {
            this.state.minLevel = this.features.lighting ? 1 : 0;
        }
        if (this.state.maxLevel === undefined) {
            this.state.maxLevel = 0xfe;
        }

        // As a virtual attribute, remaining time change only emits when we do so manually.  This works out well because
        // as a continuous value it should only emit under limited circumstances defined by spec
        //
        // We disable normal "quieter" suppression so it always emits when we emit manually
        if (this.events.remainingTime$Changed !== undefined) {
            this.events.remainingTime$Changed.quiet.config = {
                suppressionEnabled: false,
            };
        }

        // Configure transition management
        this.internal.transitions = this.#initializeTransitions();

        // Configure lighting feature
        if (this.features.lighting) {
            this.initializeLighting();
        }

        this.#limitCurrentLevelToRange();

        // Configure on/off feature
        if (this.features.onOff && this.agent.has(OnOffServer)) {
            this.initializeOnOff();
        }

        this.agent.maybeGet(ScenesManagementServer)?.implementScenes(this, this.#applySceneValues);
    }

    /**
     * Create a transition management instance.
     *
     * We manage transitions using {@link Transitions} if
     * {@link LevelControlBaseServer.State#managedTransitionTimeHandling} is true.
     *
     * You may override this method to replace the {@link Transitions} implementation customized for your application.
     * The provided configuration object is the default one used for Level Control transitions, but can be adjusted
     * if needed.  Commands wait for an asynchronous {@link Transitions#applyUpdates} and hold their transaction
     * meanwhile.
     */
    protected createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
        return new Transitions(this.endpoint, config);
    }

    #initializeTransitions() {
        const { endpoint } = this;

        // Transitions read continuously from their configuration object, so the values need to be dynamic.  To make
        // this efficient, we use the read-only view of our state provided by the endpoint as it is always available
        const readOnlyState = (endpoint.state as Record<string, unknown>).levelControl as LevelControlBaseServer.State;

        return this.createTransitions({
            type: LevelControlBaseServer,

            remainingTimeEvent: this.events.remainingTime$Changed,

            get manageTransitions() {
                return readOnlyState.managedTransitionTimeHandling;
            },

            get transitionEndTime() {
                return readOnlyState.transitionEndTime;
            },

            get stepInterval() {
                return readOnlyState.transitionStepInterval;
            },

            properties: {
                currentLevel: {
                    get min() {
                        return readOnlyState.minLevel;
                    },

                    get max() {
                        return readOnlyState.maxLevel;
                    },
                },
            },
        });
    }

    /**
     * Initialize lighting features.
     *
     * This only applies if the Level Control cluster has the "LT" feature enabled.
     */
    protected initializeLighting() {
        if (this.minLevel !== 1) {
            logger.warn(
                `The minLevel value of ${this.minLevel} is invalid according to Matter specification. The value should be 1.`,
            );
        }
        if (this.maxLevel !== 0xfe) {
            logger.warn(
                `The maxLevel value of ${this.maxLevel} is invalid according to Matter specification. The value should be 254.`,
            );
        }

        if (
            this.#getBootReason() !== GeneralDiagnostics.BootReason.SoftwareUpdateCompleted &&
            // An endpoint under an aggregator belongs to a bridged device, which applies its own startup state
            !this.endpoint.ownerOfType(AggregatorEndpoint)
        ) {
            const startUpLevelValue = this.state.startUpCurrentLevel ?? null;
            const currentLevelValue = this.state.currentLevel;
            let targetLevelValue: number | null;

            switch (startUpLevelValue) {
                case 0:
                    targetLevelValue = this.minLevel;
                    break;
                case null:
                    targetLevelValue = currentLevelValue;
                    break;
                default:
                    targetLevelValue = startUpLevelValue;
                    break;
            }

            if (targetLevelValue !== currentLevelValue) {
                this.state.currentLevel = asIntOrNull(targetLevelValue);
            }
        }
    }

    /**
     * Limit CurrentLevel to MinLevel and MaxLevel, the constraint in the attribute table of §1.6.6, on every startup.
     * This also applies to a retained CurrentLevel and after an OTA reboot, where StartUpCurrentLevel is not applied.
     * A null CurrentLevel stays null.
     *
     * @see {@link MatterSpecification.v161.Cluster} §1.6.6.15
     */
    #limitCurrentLevelToRange() {
        const { currentLevel } = this.state;
        if (currentLevel === null) {
            return;
        }

        const limited = cropValueRange(currentLevel, this.minLevel, this.maxLevel);
        if (limited !== currentLevel) {
            logger.debug(
                `Limiting CurrentLevel ${currentLevel} to ${limited} (MinLevel ${this.minLevel}, MaxLevel ${this.maxLevel})`,
            );
            this.state.currentLevel = limited;
        }
    }

    /**
     * Initialize On/Off cluster integration.
     *
     * This only applies if the Level Control cluster has the "OO" feature enabled.
     */
    protected initializeOnOff() {
        this.reactTo(this.agent.get(OnOffServer).events.onOff$Changed, this.#reactToOnOffChange);
    }

    #reactToOnOffChange(onOff: boolean, _previous: boolean, context?: ActionContext) {
        if (context !== undefined && this.internal.onOffChangesOfLevelCommands.delete(context.transaction)) {
            return;
        }

        return this.handleOnOffChange(onOff);
    }

    /**
     * Default command implementation.
     *
     * After checking input we use {@link moveToLevelLogic} method to set the level.  To replace the default logic,
     * override {@link moveToLevelLogic} which also implements {@link moveToLevelWithOnOff}.
     */
    override moveToLevel({
        level,
        transitionTime,
        optionsMask,
        optionsOverride,
    }: LevelControl.MoveToLevelRequest): MaybePromise {
        const effectiveOptions = this.#calculateEffectiveOptions(optionsMask, optionsOverride);
        if (!this.#optionsAllowExecution(effectiveOptions)) {
            return;
        }

        level = cropValueRange(level, this.minLevel, this.maxLevel);

        this.#invalidateScenes();
        return this.moveToLevelLogic(level, transitionTimeOf(transitionTime), false, effectiveOptions);
    }

    /**
     * Default command implementation.
     *
     * To replace this logic, override {@link moveToLevelLogic} whicih also implements {@link moveToLevel}.
     */
    override moveToLevelWithOnOff({
        level,
        transitionTime,
        optionsMask,
        optionsOverride,
    }: LevelControl.MoveToLevelRequest): MaybePromise {
        level = cropValueRange(level, this.minLevel, this.maxLevel);

        this.#invalidateScenes();
        return this.moveToLevelLogic(
            level,
            transitionTimeOf(transitionTime),
            true,
            this.#calculateEffectiveOptions(optionsMask, optionsOverride),
        );
    }

    /**
     * Assert the rate value, throws error on invalid values and set default value if null
     */
    #assertRateValue(rate: number | null) {
        if (rate === 0) {
            throw new StatusResponseError(`Illegal move rate of 0`, Status.InvalidCommand);
        }
        if (rate === null) {
            return this.state.defaultMoveRate ?? null;
        }
        return rate;
    }

    /**
     * A StepSize of 0 is answered with INVALID_COMMAND before any Options processing.
     *
     * @see {@link MatterSpecification.v161.Cluster} §1.6.7.3.4
     */
    #assertStepSize(stepSize: number) {
        if (stepSize === 0) {
            throw new StatusResponseError(`Illegal step size of 0`, Status.InvalidCommand);
        }
    }

    /**
     * Move and Step change the level relative to CurrentLevel.  The specification defines no behavior while
     * CurrentLevel is null, so this server answers FAILURE before Options processing.
     *
     * @see {@link MatterSpecification.v161.Cluster} §1.6.7.2.3
     * @see {@link MatterSpecification.v161.Cluster} §1.6.7.3.4
     */
    #assertCurrentLevelKnown(command: string) {
        if (this.state.currentLevel === null) {
            throw new StatusResponseError(
                `Cannot execute ${command}: CurrentLevel is null, so there is no level to move from`,
                Status.Failure,
            );
        }
    }

    /**
     * Default "MoveToLevel" implementation.
     *
     * A null transition time takes the OnOffTransitionTime. Where that is also missing or 0 the level is set at once;
     * otherwise the implementation uses a step based logic to manage the move. It also checks if the level is within
     * min/max range and sets the level accordingly.
     *
     * If CurrentLevel is null, there is no level to start a transition from, so the
     * level is set at once and the transition time is ignored.  The specification does not define this case.
     *
     * @see {@link MatterSpecification.v161.Cluster} §1.6.7.1.1
     *
     * @param level Level to set
     * @param transitionTime Time of the move, or null to use OnOffTransitionTime
     * @param withOnOff true if the method is called by a "WithOnOff" command variant
     * @param options Options for the command
     */
    protected moveToLevelLogic(
        level: number,
        transitionTime: Duration | null,
        withOnOff: boolean,
        options: LevelControl.Options = {},
    ): MaybePromise {
        const effectiveTransitionTime = transitionTime ?? transitionTimeOf(this.state.onOffTransitionTime ?? null);

        let effectiveRate;
        if (effectiveTransitionTime) {
            // The rate is computed after the coupling: an override of couple() or of OnOffServer.on() may change
            // CurrentLevel
            effectiveRate = (startLevel: number) => changePerS(level - startLevel, effectiveTransitionTime);
        }

        this.#invalidateScenes();
        return this.transition(level, effectiveRate, withOnOff, options);
    }

    /**
     * Default command implementation.
     *
     * After checking input we use {@link moveLogic} method to set the level.
     *
     * To replace default behavior, override {@link moveLogic} which also implements {@link moveWithOnOff}.  While
     * CurrentLevel is null this handler answers FAILURE before Options processing and does not call {@link moveLogic}.
     */
    override move({ moveMode, rate, optionsMask, optionsOverride }: LevelControl.MoveRequest): MaybePromise {
        rate = this.#assertRateValue(rate);
        this.#assertCurrentLevelKnown("Move");

        const effectiveOptions = this.#calculateEffectiveOptions(optionsMask, optionsOverride);
        if (!this.#optionsAllowExecution(effectiveOptions)) {
            return;
        }

        this.#invalidateScenes();
        return this.moveLogic(moveMode, rate, false, effectiveOptions);
    }

    /**
     * Default command implementation.
     *
     * We use {@link moveLogic} method to set the level.
     *
     * To replace default behavior, override {@link moveLogic} which also implements {@link move}.  While CurrentLevel
     * is null this handler answers FAILURE and does not call {@link moveLogic}.
     */
    override moveWithOnOff({ moveMode, rate, optionsMask, optionsOverride }: LevelControl.MoveRequest): MaybePromise {
        rate = this.#assertRateValue(rate);
        this.#assertCurrentLevelKnown("MoveWithOnOff");

        this.#invalidateScenes();
        return this.moveLogic(moveMode, rate, true, this.#calculateEffectiveOptions(optionsMask, optionsOverride));
    }

    /**
     * Default implementation of the "Move" commands.
     *
     * When move rate is null and there is no default move rate, we move to to the min or max level directly. Otherwise
     * we apply step logic and increase or decrease by step size for every step.
     *
     * @param moveMode Mode (Up/Down) of the move action
     * @param rate Rate of the move action, null if no rate is provided and the default should be used
     * @param withOnOff true if the method is called by a *WithOnOff command
     * @param options Options for the command
     */
    protected moveLogic(
        moveMode: LevelControl.MoveMode,
        rate: number | null,
        withOnOff: boolean,
        options: LevelControl.Options = {},
    ): MaybePromise {
        let targetLevel;
        if (moveMode === LevelControl.MoveMode.Up) {
            targetLevel = Infinity;
        } else {
            targetLevel = -Infinity;
            if (rate) {
                rate *= -1;
            }
        }

        return this.transition(targetLevel, rate, withOnOff, options);
    }

    /**
     * Default command implementation.
     *
     * After checking options we use {@link stepLogic} to set the level.
     *
     * To replace default behavior, override {@link stepLogic} which also implements {@link stepWithOnOff}.  A StepSize
     * of 0 is answered with INVALID_COMMAND, and while CurrentLevel is null this handler answers FAILURE.  Both checks
     * run before Options processing and before {@link stepLogic} is called.
     */
    override step({
        stepMode,
        stepSize,
        transitionTime,
        optionsMask,
        optionsOverride,
    }: LevelControl.StepRequest): MaybePromise {
        this.#assertStepSize(stepSize);
        this.#assertCurrentLevelKnown("Step");

        const effectiveOptions = this.#calculateEffectiveOptions(optionsMask, optionsOverride);
        if (!this.#optionsAllowExecution(effectiveOptions)) {
            return;
        }

        this.#invalidateScenes();
        return this.stepLogic(stepMode, stepSize, transitionTimeOf(transitionTime), false, effectiveOptions);
    }

    /**
     * Default command implementation.
     *
     * To replace default behavior, override {@link stepLogic} which also implements {@link step}.  A StepSize of 0 is
     * answered with INVALID_COMMAND, and while CurrentLevel is null this handler answers FAILURE.  In both cases
     * {@link stepLogic} is not called.
     */
    override stepWithOnOff({
        stepMode,
        stepSize,
        transitionTime,
        optionsMask,
        optionsOverride,
    }: LevelControl.StepRequest): MaybePromise {
        this.#assertStepSize(stepSize);
        this.#assertCurrentLevelKnown("StepWithOnOff");

        this.#invalidateScenes();
        return this.stepLogic(
            stepMode,
            stepSize,
            transitionTimeOf(transitionTime),
            true,
            this.#calculateEffectiveOptions(optionsMask, optionsOverride),
        );
    }

    /**
     * Default step implementation.
     *
     * When transition time is null, the level changes at once to CurrentLevel plus or minus the step size, limited to
     * MinLevel and MaxLevel.  Otherwise we increase or decrease the level by the step size for each step.
     *
     * The default command handlers never call this while CurrentLevel is null.
     *
     * @param stepMode Mode (Up/Down) of the step action
     * @param stepSize Size of the step action
     * @param transitionTime Time of the step action, or null to step as fast as possible
     * @param withOnOff true if the method is called by a *WithOnOff command
     * @param options Options for the command
     */
    protected stepLogic(
        stepMode: LevelControl.StepMode,
        stepSize: number,
        transitionTime: Duration | null,
        withOnOff: boolean,
        options: LevelControl.Options = {},
    ): MaybePromise {
        const targetLevel = this.currentLevel + stepSize * (stepMode === LevelControl.StepMode.Up ? 1 : -1);

        let effectiveRate;
        if (transitionTime !== null) {
            effectiveRate = (startLevel: number) => changePerS(targetLevel - startLevel, transitionTime);
        }

        return this.transition(targetLevel, effectiveRate, withOnOff, options);
    }

    override stop({ optionsMask, optionsOverride }: LevelControl.StopRequest): MaybePromise {
        const effectiveOptions = this.#calculateEffectiveOptions(optionsMask, optionsOverride);
        if (!this.#optionsAllowExecution(effectiveOptions)) {
            return;
        }

        this.#invalidateScenes();
        return this.stopLogic(effectiveOptions);
    }

    /**
     * Default command implementation.
     *
     * Unlike {@link stop} this does not consult the ExecuteIfOff option: that gate applies to the commands without
     * On/Off only.
     */
    override stopWithOnOff({ optionsMask, optionsOverride }: LevelControl.StopRequest): MaybePromise {
        this.#invalidateScenes();
        return this.stopLogic(this.#calculateEffectiveOptions(optionsMask, optionsOverride));
    }

    /**
     * Default stop logic. This aborts any level transition currently underway and sets the remaining time to 0.
     */
    protected stopLogic(_options: LevelControl.Options = {}): MaybePromise {
        this.internal.transitions?.cancel(this);

        // Where the application manages transitions it states the end time, and the remaining time is computed from it
        // until it passes
        if (this.state.transitionEndTime === undefined) {
            return;
        }

        // A transition step holds this behavior's lock across its own await, so a synchronous write here fails a stop
        // that lands mid-step
        return MaybePromise.then(this.context.transaction.lock(this), () => {
            this.state.transitionEndTime = undefined;
        });
    }

    /**
     * Change to a designated level.
     *
     * @param targetLevel the new level once transition completes; if omitted transition will stop at min or max value
     * @param changePerS the move rate; 0 or nullish means transition instantly.  A function computes the rate from the
     * level the transition starts at, after coupling: CurrentLevel, or the fractional level of a transition it replaces
     * (see {@link Transitions.start}).  A rate function is not called while CurrentLevel is null; the change is then instant.
     * @param withOnOff if true follows rules for On/Off command variants
     * @param options additional options supplied by the client
     */
    protected transition(
        targetLevel?: number,
        changePerS?: number | null | ((startLevel: number) => number),
        withOnOff = false,
        options: LevelControl.Options = {},
    ): MaybePromise {
        const coupled = MaybePromise.then(this.couple(withOnOff, options, targetLevel), () =>
            this.#turnOnForLevel(withOnOff),
        );

        return MaybePromise.then(coupled, () => {
            const { endpoint } = this;
            return this.internal.transitions?.start({
                name: "currentLevel",
                owner: this,
                changePerS:
                    typeof changePerS === "function" && this.state.currentLevel === null ? undefined : changePerS,
                targetValue: targetLevel,

                onStep() {
                    return this.couple(withOnOff, options, targetLevel);
                },

                onEnd: this.#couplesColorTemperature(options)
                    ? () =>
                          endpoint.behaviors
                              .internalsOf(ColorControlServer)
                              .transitions?.reportNow("colorTemperatureMireds")
                    : undefined,
            });
        });
    }

    /**
     * Configure the current transaction to synchronize state with other clusters.
     *
     * This handles the on/off state in the On/Off cluster and color temperature in the Color Control cluster.
     *
     * {@link transition} calls this method at its start and again in the transaction of every transition step, and of
     * every write of the level from outside the transition timer while the transition runs, such as hardware feedback
     * (see {@link Transitions.Transition.onStep}).  The coupling turns the On/Off cluster off when the transaction
     * commits with the level at the minimum.  It never turns the On/Off cluster on: {@link transition} does that once,
     * at its start.
     *
     * A "with On/Off" command couples the On/Off cluster whenever the endpoint has that cluster, also without the "OO"
     * feature.
     *
     * @see {@link MatterSpecification.v161.Cluster} §1.6.7.6
     */
    couple(withOnOff: boolean, options: LevelControl.Options = {}, targetLevel?: number): MaybePromise {
        const coupleOnOff = this.#couplesOnOff(withOnOff);
        const coupleColorTemperature = this.#couplesColorTemperature(options);

        const { transaction } = this.context;

        // The intent is the latest level change's, not the union of the transaction's: a command whose override clears
        // a bit must undo what an earlier command in the same transaction asked for
        const coupling =
            coupleOnOff || coupleColorTemperature ? this.#couplingFor(transaction) : this.#coupling(transaction);
        if (coupling === undefined) {
            return;
        }

        // The level a transition ends at is what decides the direction: a move reports an unbounded target and a step
        // may overshoot, so both need the device's own bounds applied before they are compared
        coupling.turnsOff =
            coupleOnOff &&
            cropValueRange(targetLevel ?? this.currentLevel, this.minLevel, this.maxLevel) <= this.minLevel;
        coupling.colorTemperature = coupleColorTemperature;

        // This behavior belongs in the lock set: a managed transition tick locks it before it couples, so acquiring the
        // coupled clusters without it would leave two transactions taking the same locks in opposite orders
        const resources = new Array<Transaction.Resource>(this);
        if (coupleOnOff) {
            resources.push(this.agent.get(OnOffServer));
        }
        if (coupleColorTemperature) {
            resources.push(this.agent.get(ColorControlServer));
        }

        return transaction.lock(...resources);
    }

    /**
     * Turns the On/Off cluster on before a "with On/Off" level change that ends above the minimum level.  Moving
     * toward on takes effect immediately, which the CHIP tests require.
     *
     * Requires the coupling of {@link couple} in the current transaction.
     *
     * @see {@link MatterSpecification.v161.Cluster} §1.6.7.6
     */
    #turnOnForLevel(withOnOff: boolean): MaybePromise {
        const coupling = this.#coupling(this.context.transaction);
        if (coupling === undefined || coupling.turnsOff || !this.#couplesOnOff(withOnOff)) {
            return;
        }

        const onOff = this.agent.get(OnOffServer);
        if (onOff.state.onOff) {
            return;
        }

        this.#expectOnOffChange();
        return onOff.on();
    }

    /**
     * Coupling that must observe the level the transaction settled on: the device turns off only once the level has
     * actually reached the minimum, and color temperature follows whatever level the transition arrived at.
     */
    #coupleOnCommit(coupling: CouplingParticipant): MaybePromise<boolean> {
        return MaybePromise.then(this.#turnOffAtMinLevel(coupling), turnedOff => {
            if (!coupling.colorTemperature) {
                return turnedOff;
            }

            const colorControl = this.agent.get(ColorControlServer);
            const previousMireds = colorControl.mireds;

            return MaybePromise.then(
                colorControl.syncColorTemperatureWithLevel(this.currentLevel),
                () => turnedOff || colorControl.mireds !== previousMireds,
            );
        });
    }

    /**
     * Calls {@link OnOffServer.off} at most once per transaction, because an override may leave the OnOff attribute
     * to hardware feedback.
     *
     * @returns whether the OnOff attribute changed
     */
    #turnOffAtMinLevel(coupling: CouplingParticipant): MaybePromise<boolean> {
        if (!coupling.turnsOff || this.currentLevel !== this.minLevel) {
            return false;
        }
        coupling.turnsOff = false;

        const onOff = this.agent.get(OnOffServer);
        if (!onOff.state.onOff) {
            return false;
        }

        this.#expectOnOffChange();
        return MaybePromise.then(onOff.off(), () => !onOff.state.onOff);
    }

    /**
     * Records that the coupling of a level change changes the OnOff attribute in the current transaction, so that
     * {@link handleOnOffChange} is not called for the OnOff change of this transaction.
     */
    #expectOnOffChange() {
        this.internal.onOffChangesOfLevelCommands.add(this.context.transaction);
    }

    /**
     * Implement mandatory interaction with the OnOff cluster on the same endpoint when "OnOff" feature is enabled
     *
     * With the "OO" feature, called after every change of the OnOff attribute, except a change that a "with On/Off"
     * level command of this endpoint made.  The cause may be an On/Off cluster command, a local write, a scene recall
     * or a timer of the On/Off cluster.  A level command made the change only if the change is part of a
     * transaction in which the command or the coupling of its level changed the OnOff attribute: the command's own, a
     * transition step's, or that of a level write from outside the transition timer; a later write of OnOff hardware
     * feedback is not.
     *
     * | OnOff | Default effect                                                     |
     * | ----- | ------------------------------------------------------------------ |
     * | on    | sets the current level to the onLevel value, unless that is null   |
     * | off   | stops a running level transition with {@link stopLogic}            |
     *
     * Other fading up/down logic required by the {@link MatterSpecification.v161.Cluster} §1.6.4.1.1 needs to be
     * implemented in a specialized implementation if needed.
     *
     * @param onOff The new onOff state
     */
    protected handleOnOffChange(onOff: boolean): MaybePromise {
        if (!onOff) {
            return this.stopLogic();
        }

        if (this.state.onLevel === null) {
            return;
        }

        logger.debug(`OnOff changed to ON, setting level to onLevel value of ${this.state.onLevel}`);
        this.state.currentLevel = this.state.onLevel;
    }

    /**
     * The coupling this behavior performs for one transaction.
     *
     * One participant per behavior and transaction carries the intent of every level change the transaction makes, so
     * the coupling that must wait for the settled level happens once.  Both the participant and the intent end with
     * the commit cycle.
     */
    #couplingFor(transaction: Transaction) {
        const existing = this.#coupling(transaction);
        if (existing !== undefined) {
            return existing;
        }

        const coupling: CouplingParticipant = {
            role: this.internal,

            turnsOff: false,
            colorTemperature: false,

            toString: () => `${this.endpoint} level coupling`,

            preCommit: () => this.#coupleOnCommit(coupling),

            // A transaction that rolls back or ends without an OnOff change emits no change to match the record
            conclusion: () => {
                this.internal.onOffChangesOfLevelCommands.delete(transaction);
            },
        };

        transaction.addParticipants(coupling);

        return coupling;
    }

    #couplesOnOff(withOnOff: boolean) {
        return withOnOff && this.agent.has(OnOffServer);
    }

    #couplesColorTemperature(options: LevelControl.Options) {
        return this.features.lighting && !!options.coupleColorTempToLevel && this.agent.has(ColorControlServer);
    }

    #coupling(transaction: Transaction) {
        const participant = transaction.getParticipant(this.internal);
        return participant !== undefined && isCoupling(participant) ? participant : undefined;
    }

    #calculateEffectiveOptions(
        optionsMask: LevelControl.Options,
        optionsOverride: LevelControl.Options,
    ): LevelControl.Options {
        const options = this.state.options ?? {};
        return {
            executeIfOff: optionsMask.executeIfOff ? optionsOverride.executeIfOff : options.executeIfOff,
            coupleColorTempToLevel: this.features.lighting
                ? optionsMask.coupleColorTempToLevel
                    ? optionsOverride.coupleColorTempToLevel
                    : options.coupleColorTempToLevel
                : false,
        };
    }

    #optionsAllowExecution(options: LevelControl.Options) {
        return options.executeIfOff || !this.agent.has(OnOffServer) || this.agent.get(OnOffServer).state.onOff;
    }

    #getBootReason() {
        const rootEndpoint = this.env.get(ServerNode);
        if (rootEndpoint.behaviors.has(GeneralDiagnosticsBehavior)) {
            return rootEndpoint.stateOf(GeneralDiagnosticsBehavior).bootReason;
        }
    }

    /** Apply Scene values when requested from ScenesManagement cluster */
    #applySceneValues(values: Val.Struct, transitionTimeMs: number): MaybePromise {
        const level = values.currentLevel;
        // If no number (including null), or already current level or outside our range, ignore
        // This is the only supported sceneable attribute in Level Control, so ignore all others for now
        if (
            typeof level !== "number" ||
            this.state.currentLevel === level ||
            cropValueRange(level, this.minLevel, this.maxLevel) !== level
        ) {
            return;
        }
        return this.moveToLevelLogic(level, Millis(transitionTimeMs), false, { executeIfOff: true });
    }

    /** Invalidate all stored scenes manually for this endpoint in the Scenesmanagement cluster because SDK behavior. */
    #invalidateScenes() {
        this.agent.maybeGet(ScenesManagementServer)?.makeAllFabricSceneInfoEntriesInvalid();
    }

    override async [Symbol.asyncDispose]() {
        if (this.internal.transitions) {
            await this.internal.transitions.close();
            this.internal.transitions = undefined;
        }
        await super[Symbol.asyncDispose]?.();
    }
}

export namespace LevelControlBaseServer {
    export class Internal {
        /** Transition management. */
        transitions?: Transitions<LevelControlBaseServer>;

        /**
         * The transactions in which a level command of this endpoint turned the On/Off cluster on or off.  The entry
         * of a transaction ends with the OnOff change event of its commit, at the latest with its conclusion.
         */
        onOffChangesOfLevelCommands = new WeakSet<Transaction>();
    }

    export class State extends LevelControlBase.State {
        /**
         * The default implementation always set the target level immediately and so ignores all transition times
         * requested or configured.
         *
         * Set this to true to manage transition changes using {@link Transitions}.  You should only use this if your
         * hardware doesn't support transition management on its own.
         */
        managedTransitionTimeHandling = false;

        /**
         * If transition management is disabled you may specify this as the "end time" for transitions.  The remaining
         * time attribute will then report correctly.
         *
         * A stop clears this, because the remaining time is zero once the transition ends.
         */
        transitionEndTime: Timestamp | undefined = undefined;

        /**
         * When managing transitions, this is the interval at which steps occur in ms.
         */
        transitionStepInterval = Millis(100);

        [Val.properties](endpoint: Endpoint) {
            // An undefined value means the endpoint does not support the attribute
            if (this.remainingTime === undefined) {
                return {};
            }
            return {
                set remainingTime(value: number) {
                    const transition = endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions;
                    if (transition) {
                        transition.remainingTime = value;
                    }
                },

                get remainingTime() {
                    return endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.remainingTime ?? 0;
                },
            };
        }
    }

    export class Events extends LevelControlBase.Events {
        transitionEndTime$Changed =
            AsyncObservable<[value: Timestamp | undefined, oldValue: Timestamp | undefined, context: ActionContext]>();
    }

    export declare const ExtensionInterface: {
        transition(
            targetLevel?: number,
            changePerS?: number | null | ((startLevel: number) => number),
            withOnOff?: boolean,
            options?: LevelControl.Options,
        ): MaybePromise;
        moveToLevelLogic(
            level: number,
            transitionTime: Duration | null,
            withOnOff: boolean,
            options?: LevelControl.Options,
        ): MaybePromise;
        moveLogic(
            moveMode: LevelControl.MoveMode,
            rate: number | null,
            withOnOff: boolean,
            options?: LevelControl.Options,
        ): MaybePromise;
        stepLogic(
            stepMode: LevelControl.StepMode,
            stepSize: number,
            transitionTime: Duration | null,
            withOnOff: boolean,
            options?: LevelControl.Options,
        ): MaybePromise;
        stopLogic(options?: LevelControl.Options): MaybePromise;
        couple(withOnOff: boolean, options?: LevelControl.Options, targetLevel?: number): MaybePromise;
        handleOnOffChange(onOff: boolean): MaybePromise;
        createTransitions<B extends Behavior>(config: Transitions.Configuration<B>): Transitions<B>;
    };
}

// Drop the features the base implementation enables internally so consumers select their own
export class LevelControlServer extends LevelControlBaseServer.with() {}

/** The duration of a transition time that a command gives in 1/10 s, or null where it gives none. */
function transitionTimeOf(tenthsOfSecond: number | null) {
    return tenthsOfSecond === null ? null : Millis(tenthsOfSecond * 100);
}

function changePerS(distance: number, transitionTime: Duration) {
    return distance / Seconds.fractionalOf(transitionTime);
}

function asIntOrNull(value: number | null) {
    if (value === null) {
        return null;
    }

    return Math.round(value);
}

export interface LevelControlServerConstructor extends Identity<typeof LevelControlServer> {}
