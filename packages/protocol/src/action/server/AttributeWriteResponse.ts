/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InteractionSession } from "#action/Interactable.js";
import type { AttributeTypeProtocol, ClusterProtocol, EndpointProtocol, NodeProtocol } from "#action/protocols.js";
import type { Write } from "#action/request/Write.js";
import type { WriteResult } from "#action/response/WriteResult.js";
import { AccessControl, hasRemoteActor } from "#action/server/AccessControl.js";
import { DataResponse, FallbackLimits } from "#action/server/DataResponse.js";
import { Diagnostic, InternalError, Logger, serialize, toHex } from "@matter/general";
import {
    AccessLevel,
    type AttributeModel,
    DataModelPath,
    ElementTag,
    FabricIndex as FabricIndexField,
    SecretRedaction,
} from "@matter/model";
import {
    ArraySchema,
    type AttributePath,
    type EndpointNumber,
    FabricIndex,
    Status,
    StatusResponseError,
    type TlvSchema,
    type TlvStream,
} from "@matter/types";
import { Subject } from "./Subject.js";

const logger = Logger.get("AttributeWriteResponse");

/**
 * Implements write of attribute data for Matter "write" interactions.
 *
 * TODO - profile; ensure nested functions are properly JITed and/or inlined
 */
export class AttributeWriteResponse<
    SessionT extends InteractionSession = InteractionSession,
> extends DataResponse<SessionT> {
    #fabricIndex: FabricIndex;
    #isHeldByOtherWrite?: AttributeWriteResponse.Options<SessionT>["isHeldByOtherWrite"];
    // The following state updates as data producers execute.  This serves both to convey state between functions and as
    // a cache between producers that touch the same endpoint and/or cluster
    #currentEndpoint?: EndpointProtocol;
    #currentCluster?: ClusterProtocol;

    // Count how many attribute status (on error) and attribute values (on success) we have emitted
    #statusCount = 0;
    #successCount = 0;
    #errorCount = 0;

    constructor(node: NodeProtocol, session: SessionT, options?: AttributeWriteResponse.Options<SessionT>) {
        super(node, session);
        this.#fabricIndex = session.fabric ?? FabricIndex.NO_FABRIC;
        this.#isHeldByOtherWrite = options?.isHeldByOtherWrite;
    }

    async process({ writeRequests, suppressResponse }: Write): Promise<WriteResult.AttributeStatus[] | undefined> {
        using _writing = this.join("writing");

        const writeResponses = new Array<WriteResult.AttributeStatus>();
        for (const { path, data, dataVersion } of writeRequests) {
            // Spec 1.5: WildcardPathFlags SHALL ONLY be used for Read or Subscribe interactions
            if (path.wildcardPathFlags) {
                throw new StatusResponseError(
                    "WildcardPathFlags are not allowed in write interactions",
                    Status.InvalidAction,
                );
            }

            if (path.endpointId === undefined || path.clusterId === undefined || path.attributeId === undefined) {
                // dataVersion silently ignored for Wildcard?
                const responses = await this.#processWildcard(path, data);
                if (responses !== undefined) {
                    writeResponses.push(...responses);
                }
            } else {
                if (Subject.isGroup(this.session.subject)) {
                    // Group command cannot be concrete paths
                    throw new StatusResponseError("Group writes can not be concrete paths", Status.InvalidAction);
                }
                writeResponses.push(
                    await this.#writeConcrete(path as WriteResult.ConcreteAttributePath, data, dataVersion),
                );
            }
        }

        if (!suppressResponse) {
            return writeResponses;
        }
        return undefined;
    }

    /** Guarded accessor for this.#currentEndpoint.  This should never be undefined */
    get #guardedCurrentEndpoint() {
        if (this.#currentEndpoint === undefined) {
            throw new InternalError("currentEndpoint is not set. Should never happen");
        }
        return this.#currentEndpoint;
    }

    /** Guarded accessor for this.#currentCluster.  This should never be undefined */
    get #guardedCurrentCluster(): ClusterProtocol {
        if (this.#currentCluster === undefined) {
            throw new InternalError("currentCluster is not set. Should never happen");
        }
        return this.#currentCluster;
    }

    get counts() {
        return {
            status: this.#statusCount,
            success: this.#successCount,
            existent: this.#successCount + this.#errorCount,
        };
    }

    /**
     * Validate a wildcard path and update internal state.
     */
    async #processWildcard(path: AttributePath, value: TlvStream) {
        const { nodeId, endpointId } = path;

        if (nodeId !== undefined && nodeId !== this.nodeId) {
            return;
        }

        const isGroupPath = Subject.isGroup(this.session.subject);
        if (endpointId === undefined) {
            let groupEndpoints: EndpointNumber[] | undefined;
            if (isGroupPath) {
                if (this.session.subject.endpoints?.length) {
                    groupEndpoints = this.session.subject.endpoints;
                } else {
                    // No endpoints mapped to this group, so we cannot write anything
                    logger.debug(`No endpoints mapped to group ${this.session.subject.id}, skipping wildcard invoke`);
                    return;
                }
            }

            const responses = new Array<WriteResult.AttributeStatus>();
            for (const endpoint of this.node) {
                if (groupEndpoints !== undefined && !groupEndpoints.includes(endpoint.id)) {
                    // This endpoint is not part of the group, skip it
                    continue;
                }
                const response = await this.#writeEndpointForWildcard(endpoint, path, value);
                if (response !== undefined) {
                    responses.push(response);
                }
            }
            return responses;
        }

        if (isGroupPath) {
            throw new StatusResponseError("Illegal write request with group ID and endpoint ID", Status.InvalidAction);
        }

        const endpoint = this.node[endpointId];
        if (endpoint) {
            const response = await this.#writeEndpointForWildcard(endpoint, path, value);
            if (response !== undefined) {
                return [response];
            }
        }
    }

    /**
     * Write to a concrete path and update internal state.
     */
    async #writeConcrete(path: WriteResult.ConcreteAttributePath, value: TlvStream, version?: number) {
        const { nodeId, endpointId, clusterId, attributeId } = path;

        if (nodeId !== undefined && this.nodeId !== nodeId) {
            return this.#asStatus(path, Status.UnsupportedNode);
        }

        // Resolve path elements
        const endpoint = this.node[endpointId];
        const cluster = endpoint?.[clusterId];
        const attribute = cluster?.type.attributes[attributeId];
        let limits;
        if (attribute === undefined) {
            // We still need to authorize the user for access even though this path doesn't resolve.  Spec is not
            // explicit on what privilege level we should require as normally that information comes from the resolved
            // attribute.  So attempt to resolve via the active model
            const modelAttr = this.node.matter
                .member(path.clusterId, [ElementTag.Cluster])
                ?.member(path.attributeId, [ElementTag.Attribute]);

            if (modelAttr) {
                // OK cluster doesn't exist at that location, but we do understand semantically, so use limits from the
                // model
                limits = AccessControl(modelAttr as AttributeModel).limits;
            } else {
                // We've got no idea.  This effectively falls back to "view" privilege
                limits = FallbackLimits;
            }
        } else {
            limits = attribute.limits;
        }

        // Order prescribed by core spec 8.7.3.2: a View-privilege pass gates element-existence disclosure,
        // existence checks follow, then the actual-privilege pass gates the write.
        let access: { session: AccessControl.RemoteActorSession; location: AccessControl.Location } | undefined;
        if (hasRemoteActor(this.session)) {
            // We need some fallback location if cluster is not defined
            const location: AccessControl.Location = {
                ...(cluster?.location ?? {
                    path: DataModelPath.none,
                    endpoint: endpointId,
                    cluster: clusterId,
                }),
                owningFabric: this.session.fabric,
            };
            access = { session: this.session, location };

            const denial = this.#authorize(access.session, AccessLevel.View, location);
            if (denial !== undefined) {
                return this.#asStatus(path, denial);
            }
        }

        if (endpoint === undefined) {
            return this.#asStatus(path, Status.UnsupportedEndpoint);
        }
        if (cluster === undefined) {
            return this.#asStatus(path, Status.UnsupportedCluster);
        }
        if (attribute === undefined || !cluster.type.attributes[attribute.id]) {
            return this.#asStatus(path, Status.UnsupportedAttribute);
        }

        if (!limits.writable) {
            this.#errorCount++;
            return this.#asStatus(path, Status.UnsupportedWrite);
        }

        if (access !== undefined) {
            const denial = this.#authorize(access.session, limits.writeLevel, access.location);
            if (denial !== undefined) {
                return this.#asStatus(path, denial);
            }
        }

        if (hasRemoteActor(this.session)) {
            if (limits.timed && !this.session.timed) {
                this.#errorCount++;
                return this.#asStatus(path, Status.NeedsTimedInteraction);
            }
            if (limits.fabricScoped && !this.session.fabric) {
                this.#errorCount++;
                return this.#asStatus(path, Status.UnsupportedAccess);
            }
        }

        if (version !== undefined && version !== cluster.version) {
            this.#errorCount++;
            return this.#asStatus(path, Status.DataVersionMismatch);
        }

        // Update internal state for target endpoint
        if (this.#currentEndpoint !== endpoint) {
            this.#currentEndpoint = endpoint;
            this.#currentCluster = cluster;
        } else if (this.#currentCluster !== cluster) {
            this.#currentCluster = cluster;
        }

        return await this.writeValue(attribute, path, value);
    }

    /**
     * Starts new chunk or adds to current chunk all values from {@link endpoint} selected by {@link path}.
     *
     * Emits previous chunk if it exists and was not for this endpoint.  This means that our chunk size is one endpoint
     * worth of data, except for the initial error chunk if there are path errors.
     *
     * TODO - skip endpoints for which subject is unauthorized as optimization
     */
    #writeEndpointForWildcard(endpoint: EndpointProtocol, path: AttributePath, value: TlvStream) {
        const { clusterId, attributeId } = path;
        if (clusterId === undefined || attributeId === undefined) {
            throw new StatusResponseError(
                "Wildcard path write must specify a clusterId and attributeId",
                Status.InvalidAction,
            );
        }

        if (this.#currentEndpoint !== endpoint) {
            this.#currentEndpoint = endpoint;
            this.#currentCluster = undefined;
        }

        const cluster = endpoint[clusterId];
        if (cluster !== undefined) {
            return this.#writeClusterForWildcard(cluster, path, value);
        }
    }

    /**
     * Write values for a specific {@link cluster} for a wildcard path.
     *
     * Depends on state initialized by {@link #writeEndpointForWildcard}.
     *
     * TODO - skip clusters for which subject is unauthorized
     */
    #writeClusterForWildcard(cluster: ClusterProtocol, path: AttributePath, value: TlvStream) {
        if (this.#currentCluster !== cluster) {
            this.#currentCluster = cluster;
        }
        const { attributeId } = path;

        if (attributeId === undefined) {
            throw new StatusResponseError("Wildcard path write must specify an attributeId", Status.InvalidAction);
        } else {
            const attribute = cluster.type.attributes[attributeId];
            if (attribute !== undefined) {
                return this.#writeAttributeForWildcard(attribute, path, value);
            }
        }
    }

    /**
     * Write values to a specific {@link attribute} for a wildcard path.
     *
     * Depends on state initialized by {@link #writeClusterForWildcard}.
     */
    #writeAttributeForWildcard(attribute: AttributeTypeProtocol, path: AttributePath, value: TlvStream) {
        if (!this.#guardedCurrentCluster.type.attributes[attribute.id]) {
            return;
        }

        if (!attribute.limits.writable) {
            return;
        }

        if (hasRemoteActor(this.session)) {
            if (
                this.session.authorityAt(attribute.limits.writeLevel, this.#guardedCurrentCluster.location) !==
                AccessControl.Authority.Granted
            ) {
                return;
            }

            if (attribute.limits.timed && !this.session.timed) {
                return;
            }
        }

        const concretePath = {
            ...path,
            endpointId: this.#guardedCurrentEndpoint.id,
            clusterId: this.#guardedCurrentCluster.type.id,
            attributeId: attribute.id,
        };

        if (this.#isHeldByOtherWrite?.(concretePath, this.session)) {
            logger.debug(`Write skips ${this.node.inspectPath(concretePath)}: another write is in progress`);
            return;
        }

        return this.writeValue(attribute, concretePath, value);
    }

    /**
     * Validate access at {@link level}.  Returns undefined if granted; otherwise the status to report.
     */
    #authorize(session: AccessControl.RemoteActorSession, level: AccessLevel, location: AccessControl.Location) {
        const permission = session.authorityAt(level, location);
        switch (permission) {
            case AccessControl.Authority.Granted:
                return undefined;

            case AccessControl.Authority.Unauthorized:
                return Status.UnsupportedAccess;

            case AccessControl.Authority.Restricted:
                return Status.AccessRestricted;

            default:
                throw new InternalError(`Unsupported authorization state ${permission}`);
        }
    }

    /**
     * Add a status value.
     */
    #asStatus(path: WriteResult.ConcreteAttributePath, status: Status, clusterStatus?: number) {
        // Spec 1.6 §7.10.7: when a cluster-specific status is present the outer IM status SHALL be SUCCESS or FAILURE.
        if (clusterStatus !== undefined && status !== Status.Success) {
            status = Status.Failure;
        }

        if (status !== Status.Success) {
            logger.debug(
                () =>
                    `Error writing attribute ${this.node.inspectPath(path)}: Status=${Status[status]}(${toHex(status)}), ClusterStatus=${clusterStatus !== undefined ? toHex(clusterStatus) : undefined}`,
            );
        }

        const report: WriteResult.AttributeStatus = {
            kind: "attr-status",
            path,
            status,
            clusterStatus,
        };

        if (status !== Status.Success) {
            this.#statusCount++;
        }
        return report;
    }

    protected async writeValue(
        attribute: AttributeTypeProtocol,
        path: WriteResult.ConcreteAttributePath,
        value: TlvStream,
    ) {
        const { attributeId, listIndex } = path;

        if (listIndex !== undefined && listIndex !== null) {
            throw new StatusResponseError(
                `Unsupported Write path provided: listIndex === ${listIndex}`,
                Status.InvalidAction,
            );
        }

        try {
            const { tlv } = attribute;
            if (listIndex === undefined) {
                const decoded = this.#decodeWithSchema(tlv, value);
                // REPLACE_ALL
                //await this.session.transaction?.begin();
                logger.debug(
                    () =>
                        `Writing attribute ${this.node.inspectPath(path)}=${Diagnostic.json(SecretRedaction.redact(attribute.schema, decoded))}`,
                );
                const writeState = await this.#guardedCurrentCluster.openForWrite(this.session);
                writeState[attributeId] = decoded;
                await this.session.transaction?.commit();
            } else if (listIndex === null) {
                // ADD - caller (InteractionServer) has already validated that this ADD is allowed
                if (!(tlv instanceof ArraySchema)) {
                    throw new StatusResponseError(
                        `Unsupported Write path provided: listIndex === ${listIndex} but attribute is not a list`,
                        Status.InvalidAction,
                    );
                }
                const writeState = await this.#guardedCurrentCluster.openForWrite(this.session);
                const decoded = this.#decodeWithSchema(tlv.elementSchema, value);
                logger.debug(
                    () =>
                        `Writing attribute chunk ${this.node.inspectPath(path)} adding ${serialize(SecretRedaction.redactEntry(attribute.schema, decoded))}`,
                );
                (writeState[attributeId] as any[]).push(decoded);
                await this.session.transaction?.commit();
            }
        } catch (error) {
            await this.session.transaction?.rollback();
            const sre = StatusResponseError.of(error);
            if (sre) {
                this.#errorCount++;
                return this.#asStatus(path, sre.code, sre.clusterCode);
            }
            throw error;
        }

        this.#successCount++;
        return this.#asStatus(path, Status.Success);
    }

    #decodeWithSchema(tlv: TlvSchema<any>, value: TlvStream) {
        return tlv.injectField(
            tlv.decodeTlv(value),
            <number>FabricIndexField.id,
            this.#fabricIndex,
            () => true, // We always inject the current fabricIndex for writes
        );
    }
}

export namespace AttributeWriteResponse {
    export interface Options<SessionT extends InteractionSession = InteractionSession> {
        /**
         * Tells whether a chunked write interaction other than the one of the session holds the attribute at the path.
         * A group or wildcard write skips such an attribute without a status.  Concrete paths are not checked here.
         *
         * The specification gives no such reason to discard an expanded path; this follows the CHIP SDK.
         *
         * @see {@link MatterSpecification.v161.Core} § 8.7.3.2
         */
        isHeldByOtherWrite?(path: WriteResult.ConcreteAttributePath, session: SessionT): boolean;
    }
}
