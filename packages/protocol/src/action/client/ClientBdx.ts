/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestContext } from "#action/client/ClientInteraction.js";
import type { BdxMessenger } from "#bdx/BdxMessenger.js";
import type { Duration, WorkSlot } from "@matter/general";

export interface ClientBdxRequest {
    messageTimeout?: Duration;
    queued?: boolean;
}

export interface ClientBdxResponse {
    context: RequestContext<BdxMessenger>;
    slot?: WorkSlot;
}
