/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HttpEndpoint } from "@matter/general";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * This is a pluggable component that handles the upgrade to a WsConnection.
 *
 * We do not implement directly here because Node.js does not support WebSocket servers natively, so we must use a
 * third-party dependency.
 */
export interface WsAdapter {
    handle(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<HttpEndpoint.WsConnection>;
    close(): Promise<void>;
}

export namespace WsAdapter {
    // oxlint-disable-next-line prefer-const
    export let defaultFactory = undefined as undefined | Factory;

    export interface Factory {
        (): WsAdapter;
    }
}
