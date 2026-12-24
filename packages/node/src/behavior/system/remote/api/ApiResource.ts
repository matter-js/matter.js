/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ValidationLocation } from "#behavior/state/validation/location.js";
import { RootSupervisor } from "#behavior/supervision/RootSupervisor.js";
import type { ValueSupervisor } from "#behavior/supervision/ValueSupervisor.js";
import { type Abort, InternalError, type MaybePromise, NotImplementedError } from "@matter/general";
import { any, type DataModelPath, type Schema } from "@matter/model";
import { Envelope } from "./Envelope.js";
import type { LocalResponse } from "./LocalResponse.js";

/**
 * A node in the logical API tree structure.
 *
 * {@link ApiResource}s are ephemeral objects created on-demand as the server navigates paths.
 */
export abstract class ApiResource {
    /**
     * The item's identifier in the logical model path.
     */
    abstract readonly id: string;

    /**
     * The item's owner, if any.
     */
    readonly parent?: ApiResource;

    /**
     * Data model path used for diagnostics.
     */
    abstract readonly dataModelPath: DataModelPath;

    /**
     * Value supervisor, if any.
     */
    abstract readonly supervisor?: ValueSupervisor;

    /**
     * Data value.
     */
    abstract readonly value: unknown;

    /**
     * Indicates whether this is an RPC endpoint.
     */
    readonly isInvocable: boolean = false;

    /**
     * Indicates whether this is an event endpoint.
     */
    readonly isSubscribable: boolean = false;

    /**
     * The {@link ApiResource.Kind} for {@link value}.
     */
    abstract readonly valueKind: ApiResource.Kind;

    constructor(parent: undefined | ApiResource) {
        this.parent = parent;
    }

    /**
     * Retrieve the body of the item.
     */
    read() {
        if (this.value === undefined) {
            return;
        }

        return new Envelope({
            supervisor: this.supervisor ?? RootSupervisor.for(any),
            js: this.value,
        });
    }

    /**
     * Create or replace item.
     */
    write(_request: Envelope.Data): void {
        throw new NotImplementedError();
    }

    /**
     * Update item using matter.js patch semantics.
     */
    patch(_request: Envelope.Data): MaybePromise<void> {
        throw new NotImplementedError();
    }

    /**
     * Add a child item of this item.
     */
    add(_request: Envelope.Data): MaybePromise<void> {
        throw new NotImplementedError();
    }

    /**
     * Remove this item.
     */
    delete(): MaybePromise<void> {
        throw new NotImplementedError();
    }

    /**
     * The {@link Schema} for this resource subtree.
     */
    get schema() {
        return this.supervisor?.schema;
    }

    /**
     * Obtain the appropriate {@link ValueSupervisor} for a {@link Schema} in this subtree.
     */
    supervisorFor(schema: Schema) {
        return this.rootSupervisor?.get(schema) ?? RootSupervisor.for(schema);
    }

    /**
     * The {@link RootSupervisor} for this resource subtree.
     */
    get rootSupervisor(): RootSupervisor | undefined {
        return this.parent?.rootSupervisor;
    }

    /**
     * The session that validates values for this resource subtree.
     */
    get session(): ValueSupervisor.Session {
        if (this.parent === undefined) {
            throw new InternalError(`Remote API resource ${this.id} has no endpoint to validate against`);
        }
        return this.parent.session;
    }

    /**
     * Whether this resource subtree belongs to a remote node, a peer or a group, rather than to a server node.  A value
     * it validates is sent to or received from that node.
     */
    get isRemote(): boolean {
        return this.parent?.isRemote ?? false;
    }

    /**
     * The {@link ValidationLocation.remote} of a value this resource subtree sends to its node.
     */
    get outbound(): ValidationLocation["remote"] {
        return this.isRemote ? "outbound" : undefined;
    }

    /**
     * The {@link ValidationLocation.remote} of a value this resource subtree receives from its node.
     */
    get inbound(): ValidationLocation["remote"] {
        return this.isRemote ? "inbound" : undefined;
    }

    /**
     * Execute a procedure.
     */
    async invoke(_request?: Envelope.Data): Promise<undefined | Envelope> {
        throw new NotImplementedError();
    }

    /**
     * Subscribe to events.
     */
    // oxlint-disable-next-line require-yield
    async *subscribe(
        _abort: Abort.Signal,
        _request?: Envelope.Data,
    ): AsyncGenerator<Envelope<LocalResponse>, void, void> {
        throw new NotImplementedError();
    }

    /**
     * Retrieve a child with the specified ID.
     */
    async childFor(_id: string): Promise<ApiResource | void> {
        return undefined;
    }
}

export namespace ApiResource {
    /**
     * "Kind" values provided in response JSON payloads.
     */
    export type Kind =
        | "ok"
        | "node"
        | "endpoint"
        | "index"
        | "cluster"
        | "attribute"
        | "field"
        | "error"
        | "command"
        | "response"
        | "changes";
}
