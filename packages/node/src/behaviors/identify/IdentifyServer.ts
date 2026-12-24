/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { Supervision } from "#behavior/supervision/Supervision.js";
import { type MaybePromise, Observable, Seconds, Time, type Timer, type Transaction } from "@matter/general";
import { Identify } from "@matter/types/clusters/identify";
import { IdentifyBehavior } from "./IdentifyBehavior.js";

/**
 * This is the default server implementation of {@link IdentifyBehavior}.
 *
 * This implementation includes all features of {@link Identify.Cluster} and implements all mandatory commands. You should use
 * {@link IdentifyServer.with} to specialize the class for the features your implementation supports. Alternatively
 * you can extend this class and override the methods you need to change or add mandatory commands.
 *
 * Beside the standard state values the following additional state values are available:
 * * `isIdentifying` - Indicates if the device is currently identifying.
 *
 * Beside the standard events the following additional events are available:
 * * `startIdentifying` - Emitted when the device starts identifying. Use it to start your own identifying logic. This is mandatory.
 * * `stopIdentifying` - Emitted when the device stops identifying. This is mandatory. Also emitted when the endpoint closes or resets while identifying; an endpoint that closes no longer accepts `act()` or `set()`.
 * * `effectTriggered` - Emitted when an effect should be triggered. Use it to trigger the effect. Depending on the device type this is mandatory!
 *
 * The following protected methods are available for override:
 * * `suppressTriggerEffect` - Decides whether the TriggerEffect command is supported by this endpoint.
 */
export class IdentifyServer extends IdentifyBehavior {
    declare protected internal: IdentifyServer.Internal;
    declare readonly state: IdentifyServer.State;
    declare readonly events: IdentifyServer.Events;

    override initialize(): MaybePromise {
        if (this.state.identifyType === undefined) {
            this.state.identifyType = Identify.IdentifyType.None;
        }

        // Storage keeps IdentifyTime because it is writable, but identification never continues after a restart
        if (this.state.identifyTime !== 0) {
            this.state.identifyTime = 0;
        }

        // Only the countdown's own steps are quiet, except when they reach 0 (§1.2.5.1)
        const internal = this.internal;
        this.events.identifyTime$Changed.quiet.config = {
            shouldEmit: (newValue, oldValue, context) =>
                context === undefined ||
                !internal.countdownSteps.delete(context.transaction) ||
                newValue === 0 ||
                oldValue === 0
                    ? "now"
                    : false,
            suppressionEnabled: false,
        };

        this.internal.identifyTimer = Time.getPeriodicTimer(
            "Identify time update",
            Seconds.one,
            this.callback(this.#identifyTick, { lock: true }),
        );

        // So whenever the attribute OR the identify command was invoked we react to it.
        this.reactTo(this.events.identifyTime$Changed, this.#identifyTimeChangedHandler);

        this.suppressTriggerEffect();
    }

    /**
     * Withdraw support for the optional TriggerEffect command.
     *
     * Support is retained when {@link triggerEffect} is implemented rather than inherited, or when the schema
     * declares the command supported.  The latter covers device types that require the command, such as lights and
     * plug-in units, as well as `IdentifyServer.alter({ commands: { triggerEffect: { optional: false } } })` and
     * `IdentifyServer.enable({ commands: { triggerEffect: true } })`.
     *
     * Override with an empty implementation to offer the command in any other case.  Note that an override on a
     * type derived via `alter()`, `enable()` or `with()` must be public, as {@link IdentifyServer.ExtensionInterface}
     * exposes this method publicly to such types.
     *
     * Withdrawal applies to the Matter view of the endpoint.  Local invocation via the agent still runs
     * {@link triggerEffect}.
     */
    protected suppressTriggerEffect() {
        if (this.triggerEffect !== IdentifyServer.prototype.triggerEffect) {
            return;
        }

        const schema = this.type.schema;
        const command = schema.commands("triggerEffect");
        if (command === undefined || schema.scope.hasOperationalSupport(command)) {
            return;
        }

        this.triggerEffect = Behavior.unimplemented;
    }

    #startIdentifying() {
        if (!this.internal.identifyTimer?.isRunning) {
            this.internal.identifyTimer?.start();
        }
        if (!this.state.isIdentifying) {
            this.state.isIdentifying = true;
            this.internal.awaitsStop = true;
            this.events.startIdentifying.emit();
        }
    }

    #stopIdentifying() {
        if (this.state.isIdentifying) {
            this.state.isIdentifying = false;
            this.#emitStop();
        }
    }

    #emitStop() {
        if (this.internal.awaitsStop) {
            this.internal.awaitsStop = false;
            this.events.stopIdentifying.emit();
        }
    }

    #identifyTimeChangedHandler() {
        if (this.state.identifyTime === 0) {
            this.internal.identifyTimer?.stop();
            this.#stopIdentifying();
        } else {
            this.#startIdentifying();
        }
    }

    override async [Symbol.asyncDispose]() {
        this.internal.identifyTimer?.stop();
        this.#emitStop();
        await super[Symbol.asyncDispose]?.();
    }

    #identifyTick() {
        this.internal.countdownSteps.add(this.context.transaction);
        this.state.identifyTime = Math.max(this.state.identifyTime - 1, 0);
    }

    override identify({ identifyTime }: Identify.IdentifyRequest): MaybePromise {
        this.state.identifyTime = identifyTime;
    }

    /**
     * Emits {@link IdentifyServer.Events.effectTriggered}.  While the endpoint identifies, the effect acts on the
     * countdown as the CHIP SDK does: `FinishEffect` ends it at the next countdown step, `StopEffect` ends it at once, and
     * every other effect ends it, emitting {@link IdentifyServer.Events.stopIdentifying}, before it is triggered.  Neither
     * `FinishEffect` nor `StopEffect` is triggered then.
     *
     * @see {@link MatterSpecification.v161.Cluster} § 1.2.6.2
     */
    override triggerEffect(effect: Identify.TriggerEffectRequest): MaybePromise {
        if (Identify.EffectVariant[effect.effectVariant] === undefined) {
            effect = { ...effect, effectVariant: Identify.EffectVariant.Default };
        }

        if (this.state.identifyTime > 0) {
            switch (effect.effectIdentifier) {
                case Identify.EffectIdentifier.FinishEffect:
                    this.state.identifyTime = 1;
                    return;

                case Identify.EffectIdentifier.StopEffect:
                    this.state.identifyTime = 0;
                    return;

                default:
                    // The timer stops when this change commits, so a rollback leaves the countdown running
                    this.state.identifyTime = 0;
                    this.#stopIdentifying();
            }
        }

        this.events.effectTriggered.emit(effect);
    }
}

export namespace IdentifyServer {
    export class Internal {
        identifyTimer?: Timer;

        /**
         * Whether {@link Events.startIdentifying} was emitted without a {@link Events.stopIdentifying} yet.  Unlike
         * {@link State.isIdentifying} this needs no lock, so closing does not wait for an unfinished transaction.
         */
        awaitsStop = false;

        /** Transactions of countdown steps, which the report filter of IdentifyTime treats as quiet. */
        countdownSteps = new WeakSet<Transaction>();
    }

    export class State extends IdentifyBehavior.State {
        isIdentifying: boolean = false;
    }

    export class Events extends IdentifyBehavior.Events {
        startIdentifying = Observable();
        stopIdentifying = Observable();
        effectTriggered = Observable<[effect: Identify.TriggerEffectRequest]>();
    }

    export declare const ExtensionInterface: {
        suppressTriggerEffect(): void;
    };
}

// TODO - Refuse an EffectIdentifier or EffectVariant that its enum does not define with CONSTRAINT_ERROR once the CHIP
// SDK does; it accepts any value today, and the CHIP TriggerEffect tests expect that
for (const field of ["effectIdentifier", "effectVariant"]) {
    Supervision(IdentifyServer, "triggerEffect", field).validate = false;
}
