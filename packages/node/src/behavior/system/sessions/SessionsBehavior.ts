/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServerNode } from "#node/ServerNode.js";
import { EventEmitter, Observable } from "@matter/general";
import {
    type ExposedFabricInformation,
    type NodeSession,
    type SessionIntervals,
    SessionManager,
    type Subscription,
} from "@matter/protocol";
import type { NodeId } from "@matter/types";
import type { NodeLifecycle } from "../../../node/NodeLifecycle.js";
import { Behavior } from "../../Behavior.js";

/**
 * Active {@link ServerNode} client sessions.
 */
export class SessionsBehavior extends Behavior {
    static override readonly id = "sessions";

    declare readonly state: SessionsBehavior.State;
    declare readonly events: SessionsBehavior.Events;
    declare internal: SessionsBehavior.Internal;

    override initialize() {
        const env = this.env;
        if (env.has(SessionManager)) {
            this.#enterOnlineMode(env.get(SessionManager));
        }
        this.reactTo((this.endpoint.lifecycle as NodeLifecycle).offline, this.#enterOfflineMode);
    }

    #convertToExposedSession(session: NodeSession): SessionsBehavior.Session {
        return {
            name: `${session.via}`,
            nodeId: session.nodeId,
            peerNodeId: session.peerNodeId,
            fabric: session.fabric?.externalInformation,
            isPeerActive: session.isPeerActive,
            ...session.wallClockActivity,
            numberOfActiveSubscriptions: session.subscriptions.size,
        };
    }

    #enterOnlineMode(sessions: SessionManager) {
        this.reactTo(sessions.sessions.added, this.#sessionOpened);

        this.reactTo(sessions.sessions.deleted, this.#sessionClosed);

        this.reactTo(sessions.subscriptionsChanged, this.#subscriptionsChanged, { lock: true });
    }

    #sessionOpened(session: NodeSession) {
        if (session.isPase) {
            return;
        }
        const exposedSession = this.#convertToExposedSession(session);
        this.state.sessions[session.id] = exposedSession;
        this.events.opened.emit(exposedSession);
    }

    #sessionClosed(session: NodeSession) {
        if (!(session.id in this.state.sessions)) {
            return;
        }

        delete this.state.sessions[session.id];
        this.events.closed.emit(this.#convertToExposedSession(session));
    }

    #subscriptionsChanged(session: NodeSession, subscription: Subscription) {
        if (session.isPase) {
            return;
        }

        // When subscription was added then inform SubscriptionsBehavior, but not again when it moves to another session
        if (session.subscriptions.has(subscription) && !this.internal.announcedSubscriptions.has(subscription)) {
            this.internal.announcedSubscriptions.add(subscription);
            this.events.subscriptionAdded.emit(subscription);
        }

        const sessionEntry = this.state.sessions[session.id];
        if (sessionEntry === undefined) {
            return;
        }

        sessionEntry.numberOfActiveSubscriptions = session.subscriptions.size;
        this.state.sessions[session.id] = sessionEntry;
        this.events.subscriptionsChanged.emit(sessionEntry);
    }

    #enterOfflineMode() {
        this.state.sessions = {};
    }
}

export namespace SessionsBehavior {
    export interface Session {
        name: string;
        nodeId: NodeId;
        peerNodeId: NodeId;
        fabric?: ExposedFabricInformation;
        isPeerActive: boolean;
        lastInteractionTimestamp: number | undefined;
        lastActiveTimestamp: number | undefined;
        numberOfActiveSubscriptions: number;
    }

    export class State {
        sessions: Record<number, Session> = {};

        /**
         * Session intervals this node uses and advertises.  Applied when the node starts; values you omit fall back to
         * the Matter defaults.  Non-default values are also carried in the operational DNS-SD advertisement
         * (SII/SAI/SAT).
         */
        intervals?: Partial<SessionIntervals>;
    }

    export class Internal {
        announcedSubscriptions = new WeakSet<Subscription>();
    }

    export class Events extends EventEmitter {
        opened = Observable<[session: Session]>();
        closed = Observable<[session: Session]>();
        subscriptionsChanged = Observable<[session: Session]>();
        subscriptionAdded = Observable<[subscription: Subscription]>();
    }
}
