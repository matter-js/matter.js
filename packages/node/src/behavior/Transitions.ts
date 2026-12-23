/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Agent } from "#endpoint/Agent.js";
import { Endpoint } from "#endpoint/Endpoint.js";
import {
    addValueWithOverflow,
    AsyncObservable,
    cropValueRange,
    Diagnostic,
    Duration,
    ImplementationError,
    Logger,
    MaybePromise,
    Millis,
    ObserverGroup,
    Time,
    Timer,
    Timespan,
    Timestamp,
    Transaction,
} from "@matter/general";
import { Behavior } from "./Behavior.js";
import { ClusterEvents } from "./cluster/ClusterEvents.js";
import type { ActionContext } from "./context/ActionContext.js";
import { Events } from "./Events.js";
import { BehaviorBacking } from "./internal/BehaviorBacking.js";

const logger = Logger.get("Transition");

interface CommandEndParticipant extends Transaction.Participant {
    /** Whether the transaction reports the values of {@link ended} and the remaining time. */
    reportsEnd: boolean;

    /** The properties whose movement commands in the transaction ended or replaced. */
    ended: Set<string>;

    /** The end hooks of transitions that commands in the transaction replaced or cancelled. */
    ends: Array<() => void>;
}

function isCommandEnd(participant: Transaction.Participant): participant is CommandEndParticipant {
    return "reportsEnd" in participant && "ended" in participant && "ends" in participant;
}

/**
 * Where a transition starts: a value and the time the transition holds it.
 */
interface Start {
    value: number;
    at: Timestamp;
}

/**
 * Attribute transition management.
 *
 * This utility supports updates of one or more attributes of a single behavior when the change occurs gradually over
 * time.
 *
 * The nuances of integrating Matter transition semantics with a device can be complicated.  Matter specifies the
 * frequency of updates for levels and "remaining time" attributes.  These semantics may not map well to your device.
 *
 * This class attempts to offer implementors significant flexibility.  To that end, we offer several integration
 * approaches:
 *
 * 1. If you instantiate with {@link Transitions.Configuration.manageTransitions} as false, no transition occurs and
 *    device state updates instantly.
 *
 * 2. If you enable transition management but provide no other options, matter.js will perform transitions for you,
 *    updating values using a timer.  You probably do not want to use this option if your device supports transitions
 *    natively.
 *
 * 3. If you implement transitions in hardware or a bridged device, you can still use matter.js to track ongoing
 *    transitions and report remaining time.  To do this, extend this class and implement {@link transitionImmediately}
 *    and {@link transitionGradually}.  matter.js will report changes as you update local state and report transition
 *    completion when all attributes reach their target value or when you invoke {@link finish}.
 *
 * 4. You can also allow matter.js to operate a transition timer but apply value updates directly to hardware by
 *    overriding {@link applyUpdates} (and use `determineUpdates()` if needed) or {@link step}.  This is useful if your
 *    device does not support transitions natively, but you want to ensure that matter.js does not report values that
 *    do not reflect hardware state.  The timer ends a transition after its last step only if the state then holds the
 *    target value.  Otherwise the transition awaits feedback.  Once every transition awaits feedback or has ended,
 *    the timer stops, and a remaining time of zero is reported unless zero is the last reported value.  The
 *    transition then ends when a write from outside the timer, such as hardware feedback, sets the state to the exact
 *    target value (at the conclusion of the writing transaction), or when a new command, {@link stop},
 *    {@link cancel} or {@link finish} ends it.  An override of {@link step} that does not call the default
 *    implementation ends a transition when the state reaches the target value, or when you invoke {@link finish}.
 *
 * With approaches 2 to 4, {@link Transitions.Transition.onStep} also runs in the transaction of each write of the
 * property from outside the timer while the transition runs, so state coupled to the property follows the hardware.
 *
 * Whichever approach you take, matter.js attempts to implement the Matter protocol as accurately as possible with the
 * information available.
 */
export class Transitions<B extends Behavior> {
    #endpoint: Endpoint;
    #timer?: Timer;
    #nextStepAt = 0;
    #config: Transitions.Configuration<B>;
    #outstandingTick?: MaybePromise<void>;
    #staticRemainingTime = 0;
    #prevPublishedRemainingTime = 0;
    #propertyStates = {} as Record<string, Transitions.PropertyState<B>>;
    #stepContexts = new WeakSet<ActionContext>();
    /**
     * The properties of running transitions that a transaction from outside the timer wrote, until the transaction
     * concludes.
     */
    #outsideWritesOf = new WeakMap<Transaction, Set<Transitions.PropertyOf<B>>>();
    /**
     * Transitions that the default {@link transitionGradually} started.  The timer steps only these.
     */
    #timerDriven = new WeakSet<Transitions.PropertyState<B>>();
    /**
     * Transitions whose latest tick ran the default {@link step}, or that the default {@link transitionGradually}
     * started with no tick since, so their {@link Transitions.PropertyState.currentValue} and time are where the timer
     * put them.
     */
    #trackedPositions = new WeakSet<Transitions.PropertyState<B>>();
    #reachedTargets = new Array<Transitions.PropertyState<B>>();
    #observers?: ObserverGroup;
    #instrumentedProperties?: Set<string>;

    constructor(endpoint: Endpoint, config: Transitions.Configuration<B>) {
        this.#config = config;
        this.#endpoint = endpoint;
    }

    /**
     * Iterate over all active transitions.
     */
    [Symbol.iterator]() {
        return Object.values(this.#propertyStates)[Symbol.iterator]();
    }

    /**
     * Get iteration state for a specific property.
     */
    stateOf(name: Transitions.PropertyOf<B>): Transitions.PropertyState<B> | undefined {
        return this.#propertyStates[name];
    }

    /**
     * Calculate the distance between two values in a cyclic range. This is the default implementation only caring
     * about normal upwards and downwards transitions.  The range includes `min` and `max`, and the value after `max` is
     * `min`.
     */
    protected calculateCyclicDistance(
        currentValue: number,
        targetValue: number,
        changePerS: number,
        min: number,
        max: number,
    ): number {
        const change = changePerS > 0 ? targetValue - currentValue : currentValue - targetValue;
        return addValueWithOverflow(change, 0, 0, max - min);
    }

    /**
     * Initiate transition of an attribute.
     *
     * A transition of the attribute in progress ends.  Where no gradual transition follows, and a transition of the
     * attribute ended or the last reported remaining time is above zero, the owner's transaction reports at its
     * conclusion: first the values of the properties that commands in the transaction stopped or changed without a
     * gradual transition, then the remaining time, zero once no transition steps.  A client therefore never sees the
     * end before the new values, unless {@link applyUpdates} leaves the state to hardware feedback.  The report follows
     * also where the transaction rolls back or throws.
     *
     * The {@link Transitions.Transition.onEnd} hook of the transition that ends runs at the conclusion of the owner's
     * transaction, after the values and before the remaining time where those are reported.  A gradual transition with
     * its own hook takes over the end instead.
     *
     * A transition starts from the position of the transition it replaces and the time that transition held it, its
     * last step or its start, but at most one step interval ago, where all of these hold:
     *
     * - the latest tick ran the default {@link step}, or the default {@link transitionGradually} started the replaced
     *   transition and no tick ran since
     * - the replaced transition does not {@link Transitions.PropertyState.awaitingFeedback await feedback}
     * - the state shows the position, rounded
     *
     * Otherwise the transition starts from the state, now.
     *
     * | Promised                                                       | Not promised                                |
     * |----------------------------------------------------------------|---------------------------------------------|
     * | The time since the last step counts for the new transition, so | That the new transition takes its full time |
     * | commands that repeat faster than the state changes move it     | from the command: it ends earlier by the    |
     * |                                                                | time since the last step, at most one step  |
     * |                                                                | interval                                    |
     * | The start value rounds to the state a client sees              |                                             |
     * | A write that changes the state makes the transition start from | That a write of the value the state already |
     * | the state                                                      | shows does so                               |
     *
     * Where the new transition fails to start, the replaced transition ends as on a replacement without a gradual
     * transition, and `start()` rethrows the error.
     *
     * @throws ImplementationError where the rate is a function and the state is not numeric
     */
    start(request: Transitions.Request<B>) {
        const { name, owner } = request;

        // The step timer runs on until the command end below, so commands that follow each other faster than the step
        // interval do not hold back the steps
        const replaced = this.#propertyStates[name];
        delete this.#propertyStates[name];

        const stateValue = this.#stateValueOf(owner, name);
        let result;
        try {
            const start = this.#startOf(replaced, stateValue);
            const transition = this.#resolve(request, start.value);
            result = stateValue === transition.targetValue ? undefined : this.#begin(transition, start);
        } catch (error) {
            delete this.#propertyStates[name];
            if (!this.#timerNeeded()) {
                this.#stopTimer();
            }
            this.#endReplaced(request, replaced);
            throw error;
        }

        this.#endReplaced(request, replaced);

        return result;
    }

    #stateValueOf(owner: B, name: Transitions.PropertyOf<B>) {
        return (owner.state as Record<string, number>)[name];
    }

    /**
     * The position a requested transition starts from and its time, see {@link start}.
     */
    #startOf(replaced: Transitions.PropertyState<B> | undefined, stateValue: number): Start {
        if (
            replaced !== undefined &&
            this.#trackedPositions.has(replaced) &&
            !replaced.awaitingFeedback &&
            this.#roundedValue(replaced.name, replaced.currentValue) === stateValue
        ) {
            return {
                value: replaced.currentValue,
                at: Timestamp(Math.max(replaced.prevStepAt, Time.nowUs - this.#stepInterval)),
            };
        }
        return { value: stateValue, at: Time.nowUs };
    }

    /**
     * The transition a request describes, with the rate computed from the value the transition starts at.
     */
    #resolve(request: Transitions.Request<B>, startValue: number): Transitions.Transition<B> {
        const { changePerS, ...transition } = request;
        if (typeof changePerS !== "function") {
            return { ...transition, changePerS };
        }
        if (typeof startValue !== "number") {
            throw new ImplementationError(
                `Cannot compute the transition rate of ${request.name} from the non-numeric value ${startValue}`,
            );
        }
        return { ...transition, changePerS: changePerS(startValue) };
    }

    /**
     * Registers the end of the transition that {@link start} replaced, and the end report of a property that no longer
     * transitions, with the command end of the owner's transaction.
     */
    #endReplaced(transition: Transitions.Request<B>, replaced: Transitions.PropertyState<B> | undefined) {
        const { name, owner } = transition;
        const gradual = name in this.#propertyStates;
        const reportsEnd = !gradual && (replaced !== undefined || this.#prevPublishedRemainingTime > 0);
        // A gradual transition with its own end hook continues the movement, so the movement ends with it
        const replacedEnd = gradual && transition.onEnd !== undefined ? undefined : replaced?.configuration.onEnd;
        if (reportsEnd || replacedEnd !== undefined) {
            const commandEnd = this.#commandEndOf(owner.context.transaction);
            commandEnd.reportsEnd ||= reportsEnd;
            commandEnd.ended.add(name);
            if (replacedEnd !== undefined) {
                commandEnd.ends.push(replacedEnd);
            }
        }
    }

    /**
     * The participant that reports, at the conclusion of a transaction, the ends that commands in it caused.
     */
    #commandEndOf(transaction: Transaction): CommandEndParticipant {
        const existing = transaction.getParticipant(this);
        if (existing !== undefined && isCommandEnd(existing)) {
            return existing;
        }

        const commandEnd: CommandEndParticipant = {
            role: this,
            reportsEnd: false,
            ended: new Set<string>(),
            ends: new Array<() => void>(),
            toString: () => `${this.#endpoint}#${this.#config.type.name} command end`,
            conclusion: () => {
                if (commandEnd.reportsEnd) {
                    for (const name of commandEnd.ended) {
                        if (!(name in this.#propertyStates)) {
                            this.#emitQuieterNow(name);
                        }
                    }
                }
                for (const end of commandEnd.ends) {
                    end();
                }
                if (commandEnd.reportsEnd) {
                    this.#reportCommandEnd();
                }
            },
        };
        transaction.addParticipants(commandEnd);

        return commandEnd;
    }

    /**
     * Report the remaining time after a command changed a property without a gradual transition or cancelled a
     * transition.
     */
    #reportCommandEnd() {
        if (this.#anyTimeRuns()) {
            this.#updateRemainingTime(undefined, true);
        }
        this.#afterEnd();
    }

    /**
     * Report the held value of a property now instead of at the end of its rate-limit interval.
     *
     * The specification makes a rate-limited attribute reportable at the end of a movement.  Use this where the
     * property moves with a transition of another behavior, whose end is that movement's end.  A property with a
     * transition of its own reports at the end of that transition instead, so this does nothing for it.
     *
     * @see {@link MatterSpecification.v161.Cluster} §3.2.7.9
     */
    reportNow(name: Transitions.PropertyOf<B>) {
        if (!(name in this.#propertyStates)) {
            this.#emitQuieterNow(name);
        }
    }

    /**
     * Per specification, quieter events always emit at the end of a transition.  This will need an option in the
     * property configuration if this is ever not the case.
     */
    #emitQuieterNow(name: string) {
        const event = this.#changedEvent(name);
        if (event?.isQuieter) {
            event.quiet.emitNow();
        }
    }

    #changedEvent(name: string) {
        return this.#propertyEvent<ClusterEvents.ChangedObservable<any>>(`${name}$Changed`);
    }

    #changingEvent(name: string) {
        return this.#propertyEvent<ClusterEvents.ChangingObservable<any>>(`${name}$Changing`);
    }

    #propertyEvent<T extends AsyncObservable<any, any>>(eventName: string) {
        return (this.#endpoint.events as Events.Generic<T>)[this.#config.type.id]?.[eventName];
    }

    #begin(transition: Transitions.Transition<B>, start: Start) {
        const { name, owner, changePerS } = transition;
        const { value: startValue } = start;
        let { targetValue } = transition;

        // Handle immediate transition
        if (!this.#config.manageTransitions || !changePerS || !Number.isFinite(changePerS)) {
            if (targetValue === undefined || targetValue === null) {
                return;
            }

            const { min, max } = this.#config.properties[name] ?? {};
            if (min !== undefined && targetValue < min) {
                targetValue = min;
            } else if (max !== undefined && targetValue > max) {
                targetValue = max;
            }

            logger.info(this.#logPrefix, "Set", Diagnostic.strong(name), "to", Diagnostic.strong(targetValue));

            return this.transitionImmediately(owner, name, targetValue);
        }

        const { min, max, cyclic } = this.#config.properties[name] ?? {};
        let distanceLeft: number | undefined = undefined;
        if (cyclic && targetValue !== undefined) {
            if (min === undefined || max === undefined) {
                throw new ImplementationError("Cyclic transition requires min and max values");
            }
            if (!transition.calculateCyclicDistance) {
                // Install default cyclic distance function if not customized
                transition.calculateCyclicDistance = (currentValue, targetValue) =>
                    this.calculateCyclicDistance(currentValue, targetValue, changePerS, min, max);
            }
            distanceLeft = Math.abs(transition.calculateCyclicDistance(startValue, targetValue));
            if (distanceLeft === 0) {
                return;
            }
        } else if (!cyclic && min !== undefined && max !== undefined) {
            const shownValue = this.#roundedValue(name, startValue);
            if ((changePerS < 0 && shownValue === min) || (changePerS > 0 && shownValue === max)) {
                return;
            }
        }

        this.#instrumentProperty(name);

        const attr: Transitions.PropertyState<B> = {
            name,
            configuration: transition,
            currentValue: startValue,
            changePerMs: changePerS / 1000,
            prevStepAt: start.at,
            distanceLeft,
            awaitingFeedback: false,
        };

        this.#propertyStates[name] = attr;

        logger.info(
            this.#logPrefix,
            "Transitioning",
            Diagnostic.strong(name),
            Diagnostic.dict({
                from: startValue,
                to: targetValue,
                rate: `${changePerS.toFixed(3)}/s`,
                distance: cyclic ? distanceLeft : undefined,
            }),
        );

        this.transitionGradually(attr);

        const { remainingTimeEvent } = this.#config;
        if (!remainingTimeEvent) {
            return;
        }

        const remainingTime = this.remainingTime;
        if (remainingTime < 10) {
            // For commands with a transition time or changes to the transition time less than 1 second, changes
            // to this attribute SHALL NOT be reported.
            return;
        }
        this.#updateRemainingTime(remainingTime, true);
    }

    /**
     * Report a remaining time, by default the current one, following the reporting rules of the specification:
     *
     * - a change from zero is reported only to a value above 10 (one second)
     * - a change caused by a command is reported only if it differs by more than 10 from the last reported value, or if
     *   it is a change to zero
     * - any other change is reported; a change from zero to zero is not
     */
    #updateRemainingTime(newRemainingTime?: number, fromCommand = false) {
        if (newRemainingTime === undefined) {
            newRemainingTime = this.remainingTime;
        }

        // Only report if it changes from 0 to any value higher than 10
        if (this.#prevPublishedRemainingTime === 0 && newRemainingTime <= 10) {
            return;
        }

        // Only report if it changes, with a delta larger than 10, caused by an invoke of a command
        if (
            fromCommand &&
            newRemainingTime !== 0 &&
            Math.abs(this.#prevPublishedRemainingTime - newRemainingTime) <= 10
        ) {
            return;
        }

        const previousRemainingTime = this.#prevPublishedRemainingTime;
        this.#prevPublishedRemainingTime = newRemainingTime;
        this.#config.remainingTimeEvent?.emit(newRemainingTime, previousRemainingTime, undefined);
    }

    /**
     * Immediately change to a target value.
     *
     * The default implementation updates the local state value and calls `applyUpdates()`.
     */
    protected transitionImmediately(owner: B, name: Transitions.PropertyOf<B>, targetValue: number): MaybePromise {
        const result = this.applyUpdates(owner, { [name]: targetValue } as unknown as Partial<Transitions.StateOf<B>>);
        return MaybePromise.then(result, () => {});
    }

    /**
     * Initiate gradual transition to a target value.
     *
     * The default implementation starts a timer to drive transitions over time.  The timer steps only transitions that
     * the default implementation started, so an override may run some transitions natively and pass others to the
     * default.
     */
    protected transitionGradually(attr: Transitions.PropertyState<B>) {
        this.#timerDriven.add(attr);
        this.#trackedPositions.add(attr);

        // Restarting a timer that is due sooner would delay the steps of the transitions already running.  A transition
        // that continues an older position may be due at once
        const delay = Millis(Math.min(this.#nextStepDelay(), Math.max(this.#untilTarget(attr) ?? Infinity, 0)));
        if (this.#timer === undefined || this.#nextStepAt > Time.nowUs + delay) {
            this.#scheduleStep(delay);
        }
    }

    /**
     * Start the timer for the next step.
     *
     * The next step comes one step interval later, or earlier where a transition reaches its target before then, so the
     * last step of a transition lands at the end of its transition time instead of on the next interval.
     */
    #scheduleStep(delay = this.#nextStepDelay()) {
        this.#stopTimer();
        this.#nextStepAt = Time.nowUs + delay;
        this.#timer = Time.getTimer(
            `transition-${this.#endpoint}-${this.#config.type.name}`,
            delay,
            this.#step.bind(this),
        );
        this.#timer.start();
    }

    get #stepInterval() {
        return Millis(this.#config.stepInterval ?? Transitions.DEFAULT_STEP_INTERVAL);
    }

    #nextStepDelay() {
        const now = Time.nowUs;
        let delay = this.#stepInterval;
        for (const state of this) {
            const untilTarget = this.#untilTarget(state, now);
            if (untilTarget !== undefined && untilTarget > 0) {
                delay = Millis(Math.min(delay, untilTarget));
            }
        }
        return delay;
    }

    /**
     * The milliseconds until a transition reaches its target value, below zero where it is overdue, or undefined where
     * it has no target value.
     */
    #untilTarget(state: Transitions.PropertyState<B>, now = Time.nowUs) {
        const distanceLeft = this.#determineDistanceLeft(state);
        if (distanceLeft === undefined) {
            return undefined;
        }
        return Math.ceil(Math.abs(distanceLeft / state.changePerMs) - (now - state.prevStepAt));
    }

    /**
     * Stop transition of one or all attributes.
     *
     * The {@link Transitions.Transition.onEnd} hooks of the stopped transitions run before this returns.  The values
     * and the remaining time are not reported; use {@link cancel} for that.  A transition that reaches its target, is
     * cancelled, replaced or closed ends without a call of this method.
     */
    stop(name?: Transitions.PropertyOf<B>) {
        const stopped =
            name === undefined ? [...this] : [this.#propertyStates[name]].filter(state => state !== undefined);
        this.#remove(name);
        for (const { configuration } of stopped) {
            configuration.onEnd?.();
        }
    }

    /**
     * Remove the transition of one or all attributes without invoking {@link Transitions.Transition.onEnd}.
     */
    #remove(name?: Transitions.PropertyOf<B>) {
        if (name === undefined) {
            this.#propertyStates = {} as Record<any, any>;
        } else {
            if (!(name in this.#propertyStates)) {
                return;
            }

            delete this.#propertyStates[name];
        }

        if (!this.#timerNeeded()) {
            this.#stopTimer();
        }
    }

    /**
     * Whether the transition time of a transition still runs.  A transition that awaits feedback, or whose target value
     * the committed state holds ahead of its current value, stays active until it ends but its time is over.
     */
    #timeRuns(state: Transitions.PropertyState<B>) {
        return !state.awaitingFeedback && !this.#holdsTargetAhead(state);
    }

    /**
     * Whether the committed state holds the target value of a transition while the current value of the transition
     * does not round to it.  This is taken as a write from outside the timer, but it also holds where an override of
     * {@link applyUpdates} writes the target value early.  Either way the state shows the target, so the next tick ends
     * the transition.
     */
    #holdsTargetAhead(state: Transitions.PropertyState<B>) {
        const committed = this.#endpoint.stateOf(this.#config.type.id)[state.name];
        return this.#holdsTarget(state, committed) && committed !== this.#roundedValue(state.name, state.currentValue);
    }

    #holdsTarget(state: Transitions.PropertyState<B>, value: unknown) {
        return value === this.#determineTargetValue(state).targetValue;
    }

    /**
     * Whether the timer steps a transition now.  An override of {@link transitionGradually} that does not call the
     * default runs its transitions itself.
     */
    #timerSteps(state: Transitions.PropertyState<B>) {
        return this.#timerTicksFor(state) && !this.#holdsTargetAhead(state);
    }

    /**
     * Whether the timer ticks for a transition: to step it, or to end it where the committed state holds its target
     * value ahead of its current value.  The timer runs while this holds for any transition.
     */
    #timerTicksFor(state: Transitions.PropertyState<B>) {
        return this.#timerDriven.has(state) && !state.awaitingFeedback;
    }

    #anyTimeRuns() {
        return Object.values(this.#propertyStates).some(state => this.#timeRuns(state));
    }

    #timerNeeded() {
        return Object.values(this.#propertyStates).some(state => this.#timerTicksFor(state));
    }

    #stopTimer() {
        if (this.#timer) {
            this.#timer.stop();
            this.#timer = undefined;
        }
    }

    /**
     * Update the timer and the remaining time after transitions ended: stop the timer once it ticks for no transition,
     * and report a remaining time of zero once no transition time runs, which {@link #updateRemainingTime} skips when
     * the last reported value is zero.
     */
    #afterEnd() {
        if (!this.#timerNeeded()) {
            this.#stopTimer();
        }
        if (!this.#anyTimeRuns()) {
            this.#updateRemainingTime(0);
        }
    }

    /**
     * Stop a transition of one or more attributes that has completed successfully.
     */
    finish(name?: Transitions.PropertyOf<B>): void {
        this.#finish(
            typeof name === "string" ? [this.#propertyStates[name]].filter(state => state !== undefined) : [...this],
        );
        this.#afterEnd();
    }

    /**
     * Finish transitions without reporting the remaining time.  The caller reports it once all transitions that end
     * together are finished, so the remaining time never reaches a client before the value of one of them.
     */
    #finish(states: Transitions.PropertyState<B>[]) {
        // All end before the first hook runs, so a hook that ends or replaces another of them affects no other end
        for (const { name } of states) {
            logger.debug(this.#logPrefix, "Transition of", Diagnostic.strong(name), "finished");
            this.#remove(name);
        }
        for (const { name, configuration } of states) {
            this.#emitQuieterNow(name);
            configuration.onEnd?.();
        }
    }

    /**
     * End transitions of the owner's behavior at the request of a command, before they reach their target values.
     *
     * Unlike {@link finish} the transitions have not reached their target values, and unlike {@link stop} the end is
     * reported.  The movement stops at once.  The owner's transaction reports at its conclusion, whether it commits or
     * not, like {@link start}: first the values of the named properties, then the
     * {@link Transitions.Transition.onEnd} hooks of the ended transitions, then the remaining time, zero once no
     * transition steps.  A value that the command writes after the movement stopped, such as the value at which
     * hardware stopped, is therefore reported before the remaining time.  The values are reported also where an
     * application hook already stopped the transition with {@link stop}.  Calling this again in the same transaction
     * adds only what is new.
     *
     * The specification makes the remaining time reportable whenever it changes to zero.  Where the transition time is
     * stated elsewhere ({@link Transitions.Configuration.transitionEndTime}) the caller owns clearing it.
     *
     * Call this from a command of the owner: the owner's transaction must accept a participant, so this throws
     * `ReadOnlyError` in a read-only transaction.  An {@link Transitions.Transition.onEnd} hook must not call it.
     *
     * @param owner the behavior whose command ends the transitions
     * @param names the properties whose transitions end; all configured properties and every running transition where
     *   omitted
     */
    cancel(owner: B, names?: Iterable<Transitions.PropertyOf<B>>): void {
        // The value read before the transition ends is what the change is measured against
        const previousRemainingTime = this.remainingTime;

        const commandEnd = this.#commandEndOf(owner.context.transaction);
        commandEnd.reportsEnd = true;

        const ended: Iterable<string> =
            names ?? new Set([...Object.keys(this.#config.properties), ...Object.keys(this.#propertyStates)]);
        for (const name of ended) {
            commandEnd.ended.add(name);
            const state = this.#propertyStates[name];
            if (state === undefined) {
                continue;
            }
            this.#remove(state.name);
            if (state.configuration.onEnd !== undefined) {
                commandEnd.ends.push(state.configuration.onEnd);
            }
        }

        if (Object.keys(this.#propertyStates).length) {
            return;
        }

        this.#staticRemainingTime = 0;

        // Nothing publishes the remaining time where the transition is managed elsewhere, so the value that was
        // readable is the baseline; without it the report of zero looks like no change
        if (this.#config.manageTransitions === false && previousRemainingTime > 10) {
            this.#prevPublishedRemainingTime = previousRemainingTime;
        }
    }

    /**
     * Free resources.
     */
    async close() {
        this.#remove();

        if (this.#outstandingTick) {
            await this.#outstandingTick;
        }

        if (this.#observers) {
            this.#observers.close();
            this.#observers = undefined;
        }
        this.#instrumentedProperties = undefined;
    }

    /**
     * Set the static version of remaining time used when transition management is disabled.
     */
    set remainingTime(value: number) {
        this.#staticRemainingTime = this.#internalTimeOf(value);
    }

    /**
     * Determine time remaining in transition in the external time unit, tenths of a second by default, counted from the
     * last step.
     *
     * This is computed dynamically based on the longest running individual attribute transition whose time still runs.
     */
    get remainingTime() {
        if (this.#config.manageTransitions === false) {
            if (this.#config.transitionEndTime !== undefined) {
                const remaining = Timespan(Time.nowMs, this.#config.transitionEndTime).duration;
                if (remaining < 0) {
                    return 0;
                }
                return this.#externalTimeOf(remaining);
            }

            return this.#externalTimeOf(this.#staticRemainingTime);
        }

        let remainingTime = 0;

        for (const name in this.#propertyStates) {
            const attrState = this.#propertyStates[name];
            if (!this.#timeRuns(attrState)) {
                continue;
            }

            const untilTarget = this.#untilTarget(attrState);
            if (untilTarget !== undefined && untilTarget > remainingTime) {
                remainingTime = untilTarget;
            }
        }

        return this.#externalTimeOf(remainingTime);
    }

    #determineDistanceLeft(state: Transitions.PropertyState<B>) {
        const { distanceLeft, currentValue } = state;
        if (distanceLeft !== undefined) {
            return distanceLeft;
        }
        const { targetValue } = this.#determineTargetValue(state);
        if (targetValue === undefined) {
            return undefined;
        }
        return Math.abs(currentValue - targetValue);
    }

    /**
     * Update transitioning attributes for a behavior.
     *
     * You may override this method if you want matter.js to run a timer, but you want to handle value updates yourself.
     * Every state change in the transaction of a step that runs the default implementation counts as the timer's own,
     * including changes an override makes before or after it.  Any other write that sets the target value ends the
     * transition.
     */
    protected async step(behavior: B) {
        const now = Time.nowUs;
        this.#stepContexts.add(behavior.context);

        // Compute updated values for all transitioning attributes
        const stepped = new Array<Transitions.PropertyState<B>>();
        for (const prop of this) {
            if (!this.#timerTicksFor(prop)) {
                continue;
            }
            if (this.#holdsTargetAhead(prop)) {
                this.#reachedTargets.push(prop);
                continue;
            }
            stepped.push(prop);
            const { currentValue, name, changePerMs } = prop;
            if (typeof currentValue !== "number") {
                this.#stepError(prop.name, "value is not numeric");
                continue;
            }
            const { cyclic, min, max } = this.#config.properties[name] ?? {};

            if (cyclic && (min === undefined || max === undefined)) {
                this.#stepError(prop.name, "min/max defined for cyclic property must be set");
                continue;
            }

            // Determine the unclamped next value
            const msSinceLastStep = now - prop.prevStepAt;
            const changeSinceLastStep = changePerMs * msSinceLastStep;
            let nextValue = cyclic
                ? addValueWithOverflow(currentValue, changeSinceLastStep, min!, max!)
                : min !== undefined && max !== undefined
                  ? cropValueRange(currentValue + changeSinceLastStep, min, max)
                  : currentValue + changeSinceLastStep;

            const { targetValue, targetDescription } = this.#determineTargetValue(prop);

            // Steps add up rounding errors, so less than half a millisecond of change left counts as the target
            const reachTolerance = Math.abs(changePerMs) / 2;
            let reached = false;

            if (cyclic) {
                let distanceLeft = this.#determineDistanceLeft(prop);
                if (distanceLeft !== undefined && targetValue !== undefined) {
                    distanceLeft -= Math.abs(changeSinceLastStep);
                    if (distanceLeft <= reachTolerance) {
                        nextValue = targetValue;
                        reached = true;
                        prop.distanceLeft = 0;
                    } else {
                        prop.distanceLeft = distanceLeft;
                    }
                }
            } else {
                // Clamp nextValue to valid range
                if (prop.changePerMs < 0) {
                    if (targetValue !== undefined && nextValue <= targetValue + reachTolerance) {
                        nextValue = targetValue;
                        reached = true;
                    }
                } else if (prop.changePerMs > 0) {
                    if (targetValue !== undefined && nextValue >= targetValue - reachTolerance) {
                        nextValue = targetValue;
                        reached = true;
                    }
                } else {
                    // This shouldn't happen
                    this.#stepError(prop.name, "rate is zero");
                    continue;
                }

                // If there is no target value and no min/max value it is a configuration error and we do not step as this
                // would be infinite, which is only allowed for cyclic transitions
                if (targetValue === undefined) {
                    this.#stepError(prop.name, `there is no target value or ${targetDescription}`);
                    continue;
                }
            }

            prop.currentValue = nextValue;
            if (reached) {
                this.#reachedTargets.push(prop);
            }

            // Invoke step callback, if any
            const callbackPromise = prop.configuration.onStep?.call(behavior, nextValue);
            if (callbackPromise !== undefined) {
                await callbackPromise;
            }

            prop.prevStepAt = now;
        }

        for (const prop of stepped) {
            this.#trackedPositions.add(prop);
        }

        const applyPromise = this.applyUpdates(behavior, this.determineUpdates(behavior));
        if (MaybePromise.is(applyPromise)) {
            await applyPromise;
        }
    }

    /**
     * Determine the changes to be applied to the behavior and return as key-value object.  Properties that
     * {@link Transitions.PropertyState.awaitingFeedback await feedback}, whose target value the committed state holds
     * while their current value does not round to it, or that an override of {@link transitionGradually} runs itself
     * are left out.
     */
    protected determineUpdates(behavior: B) {
        const state = behavior.state as Record<string, number | null>;
        const changes = {} as Partial<Transitions.StateOf<B>>;

        for (const prop of this) {
            if (!this.#timerSteps(prop)) {
                continue;
            }
            const { name, currentValue } = prop;

            const nextValue = this.#roundedValue(name, currentValue);
            if (state[name] !== nextValue && (nextValue === null || typeof nextValue === "number")) {
                //logger.debug(this.#logPrefix, "Stepping", Diagnostic.strong(name), "to", nextValue);
                changes[name] = nextValue as unknown as Transitions.StateOf<B>[Transitions.PropertyOf<B>];
            }
        }

        return changes;
    }

    /**
     * The state value of a transition value: rounded, and for a cyclic property wrapped into its range.
     */
    #roundedValue(name: Transitions.PropertyOf<B>, value: number) {
        const { cyclic, min, max } = this.#config.properties[name] ?? {};
        return cyclic && min !== undefined && max !== undefined
            ? addValueWithOverflow(Math.round(value), 0, min, max)
            : Math.round(value);
    }

    /**
     * This method is called to apply the changes to the behavior.
     * The default implementation takes the changes from `determineUpdates()` and writes them to the state of the
     * behavior.  It also returns them as a key-value object, which can be useful when just requiring the changed values
     * in an extended class.
     *
     * An override that does not write the state, for example because it sends the values to hardware, gets the final
     * value once.  The transition then ends when the state reaches the target value.  The behavior stays locked while
     * the returned promise runs, so the override must not wait for a state write from another context.
     */
    protected applyUpdates(
        behavior: B,
        changes: Partial<Transitions.StateOf<B>>,
    ): MaybePromise<Partial<Transitions.StateOf<B>>> {
        const state = behavior.state as Record<string, number | null>;

        for (const name in changes) {
            const value = changes[name as Transitions.PropertyOf<B>];
            if (value !== undefined && (value === null || typeof value === "number")) {
                state[name] = value;
            }
        }

        return changes;
    }

    #step() {
        if (!this.#timerNeeded()) {
            this.#stopTimer();
            return;
        }
        this.#scheduleStep();

        // Skip steps when callbacks overrun the step interval
        if (this.#outstandingTick) {
            return;
        }

        const executeStep = async (agent: Agent) => {
            const behavior = agent.get(this.#config.type);

            // Obtain exclusive lock
            agent.context.transaction.addResourcesSync(behavior);
            await agent.context.transaction.begin();

            // Only the default step() keeps the position of a transition, so an override that skips it passes on none
            for (const prop of this) {
                this.#trackedPositions.delete(prop);
            }
            await this.step(behavior);
        };

        // A transition ends once the state holds its target, so the end is never reported before that value
        const settleReachedTargets = () => {
            const reached = this.#reachedTargets;
            this.#reachedTargets = [];
            const committed = this.#endpoint.stateOf(this.#config.type.id);
            const finished = new Array<Transitions.PropertyState<B>>();
            let settled = false;
            for (const state of reached) {
                if (this.#propertyStates[state.name] !== state) {
                    continue;
                }
                settled = true;
                if (this.#holdsTarget(state, committed[state.name])) {
                    finished.push(state);
                } else {
                    const { targetValue } = this.#determineTargetValue(state);
                    logger.debug(
                        this.#logPrefix,
                        "Transition of",
                        Diagnostic.strong(state.name),
                        "waits for the state to reach",
                        targetValue,
                        "from",
                        committed[state.name],
                    );
                    state.awaitingFeedback = true;
                }
            }

            this.#finish(finished);
            if (settled) {
                this.#afterEnd();
            }
        };

        // Create a behavior to perform actual stepping
        const promise = (this.#outstandingTick = Promise.resolve(this.#endpoint.act("transition", executeStep))
            .then(settleReachedTargets)
            .catch(error => {
                logger.error(
                    this.#logPrefix,
                    "Aborting transition due to unhandled error during step management:",
                    error,
                );
                this.#reachedTargets = [];
                this.#remove();
            })
            .finally(() => {
                if (this.#outstandingTick === promise) {
                    this.#outstandingTick = undefined;
                }
            }));
    }

    #stepError(name: string, message: string) {
        logger.warn(this.#logPrefix, "Not transitioning", Diagnostic.strong(name), "because", message);
        this.#remove(name as Transitions.PropertyOf<B>);
    }

    #determineTargetValue(state: Transitions.PropertyState<B>) {
        const { name } = state.configuration;
        let { targetValue } = state.configuration;
        const { cyclic, min: minValue, max: maxValue } = this.#config.properties[name] ?? {};
        let targetDescription = "target value";

        if (!cyclic) {
            // Determine the actual target value and clamp nextValue to valid range
            if (state.changePerMs < 0) {
                if (targetValue === undefined || (minValue !== undefined && targetValue < minValue)) {
                    targetDescription = "min value";
                    targetValue = minValue;
                }
            } else if (state.changePerMs > 0) {
                if (targetValue === undefined || (maxValue !== undefined && targetValue > maxValue)) {
                    targetDescription = "max value";
                    targetValue = maxValue;
                }
            }
        }

        return {
            targetDescription,
            targetValue,
        };
    }

    get #logPrefix() {
        return Diagnostic.squash(Diagnostic.strong(`${this.#endpoint}#${this.#config.type.name}`), `:`);
    }

    #externalTimeOf(ms: number) {
        return Math.round(ms / (this.#config.externalTimeUnit ?? Transitions.DEFAULT_EXTERNAL_TIME_UNIT));
    }

    #internalTimeOf(externalUnits: number) {
        return Millis(externalUnits * (this.#config.externalTimeUnit ?? Transitions.DEFAULT_EXTERNAL_TIME_UNIT));
    }

    /**
     * We add event handlers for any property we transition, for changes that a timer step did not make, such as
     * hardware feedback:
     *
     * | Event       | Effect while a transition of the property runs                                        |
     * |-------------|---------------------------------------------------------------------------------------|
     * | `$Changing` | {@link Transitions.Transition.onStep} in the writer's transaction, before it commits  |
     * | `$Changed`  | at the conclusion of the writer's transaction, ends the transitions of the written    |
     * |             | properties where the committed state holds their target values                        |
     *
     * A timer step reads the committed state under its lock.  It writes nothing for a transition whose target value
     * that state holds while the current value of the transition does not round to it, and ends that transition after
     * it commits.  The timer step ends the transitions it performs itself once its last step has committed and the
     * state holds the target value.
     */
    #instrumentProperty(name: Transitions.PropertyOf<B>) {
        if (this.#instrumentedProperties === undefined) {
            this.#instrumentedProperties = new Set();
        }

        if (this.#instrumentedProperties.has(name)) {
            return;
        }

        this.#instrumentedProperties.add(name);

        const changing = this.#changingEvent(name);
        if (changing === undefined) {
            return;
        }

        if (!this.#observers) {
            this.#observers = new ObserverGroup();
        }

        this.#observers.on(changing, (newValue, _oldValue, context) => {
            if (this.#stepContexts.has(context) || typeof newValue !== "number") {
                return;
            }
            const state = this.#propertyStates[name];
            if (state === undefined) {
                return;
            }

            return state.configuration.onStep?.call(this.#endpoint.agentFor(context).get(this.#config.type), newValue);
        });

        const changed = this.#changedEvent(name);
        if (changed === undefined) {
            return;
        }

        this.#observers.on(changed, (_newValue, _oldValue, context) => {
            if (context === undefined || this.#stepContexts.has(context) || !(name in this.#propertyStates)) {
                return;
            }
            this.#noteOutsideWrite(context.transaction, name);
        });
    }

    /**
     * Note a committed write of a running transition's property from outside the timer.  At the conclusion of the
     * writing transaction, the transitions then running for the written properties end where the committed state holds
     * their target values, before the next tick would end them.  A transition that starts while the write is pending
     * ends too, also one that the device runs natively.
     */
    #noteOutsideWrite(transaction: Transaction, name: Transitions.PropertyOf<B>) {
        let written = this.#outsideWritesOf.get(transaction);
        if (written === undefined) {
            written = new Set<Transitions.PropertyOf<B>>();
            const names = written;
            this.#outsideWritesOf.set(transaction, names);
            transaction.addParticipants({
                toString: () => `${this.#endpoint}#${this.#config.type.name} transitions ended by write`,
                conclusion: () => {
                    this.#outsideWritesOf.delete(transaction);
                    const committed = this.#endpoint.stateOf(this.#config.type.id);
                    const reached = new Array<Transitions.PropertyState<B>>();
                    for (const name of names) {
                        const state = this.#propertyStates[name];
                        if (state !== undefined && this.#holdsTarget(state, committed[name])) {
                            reached.push(state);
                        }
                    }
                    if (reached.length) {
                        this.#finish(reached);
                        this.#afterEnd();
                    }
                },
            });
        }
        written.add(name);
    }
}

export namespace Transitions {
    export const DEFAULT_STEP_INTERVAL = Millis(100);
    export const DEFAULT_EXTERNAL_TIME_UNIT = Millis(100);

    /**
     * A valid transitionable attribute name for the specified type.
     */
    export type AttrOf<T extends Behavior.Type> = keyof {
        [K in keyof InstanceType<T>["state"]]: T[K] extends number | undefined | null ? true : never;
    };

    /**
     * Transition configuration.
     *
     * The {@link Transitions} accesses this configuration on-demand so values that change after initial construction
     * will affect ongoing behavior.
     */
    export interface Configuration<B extends Behavior> {
        /**
         * The behavior type this configuration applies to.
         */
        readonly type: Behavior.Type & { new (agent: Agent, backing: BehaviorBacking): B };

        /**
         * If this is false we do not manage transitions and "remaining time" behaves like a normal static value.
         *
         * Default is true.
         */
        readonly manageTransitions?: boolean;

        /**
         * Interval per external time unit.  Defaults to 100ms which is appropriate for CC & LVL "remaining time"
         * attribute that is defined as 10ths of a second.
         */
        readonly externalTimeUnit?: Duration;

        /**
         * The longest time between two steps of a transition.
         *
         * A step also comes at the end time of each transition, so two steps can be closer together than this.
         *
         * Defaults to {@link DEFAULT_STEP_INTERVAL}.
         */
        readonly stepInterval?: Duration;

        /**
         * The end time for a transition if transition management is disabled, in wall-clock time as {@link Time.nowMs}.
         */
        readonly transitionEndTime?: Timestamp;

        /**
         * An observable associated with the "remaining time" value.
         *
         * If present, the {@link Transitions} forces an emit under conditions defined in spec for the "RemainingTime"
         * attribute of Level Control & Color Control clusters.
         *
         * This should also support Valve Configuration & Control cluster's "RemainingDuration" attribute with
         * additional options to support small variations in logic.
         */
        readonly remainingTimeEvent?: AsyncObservable<[oldValue: number, newValue: number, context: undefined]>;

        /**
         * The state properties that support transition.
         */
        readonly properties: Partial<Record<PropertyOf<B>, PropertyConfiguration>>;
    }

    /**
     * Configures a state property to support transitions.  This is typically an attribute but we support transition of
     * any numeric property.
     */
    export interface PropertyConfiguration {
        /**
         * A lower bound on the transition value.
         */
        readonly min?: number | undefined;

        /**
         * An upper bound on the transition value.
         */
        readonly max?: number | undefined;

        /**
         * Whether the property is cyclic: the value after `max` is `min`, and the value before `min` is `max`.
         */
        cyclic?: boolean;
    }

    export type StateOf<B extends Behavior> = {
        [N in string & keyof B["state"]]: B[N] extends number | null | undefined ? true : never;
    };

    export type PropertyOf<B extends Behavior> = keyof StateOf<B>;

    /**
     * Configuration for transition of a specific attribute.
     */
    export interface Transition<B extends Behavior> {
        /**
         * The attribute to transition.
         */
        readonly name: PropertyOf<B>;

        /**
         * The behavior instance requesting transition.
         */
        readonly owner: B;

        /**
         * The amount to change the attribute per second.
         */
        readonly changePerS?: number | null;

        /**
         * The target value for the transition.
         *
         * If the property is not transitioning "cyclic" the following rules apply:
         *
         * * If undefined, transitions to the min/max value.
         *
         * * If no min or max is defined and no target value is supplied the transition will not run.
         *
         * If the property is transitioning "cyclic" the following rules apply:
         *
         * * If undefined, the transition will be endless and needs to be stopped manually.
         *
         * * If a target value is defined, the transition logic calculates the distance to the target value and stops
         *   on the target value once this distance was processed. By default, the distance is calculated linearly, but
         *   this behavior can be overridden with the custom function below.
         */
        readonly targetValue?: number;

        /**
         * A function to calculate the distance between the current value and the target value.
         */
        calculateCyclicDistance?: (currentValue: number, targetValue: number) => number;

        /**
         * Invoked every time the transitioning value changes before committing the mutating transaction: in the
         * transaction of each timer step, and in the transaction of a numeric write from outside the timer, such as
         * hardware feedback.  A write by an override of `step()` that does not call the default counts as a write from
         * outside the timer.  Changes made here commit with the change of the value.  An error fails the transaction
         * that changes the value.
         *
         * The value of a timer step may be fractional.  For a cyclic property it lies in the range `min` up to, but
         * excluding, `max + 1`.
         */
        onStep?: (this: B, value: number) => MaybePromise<void>;

        /**
         * Invoked once the transition ends:
         *
         * | End                                   | When                                            |
         * |---------------------------------------|-------------------------------------------------|
         * | a timer step reaches the target value | after the value is reported                     |
         * | a write from outside the timer sets   | at the conclusion of the writing transaction,   |
         * | the target value                      | or at the next timer tick if that comes first   |
         * | {@link Transitions.cancel}            | at the conclusion of the cancelling transaction |
         * | {@link Transitions.start} replaces it | at the conclusion of the replacing transaction  |
         * | {@link Transitions.stop}              | before `stop` returns                           |
         *
         * A replacement that is gradual and has its own hook continues the movement, so only the replacement's hook
         * runs.
         *
         * {@link Transitions.close} and a failing step end a transition without invoking it.
         *
         * Use it to report state that moves with the transition, such as an attribute of another cluster that is
         * coupled to the property.  It may run without an action context, so it must not write state, and it must not
         * throw.
         */
        onEnd?: () => void;
    }

    /**
     * A request to {@link Transitions.start} a transition.  A {@link Transition} is a valid request.
     */
    export interface Request<B extends Behavior> extends Omit<Transition<B>, "changePerS"> {
        /**
         * The amount to change the attribute per second.
         *
         * A function computes the rate from the value the transition starts at.  {@link Transitions.start} calls it at
         * most once, before it returns.  The value is fractional where the transition starts from the position of the
         * one it replaces.  An error thrown by the function fails {@link Transitions.start}, which then ends the
         * transition it replaces.
         */
        readonly changePerS?: number | null | ((startValue: number) => number);
    }

    /**
     * Internal state related to actively transitioning attributes.
     */
    export interface PropertyState<B extends Behavior> {
        /**
         * The property name.
         */
        name: PropertyOf<B>;

        /**
         * Configuration for any active transition.
         */
        configuration: Transition<B>;

        /**
         * The current value for the transition.  It starts at the position of a replaced transition where
         * {@link Transitions.start} continues that one.
         *
         * We track separately from canonical value because we transition using floats but values are typically
         * integers.  This allows us to avoid rounding errors.
         */
        currentValue: number;

        /**
         * The change in value per millisecond.
         */
        changePerMs: number;

        /**
         * The distance left in the transition for cyclic properties.
         */
        distanceLeft?: number;

        /**
         * The time the transition held {@link currentValue}: its start, its last step, or the time the transition it
         * started from held that value.  The time is on the monotonic clock, {@link Time.nowUs}, so a step of the wall
         * clock does not move the transition.
         */
        prevStepAt: Timestamp;

        /**
         * True after the last step when the state did not hold the target value.  The timer no longer steps or applies
         * the property.  The transition ends when a write from outside the timer sets the state to the target value,
         * or as any transition ends, on a new command, {@link Transitions.stop}, {@link Transitions.cancel} or
         * {@link Transitions.finish}.
         */
        awaitingFeedback: boolean;

        /**
         * @deprecated Not read.  A remaining time of zero is reported once the transition time is over, and only where
         * a remaining time above zero was reported before.
         */
        suppressReportingRemainingTimeOnFinish?: boolean;
    }
}
