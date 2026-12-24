/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LogLevel } from "@matter/general";
import type { NodeId } from "@matter/types";

/**
 * Messages sent to the controller process.
 *
 * TODO - temporary protocol; convert to standard controller messaging/RPC once implemented
 */
export type Message = Message.Commission | Message.Subscribe | Message.Reset;

/**
 * Messages sent to the device process.
 */
export type DeviceMessage = DeviceMessage.Start | DeviceMessage.AwaitOnline | DeviceMessage.Stop;

export function Message(definition: Message) {
    return definition;
}

export namespace Message {
    export interface Acknowledged {
        exchangeNo: number;
    }

    export interface TargetsNode {
        nodeId?: NodeId; // Defaults to 1
    }

    export interface Commission extends Acknowledged, TargetsNode {
        kind: "commission";
        discriminator: number;
        passcode: number;
    }

    export interface Subscribe extends Acknowledged, TargetsNode {
        kind: "subscribe";
    }

    export interface Reset extends Acknowledged {
        kind: "reset";
    }

    export type Inbound = Ack | Log;

    export interface Ack extends Acknowledged {
        kind: "ack";
        exchangeNo: number;
        result?: unknown;
        error?: string;
    }

    export interface Log {
        kind: "log";
        level: LogLevel;
        message: string;
    }
}

export namespace DeviceMessage {
    export interface Start extends Message.Acknowledged {
        kind: "start";
    }

    export interface AwaitOnline extends Message.Acknowledged {
        kind: "await-online";
    }

    export interface Stop extends Message.Acknowledged {
        kind: "stop";
    }
}

/**
 * Messages sent to the controller heap-profiling process.
 */
export type ControllerMessage =
    | ControllerMessage.Start
    | ControllerMessage.Commission
    | ControllerMessage.Snapshot
    | ControllerMessage.Stop;

export namespace ControllerMessage {
    export interface Start extends Message.Acknowledged {
        kind: "start";
    }

    export interface Commission extends Message.Acknowledged {
        kind: "commission";
        discriminator: number;
        passcode: number;
        nodeId: number;
    }

    export interface Snapshot extends Message.Acknowledged {
        kind: "snapshot";
        path: string;
    }

    export interface Stop extends Message.Acknowledged {
        kind: "stop";
    }
}
