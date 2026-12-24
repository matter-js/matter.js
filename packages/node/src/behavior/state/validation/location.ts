/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { asError } from "@matter/general";
import type { DataModelPath } from "@matter/model";
import type { Val } from "@matter/protocol";
import type { Supervision } from "../../supervision/Supervision.js";
import type { leaveErrorsToRemote } from "./remote-validation.js";

/**
 * Contextual information tracked during validation.
 */
export interface ValidationLocation {
    /**
     * The path to scrutinize, used for diagnostic messages.
     */
    path: DataModelPath;

    /**
     * To validate conformance and constraints we require access to sibling
     * values.  They are passed here when validating a record.
     */
    siblings?: Val.Struct;

    /**
     * Choice conformance requires context from the parent object.  This
     * context is passed here.
     */
    choices?: Record<string, ValidationLocation.Choice>;

    /**
     * Path used to create fully-qualified name for diagnostic messages.
     */
    location?: string[];

    /**
     * The owner of the values under validation, passed to a {@link Val.Dynamic} provider as it expects.  Only the
     * datasource holding the values knows the owner, and a raw state class carries no reference to reach it through.
     */
    owner?: unknown;

    /**
     * Set if the values under validation are sent to a remote node (`"outbound"`) or received from one (`"inbound"`).
     * A validation error of such a value may be left to the device to decide on rather than thrown; see
     * {@link leaveErrorsToRemote}.
     */
    remote?: "outbound" | "inbound";

    /**
     * Fallback resolver for cross-struct references.  When a name cannot be resolved in siblings or the ownership
     * hierarchy, the validator calls this function.
     */
    outerResolve?: (name: string) => Val;

    /**
     * Per-instance validation configuration.  When set, controls which validation phases run for the value and its
     * children.
     */
    config?: Supervision.Config;

    /**
     * Collects validation errors instead of throwing them, so one invalid field does not hide the errors of the
     * others.  When not set, validation stops at the first error.
     */
    errors?: Error[];
}

export namespace ValidationLocation {
    /**
     * Throw {@link error}, or record it in {@link ValidationLocation.errors} if {@link location} collects errors.
     */
    export function reject(location: ValidationLocation, error: unknown) {
        if (location.errors === undefined) {
            throw error;
        }
        location.errors.push(asError(error));
    }

    /**
     * Details a conformance choice.  Used during conformance validation.
     */
    export interface Choice {
        count: number;
        target: number;
        orMore: boolean;
        orLess: boolean;
    }
}
