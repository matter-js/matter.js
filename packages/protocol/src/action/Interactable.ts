/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InteractionSettings } from "./InteractionSettings.js";
import type { Invoke } from "./request/Invoke.js";
import type { Read } from "./request/Read.js";
import type { Subscribe } from "./request/Subscribe.js";
import type { Write } from "./request/Write.js";
import type { InvokeResult } from "./response/InvokeResult.js";
import type { ReadResult } from "./response/ReadResult.js";
import type { SubscribeResult } from "./response/SubscribeResult.js";
import type { WriteResult } from "./response/WriteResult.js";
import type { AccessControl } from "./server/AccessControl.js";

export type InteractionSession = AccessControl.Session & InteractionSettings;

/**
 * Objects implementing this interface can participate in Matter interactions.
 */
export interface Interactable<SessionT = InteractionSession> {
    /**
     * Perform a Matter read interaction.
     */
    read(request: Read, session?: SessionT): ReadResult;

    /**
     * Perform a Matter subscribe interaction.
     */
    subscribe(request: Subscribe, session?: SessionT): SubscribeResult;

    /**
     * Perform a Matter write interaction.
     */
    write<T extends Write>(request: T, session?: SessionT): WriteResult<T>;

    /**
     * Perform a Matter invoke interaction.
     */
    invoke(request: Invoke, session?: SessionT): InvokeResult;
}
