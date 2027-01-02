/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReadResult } from "#action/response/ReadResult.js";
import { decodeAttributeValueWithSchema, decodeUnknownAttributeValue } from "#interaction/AttributeDataDecoder.js";
import { decodeUnknownEventValue } from "#interaction/EventDataDecoder.js";
import { Diagnostic, Logger, UnexpectedDataError } from "@matter/general";
import {
    AcceptedCommandList,
    AttributeList,
    type ClusterModel,
    ClusterRevision,
    EventList,
    FeatureMap,
    GeneratedCommandList,
    Matter,
    type MatterModel,
} from "@matter/model";
import {
    type AttributeId,
    type ClusterId,
    type DataReport,
    type EndpointNumber,
    type NodeId,
    Status,
    TlvAny,
    type TlvAttributeData,
    type TlvAttributeReport,
    type TlvAttributeStatus,
    type TlvDecodingOptions,
    type TlvEventData,
    type TlvEventStatus,
    TlvOfModel,
    type TlvSchema,
    TlvType,
    type TypeFromSchema,
} from "@matter/types";

const logger = Logger.get("InputChunk");

/**
 * Decode options for incoming data reports. Integer signed/unsigned mismatches from non-compliant devices are tolerated
 * here (and only here) so a single malformed value does not cause the affected attribute/event entry to be dropped; the
 * value is still range-validated.
 */
const DATA_REPORT_DECODE_OPTIONS: TlvDecodingOptions = { relaxNumberTypeChecks: true };

function schemaOfModel(model: Parameters<typeof TlvOfModel>[0]): TlvSchema<unknown> | undefined {
    try {
        return TlvOfModel(model);
    } catch {
        return undefined; // modeled but has no schema (e.g. deprecated global) — decode as unknown
    }
}

// Global attributes resolved generically (cluster-independent). Used to decode globals on an unknown cluster — including
// FeatureMap, which decodes to a bitmap object via its generic schema there (no cluster to name its bits).
const globalAttributeSchemas = new Map<number, TlvSchema<unknown>>();
for (const id of [
    ClusterRevision.id,
    FeatureMap.id,
    AttributeList.id,
    EventList.id,
    AcceptedCommandList.id,
    GeneratedCommandList.id,
]) {
    const model = Matter.attributes(id);
    const schema = model === undefined ? undefined : schemaOfModel(model);
    if (schema !== undefined) {
        globalAttributeSchemas.set(id, schema);
    }
}

// Seeded into each known cluster's attribute cache. FeatureMap is excluded — its schema is cluster-specialized (bits
// named per cluster), so a known cluster resolves it per-cluster on demand rather than from the generic schema.
const seededGlobalAttributeSchemas = new Map(globalAttributeSchemas);
seededGlobalAttributeSchemas.delete(FeatureMap.id);

interface ClusterSchemaCache {
    model: ClusterModel;
    attributes: Map<number, TlvSchema<unknown>>;
    events: Map<number, TlvSchema<unknown>>;
}

// Resolved schemas cached across reports, per model and known cluster. Report paths come from untrusted peers, so
// unknown clusters and unresolved elements are never cached — keeping these maps bounded by the model.
const clusterCaches = new WeakMap<MatterModel, Map<number, ClusterSchemaCache>>();

function clusterCacheOf(matter: MatterModel, clusterId: number): ClusterSchemaCache | undefined {
    let clusterCache = clusterCaches.get(matter);
    if (clusterCache === undefined) {
        clusterCaches.set(matter, (clusterCache = new Map()));
    }
    let cache = clusterCache.get(clusterId);
    if (cache === undefined) {
        const model = matter.clusters(clusterId);
        if (model === undefined) {
            return undefined;
        }
        // New cluster: pre-fill its attributes with the shared global schemas, then resolve the rest on demand.
        cache = { model, attributes: new Map(seededGlobalAttributeSchemas), events: new Map() };
        clusterCache.set(clusterId, cache);
    }
    return cache;
}

function attributeSchemaOf(
    matter: MatterModel,
    clusterId: number,
    attributeId: number,
): TlvSchema<unknown> | undefined {
    const cache = clusterCacheOf(matter, clusterId);
    if (cache === undefined) {
        // Unknown cluster (e.g. vendor): still decode standard global attributes with their cluster-independent schema.
        return globalAttributeSchemas.get(attributeId);
    }
    const cached = cache.attributes.get(attributeId);
    if (cached !== undefined) {
        return cached;
    }
    const attributeModel = cache.model.attributes(attributeId);
    if (attributeModel === undefined) {
        return undefined;
    }
    const schema = schemaOfModel(attributeModel);
    if (schema !== undefined) {
        cache.attributes.set(attributeId, schema);
    }
    return schema;
}

function eventSchemaOf(matter: MatterModel, clusterId: number, eventId: number): TlvSchema<unknown> | undefined {
    const cache = clusterCacheOf(matter, clusterId);
    if (cache === undefined) {
        return undefined;
    }
    const cached = cache.events.get(eventId);
    if (cached !== undefined) {
        return cached;
    }
    const eventModel = cache.model.events(eventId);
    if (eventModel === undefined) {
        return undefined;
    }
    const schema = schemaOfModel(eventModel);
    if (schema !== undefined) {
        cache.events.set(eventId, schema);
    }
    return schema;
}

interface ResolvedAttributePath {
    nodeId?: NodeId;
    endpointId: EndpointNumber;
    clusterId: ClusterId;
    attributeId: AttributeId;
    dataVersion?: number;
}

interface AttributeDataGroup {
    path: ResolvedAttributePath;
    dataVersion?: number;
    entries: TypeFromSchema<typeof TlvAttributeData>[];
}

/**
 * Streaming decode of a {@link DataReport} into a {@link ReadResult.Chunk}.
 *
 * Adjacent same-path `attributeData` entries accumulate for chunked-array reassembly per Matter Core §10.6.4.3.1.
 * Tag compression resolves against the last fully-qualified path per §10.6.2.1. When the report ends mid-chunked-array
 * and `moreChunkedMessages` is set, the trailing entries are stashed in `leftoverAttributeReports` for the next
 * report. See #3785 for event-order semantics.
 *
 * An AttributeStatusIB with status SUCCESS carries neither data nor an error, so it is dropped. Matter uses SUCCESS
 * there only for write results, which do not pass through here.
 *
 * Attribute and event values decode with the clusters {@link matter} defines.  Resolved schemas are cached per model, so
 * the model must not change after its first use here.
 */
export async function* InputChunk(
    input: DataReport,
    leftoverAttributeReports?: TypeFromSchema<typeof TlvAttributeReport>[],
    matter: MatterModel = Matter,
): AsyncGenerator<ReadResult.Report> {
    yield* emitAttributes(matter, input, leftoverAttributeReports);
    yield* emitEvents(matter, input);
}

function* emitAttributes(
    matter: MatterModel,
    input: DataReport,
    leftover: TypeFromSchema<typeof TlvAttributeReport>[] | undefined,
): Generator<ReadResult.AttributeValue | ReadResult.AttributeStatus> {
    let attrs = input.attributeReports;
    if (leftover?.length) {
        attrs = attrs === undefined ? [...leftover] : [...leftover, ...attrs];
        leftover.length = 0;
    }
    if (attrs === undefined || attrs.length === 0) {
        return;
    }

    let lastPath: ResolvedAttributePath | undefined;
    let group: AttributeDataGroup | undefined;

    for (const entry of attrs) {
        try {
            if (entry.attributeData !== undefined) {
                const data = entry.attributeData;
                const resolved = resolvePath(data.path, lastPath);
                if (
                    data.path.enableTagCompression &&
                    data.dataVersion === undefined &&
                    lastPath?.dataVersion !== undefined
                ) {
                    data.dataVersion = lastPath.dataVersion;
                }
                if (!data.path.enableTagCompression) {
                    lastPath = { ...resolved, dataVersion: data.dataVersion };
                }
                if (group !== undefined && !samePath(group.path, resolved)) {
                    yield* flushDataGroup(matter, group);
                    group = undefined;
                }
                if (group === undefined) {
                    group = { path: resolved, dataVersion: data.dataVersion, entries: [data] };
                } else {
                    group.entries.push(data);
                    if (group.dataVersion === undefined) group.dataVersion = data.dataVersion;
                }
            } else if (entry.attributeStatus !== undefined) {
                const statusSrc = entry.attributeStatus;
                const resolved = resolvePath(statusSrc.path, lastPath);
                if (!statusSrc.path.enableTagCompression) {
                    lastPath = { ...resolved, dataVersion: lastPath?.dataVersion };
                }
                if (statusSrc.status.status === Status.Success) {
                    logger.debug(
                        `Ignoring SUCCESS status in report for ${resolved.endpointId}/${Diagnostic.hex(resolved.clusterId)}/${Diagnostic.hex(resolved.attributeId)}`,
                    );
                    continue;
                }
                if (group !== undefined) {
                    yield* flushDataGroup(matter, group);
                    group = undefined;
                }
                yield buildAttrStatus(resolved, statusSrc);
            }
        } catch (error) {
            UnexpectedDataError.accept(error);
            logger.warn("Skipping malformed attribute report entry:", Diagnostic.errorMessage(error));
        }
    }

    if (
        group !== undefined &&
        input.moreChunkedMessages &&
        leftover !== undefined &&
        mayContinueInNextReport(group.entries[group.entries.length - 1])
    ) {
        for (const d of group.entries) leftover.push({ attributeData: d });
        return;
    }
    if (group !== undefined) {
        yield* flushDataGroup(matter, group);
    }
}

function* flushDataGroup(matter: MatterModel, group: AttributeDataGroup): Generator<ReadResult.AttributeValue> {
    const value = decodeAttributeGroup(matter, group.path, group.dataVersion, group.entries);
    if (value !== undefined) yield value;
}

function resolvePath(
    path: TypeFromSchema<typeof TlvAttributeData>["path"],
    lastPath: ResolvedAttributePath | undefined,
): ResolvedAttributePath {
    if (path.enableTagCompression) {
        if (lastPath === undefined) {
            throw new UnexpectedDataError("Tag compression enabled, but no previous path");
        }
        if (path.nodeId === undefined && lastPath.nodeId !== undefined) path.nodeId = lastPath.nodeId;
        if (path.endpointId === undefined) path.endpointId = lastPath.endpointId;
        if (path.clusterId === undefined) path.clusterId = lastPath.clusterId;
        if (path.attributeId === undefined) path.attributeId = lastPath.attributeId;
    } else if (path.endpointId === undefined || path.clusterId === undefined || path.attributeId === undefined) {
        throw new UnexpectedDataError("Tag compression disabled, but path is incomplete: " + Diagnostic.json(path));
    }
    return {
        nodeId: path.nodeId,
        endpointId: path.endpointId!,
        clusterId: path.clusterId!,
        attributeId: path.attributeId!,
    };
}

function samePath(a: ResolvedAttributePath, b: ResolvedAttributePath): boolean {
    return (
        a.nodeId === b.nodeId &&
        a.endpointId === b.endpointId &&
        a.clusterId === b.clusterId &&
        a.attributeId === b.attributeId
    );
}

function mayContinueInNextReport(data: TypeFromSchema<typeof TlvAttributeData>): boolean {
    // Two signals: a list-action `listIndex` (definitely chunked) or a bare array-typed value (could still grow).
    if (data.path.listIndex !== undefined) return true;
    const tlvData = data.data;
    return Array.isArray(tlvData) && tlvData.length > 1 && tlvData[0].typeLength.type === TlvType.Array;
}

function decodeAttributeGroup(
    matter: MatterModel,
    path: ResolvedAttributePath,
    dataVersion: number | undefined,
    entries: TypeFromSchema<typeof TlvAttributeData>[],
): ReadResult.AttributeValue | undefined {
    const { nodeId, endpointId, clusterId, attributeId } = path;

    try {
        const schema = attributeSchemaOf(matter, clusterId, attributeId);
        const value =
            schema === undefined
                ? decodeUnknownAttributeValue(entries)
                : decodeAttributeValueWithSchema(schema, entries, undefined, DATA_REPORT_DECODE_OPTIONS);
        return {
            kind: "attr-value",
            path: { nodeId, endpointId, clusterId, attributeId },
            tlv: TlvAny,
            value,
            // dataVersion is optional on the wire; default to 0 to satisfy the version: number contract
            version: dataVersion ?? 0,
        };
    } catch (error) {
        // Skip a malformed entry; unrelated errors re-throw.
        UnexpectedDataError.accept(error);
        logger.warn(
            `Error decoding attribute ${endpointId}/${Diagnostic.hex(clusterId)}/${Diagnostic.hex(attributeId)}:`,
            Diagnostic.errorMessage(error),
        );
        return undefined;
    }
}

function buildAttrStatus(
    path: ResolvedAttributePath,
    src: TypeFromSchema<typeof TlvAttributeStatus>,
): ReadResult.AttributeStatus {
    const { nodeId, endpointId, clusterId, attributeId } = path;
    return {
        kind: "attr-status",
        path: { nodeId, endpointId, clusterId, attributeId },
        status: src.status.status ?? Status.Failure,
        clusterStatus: src.status.clusterStatus,
        received: true,
    };
}

function* emitEvents(
    matter: MatterModel,
    input: DataReport,
): Generator<ReadResult.EventValue | ReadResult.EventStatus> {
    const events = input.eventReports;
    if (events === undefined || events.length === 0) return;

    const timestamps = new EventTimestampChain();
    for (const entry of events) {
        try {
            if (entry.eventData !== undefined) {
                const resolvedTimestamp = timestamps.resolve(entry.eventData);
                const value = decodeEventValue(matter, entry.eventData, resolvedTimestamp);
                if (value !== undefined) yield value;
            } else if (entry.eventStatus !== undefined) {
                const status = buildEventStatus(entry.eventStatus);
                if (status !== undefined) yield status;
            }
        } catch (error) {
            UnexpectedDataError.accept(error);
            logger.warn("Skipping malformed event report entry:", Diagnostic.errorMessage(error));
        }
    }
}

/**
 * Reconstructs absolute event timestamps within one ReportData message.
 *
 * Per Matter Core §10.7.3.1 a delta timestamp is relative to the prior event. The CHIP SDK encodes each delta against
 * the event directly before it in the same message and starts each message with an absolute timestamp, so a chain
 * never spans messages. It sends deltas only on the system clock, and a system event after an epoch event gets a
 * meaningless delta, so a delta resolves only when the event before it used the same clock. See
 * {@link ReadResult.EventValue.resolvedTimestamp} for the result.
 *
 * @see {@link MatterSpecification.v161.Core} § 10.7.3.1
 */
class EventTimestampChain {
    #prior?: { clock: "epoch" | "system"; value: number };

    resolve({
        epochTimestamp,
        systemTimestamp,
        deltaEpochTimestamp,
        deltaSystemTimestamp,
    }: TypeFromSchema<typeof TlvEventData>): number | undefined {
        if (epochTimestamp !== undefined) {
            return this.#advance("epoch", Number(epochTimestamp));
        }
        if (systemTimestamp !== undefined) {
            return this.#advance("system", Number(systemTimestamp));
        }
        if (deltaEpochTimestamp !== undefined) {
            return this.#advanceBy("epoch", Number(deltaEpochTimestamp));
        }
        if (deltaSystemTimestamp !== undefined) {
            return this.#advanceBy("system", Number(deltaSystemTimestamp));
        }
        this.#prior = undefined;
    }

    #advance(clock: "epoch" | "system", value: number) {
        this.#prior = { clock, value };
        return value;
    }

    #advanceBy(clock: "epoch" | "system", delta: number) {
        if (this.#prior?.clock !== clock) {
            this.#prior = undefined;
            return;
        }
        return this.#advance(clock, this.#prior.value + delta);
    }
}

function decodeEventValue(
    matter: MatterModel,
    eventData: TypeFromSchema<typeof TlvEventData>,
    resolvedTimestamp: number | undefined,
): ReadResult.EventValue | undefined {
    const {
        path: { nodeId, endpointId, clusterId, eventId },
        eventNumber,
        priority,
        epochTimestamp,
        systemTimestamp,
        deltaEpochTimestamp,
        deltaSystemTimestamp,
        data,
    } = eventData;

    if (endpointId === undefined || clusterId === undefined || eventId === undefined) {
        throw new UnexpectedDataError(`Invalid event path ${endpointId}/${clusterId}/${eventId}`);
    }

    try {
        const schema = eventSchemaOf(matter, clusterId, eventId);
        if (schema === undefined) {
            logger.debug(
                `Decode unknown event ${Diagnostic.hex(clusterId)}/${Diagnostic.hex(eventId)} via the AnySchema.`,
            );
        }
        let value: unknown;
        if (data === undefined) {
            value = undefined;
        } else if (schema === undefined) {
            value = decodeUnknownEventValue(data);
        } else {
            value = schema.decodeTlv(data, DATA_REPORT_DECODE_OPTIONS);
        }

        // `timestamp` is a lossy convenience: callers needing the specific wire variant read the explicit field below.
        const timestamp = Number(epochTimestamp ?? systemTimestamp ?? deltaEpochTimestamp ?? deltaSystemTimestamp ?? 0);

        return {
            kind: "event-value",
            path: { nodeId, endpointId, clusterId, eventId },
            value,
            number: eventNumber,
            priority,
            timestamp,
            resolvedTimestamp,
            epochTimestamp,
            systemTimestamp,
            deltaEpochTimestamp,
            deltaSystemTimestamp,
            tlv: TlvAny,
        };
    } catch (error) {
        // Skip a malformed entry; unrelated errors re-throw.
        UnexpectedDataError.accept(error);
        logger.warn(
            `Error decoding event ${endpointId}/${Diagnostic.hex(clusterId)}/${Diagnostic.hex(eventId)}:`,
            Diagnostic.errorMessage(error),
        );
        return undefined;
    }
}

function buildEventStatus(src: TypeFromSchema<typeof TlvEventStatus>): ReadResult.EventStatus | undefined {
    const {
        path: { nodeId, endpointId, clusterId, eventId },
        status,
    } = src;
    if (endpointId === undefined || clusterId === undefined || eventId === undefined) {
        throw new UnexpectedDataError(`Invalid event path ${endpointId}/${clusterId}/${eventId}`);
    }
    if (status.status === undefined && status.clusterStatus === undefined) {
        return undefined;
    }
    return {
        kind: "event-status",
        path: { nodeId, endpointId, clusterId, eventId },
        status: status.status ?? Status.Failure,
        clusterStatus: status.clusterStatus,
        received: true,
    };
}
