/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Diagnostic, InternalError, LogDestination, LogFormat, LogLevel } from "@matter/main";
import type { LineQueue } from "@matter/testing";

/**
 * Which kind of participant a log belongs to, so a destination writes only its own.
 */
export type LogOriginKind = "device" | "adapter";

interface Registration {
    kind: LogOriginKind;
    queue: LineQueue;
}

/**
 * Weak so an origin that is never released — a device whose `initialize()` threw, a run abandoned mid-test — cannot
 * pin what it names for the life of the process.  This also makes the module safe across `Boot.reboot()`, which
 * replaces the destinations below but leaves module state alone: a registration whose environment is gone is
 * unreachable rather than stale.
 */
const registrations = new WeakMap<Diagnostic.Origin, Registration>();

/**
 * Claim every log message originating at `origin` for {@link queue}, until the returned function is called.
 *
 * matter.js stamps each message with the environment of the component that wrote it, so a line reaches the right log
 * even when it comes from a socket or timer callback, where no call stack identifies the node.
 */
/**
 * Whether a certification participant has claimed a log origin since the last {@link forgetLogOriginClaims}.
 *
 * Every chip spec file loads this module, but only a certification test claims origins.  A destination's fallback for
 * an unclaimed line is meaningful only once something claims lines at all: in an ordinary chip run nothing does, so
 * without this every line is "unclaimed" and the fallback reports the entire log.
 */
export function logOriginsAreClaimed() {
    return originsClaimed;
}

/**
 * Forget that any origin was claimed.  Called per spec file, so a certification file does not leave a following
 * ordinary file treating its lines as unclaimed.
 */
export function forgetLogOriginClaims() {
    originsClaimed = false;
}

let originsClaimed = false;

export function registerLogOrigin(origin: Diagnostic.Origin, kind: LogOriginKind, queue: LineQueue) {
    const existing = registrations.get(origin);
    if (existing !== undefined) {
        throw new InternalError(
            `Log origin "${origin.name}" is already registered as a ${existing.kind}; two participants sharing one ` +
                "environment would misattribute each other's logs",
        );
    }

    const registration: Registration = { kind, queue };
    registrations.set(origin, registration);
    originsClaimed = true;

    return () => {
        // Only our own registration: a later participant in the same environment keeps its routing
        if (registrations.get(origin) === registration) {
            registrations.delete(origin);
        }
    };
}

/**
 * The registration a message belongs to, if any.
 *
 * A node builds services in child environments, so this searches the message origin's ancestors as well.
 */
function registrationFor(message: Diagnostic.Message) {
    for (let origin = message.origin; origin !== undefined; origin = origin.parent) {
        const registration = registrations.get(origin);
        if (registration !== undefined) {
            return registration;
        }
    }
}

/**
 * A log destination that writes each message to the log of the participant it originates from.
 *
 * `fallback` receives a message that originates nowhere this module knows — every component that still logs through a
 * shared logger, which is all but a few.  It must not be dropped: matter.js reports a crashed endpoint and a crashed
 * runtime through the logger too, from work no call of ours encloses.
 */
export function OriginDestination(name: string, kind: LogOriginKind, fallback: (text: string) => void) {
    return LogDestination({
        name,
        // Cert patterns that anchor on "<facility> <text>" need claimed lines unlabelled; a claimed line's participant is
        // implied by the log it lands in, an unclaimed line keeps its label as the only clue to which node wrote it
        format: message =>
            LogFormat.formats.plain(
                registrationFor(message) === undefined ? message : { ...message, origin: undefined },
            ),

        // A participant's log is evidence, not console noise, so it carries what a component logs per operation --
        // a session evicted with its connection, for one -- which the level a person watches a run at leaves out
        level: LogLevel.DEBUG,

        write(text: string, message: Diagnostic.Message) {
            const registration = registrationFor(message);
            if (registration === undefined) {
                fallback(text);
                return;
            }
            if (registration.kind === kind) {
                registration.queue.push(text);
            }
        },
    });
}
