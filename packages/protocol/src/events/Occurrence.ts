/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Timestamp } from "@matter/general";
import type { ClusterId, EndpointNumber, EventId, EventNumber, Priority } from "@matter/types";

/**
 * Description of a single event occurrence.
 */
export interface Occurrence {
    endpointId: EndpointNumber;
    clusterId: ClusterId;
    eventId: EventId;
    epochTimestamp: Timestamp;
    priority: Priority;
    payload: unknown;
}

/**
 * A persisted {@link Occurrence} with an allocated ID.
 */
export interface NumberedOccurrence extends Occurrence {
    number: EventNumber;
}
