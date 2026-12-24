/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Branded, hex } from "@matter/general";
import { ValidationOutOfBoundsError, validatorOf } from "../common/ValidationError.js";
import { TlvUInt32 } from "../tlv/TlvNumber.js";
import { TlvWrapper } from "../tlv/TlvWrapper.js";
import { Mei } from "./ManufacturerExtensibleIdentifier.js";

/**
 * An EVent ID is a 32 bit number and indicates an event defined in a cluster specification.
 *
 * @see {@link MatterSpecification.v161.Core} § 7.19.2.33
 */
export type EventId = Branded<number, "EventId">;

export function EventId(eventId: number, validate = true): EventId {
    if (!validate) {
        return eventId as EventId;
    }
    const { typeSuffix } = Mei.fromMei(eventId);
    if (typeSuffix >= 0x00 && typeSuffix <= 0xff) {
        return eventId as EventId;
    }
    throw new ValidationOutOfBoundsError(`Invalid event ID 0x${hex.fixed(eventId, 8)}: the suffix must be 0x00 - 0xff`);
}

export namespace EventId {
    export const isValid = validatorOf(EventId);
}

/** Tlv schema for an Event Id. */
export const TlvEventId = new TlvWrapper<EventId, number>(
    TlvUInt32,
    eventId => eventId,
    value => EventId(value, false), // No automatic validation on decode
);
