/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Diagnostic, ImplementationError, Logger, MatterAggregateError, type Observable } from "@matter/general";
import { type ClusterModel, CommandElement, Conformance, FeatureSelectionErrors, Schema } from "@matter/model";
import { AttributeId, ClusterId, type ClusterType, CommandId, EventId, ValidationError } from "@matter/types";
import { Behavior } from "../Behavior.js";
import { introspectionInstanceOf } from "./cluster-behavior-utils.js";
import type { ClusterBehavior } from "./ClusterBehavior.js";
import { resolveInterElementConformance } from "./inter-element-conformance.js";
import { NameDependentElements } from "./NameDependentElements.js";

const logger = Logger.get("ValidatedElements");

/**
 * Schema whose feature selection and element IDs passed validation.
 */
const validatedSchemas = new WeakSet<ClusterModel>();

/**
 * Thrown when a {@link ClusterBehavior} cannot be constructed due to fatal errors.
 */
export class ClusterImplementationError extends MatterAggregateError {
    constructor(name: string, errors: ClusterElementError[]) {
        super(
            errors,
            Diagnostic.upgrade(
                `Cluster behavior ${name} has fatal implementation errors`,
                Diagnostic.squash("Cluster behavior", Diagnostic.strong(name), "has fatal implementation errors"),
            ),
        );
    }
}

/**
 * Thrown when a {@link ClusterBehavior} element is implemented incorrectly.
 */
export class ClusterElementError extends ImplementationError {
    constructor(element: string, message: string) {
        super(
            Diagnostic.upgrade(
                `Error in ${element}: ${message}`,
                Diagnostic.squash("Error in ", Diagnostic.strong(element), ": ", message),
            ),
        );
    }
}

/**
 * Analyzes a ClusterBehavior implementation to ensure it conforms to the Matter specification.
 *
 * As this API is accessible via vanilla JavaScript, validation includes tests for errors that TypeScript otherwise
 * prevents.
 *
 * Records elements supported and a list of errors if validation fails.
 */
export class ValidatedElements {
    /**
     * Supported attributes.
     */
    attributes = new Set<string>();

    /**
     * Attribute name → ID mapping for all supported attributes (including globals).
     */
    attributeIds = new Map<string, number>();

    /**
     * Supported commands.
     */
    commands = new Set<string>();

    /**
     * Commands that are structurally present on the prototype, including {@link Behavior.unimplemented} stubs.
     */
    presentCommands = new Set<string>();

    /**
     * Supported events.
     */
    events = new Set<string>();

    /**
     * A list of implementation errors, if any.
     */
    errors?: { element: string; message: string; fatal: boolean }[];

    #name: string;
    #type: Behavior.Type;
    #instance?: Behavior;
    #cluster: ClusterType;
    #schema: ClusterModel;
    #nameDependentElements?: NameDependentElements;
    #strict: boolean;
    #requiredCommands = new Set<string>();

    /**
     * Obtain validation information.
     *
     * Validation may run against the type alone or with a specific instance of the behavior.  The latter option allows
     * for per-instance specialization.
     *
     * A command the conformance of the cluster requires is fatal when it has no implementation. When it throws
     * {@link Behavior.unimplemented} it is fatal with {@link ValidatedElements.Options.strict strict} set and a warning
     * otherwise.
     *
     * @param type the behavior type to analyze
     * @param instance optional concrete instance of the behavior
     */
    constructor(type: ClusterBehavior.Type, instance?: Behavior, options?: ValidatedElements.Options) {
        this.#strict = options?.strict ?? false;
        this.#type = type;
        this.#instance = instance;
        this.#name = type.name;
        this.#cluster = type.cluster;
        this.#schema = Schema(type) as ClusterModel;

        if (typeof type !== "function") {
            this.error(undefined, "Is not a class", true);
        }
        if (this.#cluster === undefined) {
            this.error("cluster", "Property missing", true);
            return;
        }
        if (typeof this.#cluster !== "object") {
            this.error("cluster", "Property is not an object", true);
            return;
        }
        if (instance !== undefined && (instance === null || typeof instance !== "object")) {
            this.error("instance", "Is not an object", true);
        }

        this.#validateSchema();
        if (this.#cluster.id !== this.#schema.id) {
            this.#validateId("cluster", this.#cluster.id, ClusterId);
        }
        this.#validateAttributes();
        this.#validateCommands();
        this.#validateEvents();

        if (this.#nameDependentElements) {
            resolveInterElementConformance(this, this.#schema, this.#nameDependentElements);
        }

        this.#validateRequiredCommands();
    }

    /**
     * If there are errors, log and throw an exception.
     */
    report() {
        if (!this.errors) {
            return;
        }

        let fatalErrors: undefined | ClusterElementError[];

        for (const { element, message, fatal } of this.errors) {
            const error = new ClusterElementError(element, message);

            if (fatal) {
                if (!fatalErrors) {
                    fatalErrors = [];
                }
                fatalErrors.push(error);
            } else {
                logger.warn(error.message);
            }
        }

        if (fatalErrors) {
            throw new ClusterImplementationError(this.#type.name, fatalErrors);
        }
    }

    /**
     * Feature selection and element IDs are properties of the schema, so assess each schema once however many behaviors
     * share it.
     *
     * A peer's cluster never reaches this point, so its IDs are modeled as the peer reports them.
     */
    #validateSchema() {
        const schema = this.#schema;
        if (validatedSchemas.has(schema)) {
            return;
        }

        const errorCount = this.errors?.length ?? 0;

        for (const error of FeatureSelectionErrors(schema)) {
            this.error("features", error, true);
        }

        this.#validateId("cluster", schema.id, ClusterId);
        for (const attribute of schema.attributes) {
            this.#validateId(attribute.name, attribute.id, AttributeId);
        }
        for (const command of schema.commands) {
            if (command.id !== CommandElement.NO_ID) {
                this.#validateId(command.name, command.id, CommandId);
            }
        }
        for (const event of schema.events) {
            this.#validateId(event.name, event.id, EventId);
        }

        if ((this.errors?.length ?? 0) === errorCount) {
            validatedSchemas.add(schema);
        }
    }

    #validateId(element: string, id: number | undefined, validate: (id: number) => unknown) {
        if (id === undefined) {
            return;
        }
        try {
            validate(id);
        } catch (error) {
            ValidationError.accept(error);
            this.error(element, error.message, true);
        }
    }

    #validateAttributes() {
        let state;

        if (this.#instance) {
            state = this.#instance.state;
        } else {
            const constructor = this.#type.State;
            if (!constructor) {
                this.error("State", "Property missing", true);
                return;
            }

            try {
                state = new constructor();
            } catch (e) {
                this.error("State", "Not constructable", true);
                return;
            }
        }

        for (const member of this.#schema.conformant.attributes) {
            if (member.id === undefined) {
                continue;
            }
            const name = member.propertyName;
            const isImplemented = (state as Record<string, unknown>)[name] !== undefined;

            const applicability = member.effectiveConformance.applicabilityFor(this.#schema);

            if (applicability === Conformance.Applicability.Conditional) {
                if (!this.#nameDependentElements) {
                    this.#nameDependentElements = new NameDependentElements(this.#schema);
                }
                this.#nameDependentElements.add(member, "attribute", isImplemented);

                // Still add to sets if implemented — the resolver may remove if disallowed
                if (isImplemented) {
                    this.attributes.add(name);
                    this.attributeIds.set(name, member.id);
                }
                continue;
            }

            if (!isImplemented) {
                if (applicability === Conformance.Applicability.Mandatory) {
                    this.error(`State.${name}`, "Mandatory element unsupported", false);
                }
                continue;
            }

            this.attributes.add(name);
            this.attributeIds.set(name, member.id);
        }
    }

    #validateCommands() {
        let implementations;

        if (this.#instance) {
            implementations = this.#instance;
        } else {
            try {
                implementations = introspectionInstanceOf(this.#type);
            } catch (e) {
                this.error("constructor", "Not constructable", true);
                return;
            }
        }

        for (const member of this.#schema.conformant.commands) {
            if (member.isResponse) {
                continue;
            }

            const name = member.propertyName;
            const applicability = member.effectiveConformance.applicabilityFor(this.#schema);
            const implementation = (implementations as Record<string, unknown>)[name];
            const isPresent = name in implementations && implementation !== undefined;

            if (applicability === Conformance.Applicability.Conditional) {
                if (!this.#nameDependentElements) {
                    this.#nameDependentElements = new NameDependentElements(this.#schema);
                }

                // For commands, we need to determine isImplemented more carefully:
                // present + is a function + not unimplemented = truly implemented
                let isImplemented = false;
                if (isPresent && typeof implementation === "function") {
                    this.presentCommands.add(name);
                    if (implementation !== Behavior.unimplemented) {
                        isImplemented = true;
                        this.commands.add(name);
                    }
                }

                this.#nameDependentElements.add(member, "command", isImplemented);
                continue;
            }

            if (isPresent && typeof implementation !== "function") {
                this.error(name, `Implementation is not a function`, true);
                continue;
            }

            if (applicability === Conformance.Applicability.Mandatory) {
                this.requireCommand(name);
            }

            if (!isPresent) {
                continue;
            }

            this.presentCommands.add(name);

            if (implementation !== Behavior.unimplemented) {
                this.commands.add(name);
            }
        }
    }

    /**
     * Record that the conformance of the cluster requires command `name`. Only effective while the constructor
     * runs.
     *
     * @internal
     */
    requireCommand(name: string) {
        this.#requiredCommands.add(name);
    }

    #validateRequiredCommands() {
        for (const name of this.#requiredCommands) {
            if (!this.presentCommands.has(name)) {
                this.error(name, "Implementation missing", true);
            } else if (!this.commands.has(name)) {
                this.error(
                    name,
                    this.#strict
                        ? "Throws unimplemented exception, refused by strict validation"
                        : "Throws unimplemented exception",
                    this.#strict,
                );
            }
        }
    }

    #validateEvents() {
        const constructor = this.#type.Events;
        if (!constructor) {
            // No Events class — only an error if there are mandatory conformant events
            for (const member of this.#schema.conformant.events) {
                if (
                    member.effectiveConformance.applicabilityFor(this.#schema) === Conformance.Applicability.Mandatory
                ) {
                    this.error("Events", "Implementation missing", true);
                    return;
                }
            }
            return;
        }

        let emitters;

        if (this.#instance) {
            emitters = this.#instance.events;
        } else {
            try {
                emitters = new constructor() as unknown as Record<string, Observable>;
            } catch (e) {
                this.error("Events", "Not constructable", true);
                return;
            }
        }

        for (const member of this.#schema.conformant.events) {
            const name = member.propertyName;
            const isImplemented = name in emitters;

            const applicability = member.effectiveConformance.applicabilityFor(this.#schema);

            if (applicability === Conformance.Applicability.Conditional) {
                if (!this.#nameDependentElements) {
                    this.#nameDependentElements = new NameDependentElements(this.#schema);
                }
                this.#nameDependentElements.add(member, "event", isImplemented);

                // Still add to sets if implemented — the resolver may remove if disallowed
                if (isImplemented) {
                    this.events.add(name);
                }
                continue;
            }

            if (!isImplemented) {
                if (applicability === Conformance.Applicability.Mandatory) {
                    this.error(`cluster.events.${name}`, "Implementation missing", true);
                }
                continue;
            }

            this.events.add(name);
        }
    }

    error(element: string | undefined, message: string, fatal: boolean) {
        if (!this.errors) {
            this.errors = [];
        }
        const name = element === undefined ? this.#name : `${this.#name}.${element}`;

        this.errors?.push({ element: name, message, fatal });
    }
}

export namespace ValidatedElements {
    export interface Options {
        /**
         * Treat every required command that throws {@link Behavior.unimplemented} as fatal.
         */
        strict?: boolean;
    }
}
