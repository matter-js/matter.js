/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { InputChunk } from "#action/client/InputChunk.js";
import type { ReadResult } from "#action/response/ReadResult.js";
import {
    AttributeElement,
    ClusterElement,
    ClusterModel,
    EventElement,
    FieldElement,
    FieldModel,
    Matter,
    type MatterModel,
} from "@matter/model";
import {
    AttributeId,
    ClusterId,
    type DataReport,
    encodedBitmapValue,
    EndpointNumber,
    EventId,
    EventNumber,
    Status,
    TlvArray,
    type TlvAttributeReport,
    TlvBoolean,
    type TlvEventData,
    TlvField,
    TlvInt32,
    TlvObject,
    TlvOfModel,
    type TlvStream,
    TlvUInt32,
    TlvUInt8,
    TlvVoid,
    type TypeFromSchema,
} from "@matter/types";
import { BasicInformation } from "@matter/types/clusters/basic-information";
import { OnOff } from "@matter/types/clusters/on-off";

const TlvStartUpEvent = TlvOfModel(BasicInformation.events.startUp);

function buildReport(input: Partial<DataReport>): DataReport {
    return {
        ...input,
    };
}

async function collect(
    report: DataReport,
    leftover?: TypeFromSchema<typeof TlvAttributeReport>[],
    matter?: MatterModel,
) {
    const out = new Array<ReadResult.Report>();
    for await (const chunk of InputChunk(report, leftover, matter)) out.push(chunk);
    return out;
}

describe("InputChunk", () => {
    describe("attributes", () => {
        it("yields one attr-value per fully-qualified path entry", async () => {
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: ClusterId(BasicInformation.id),
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 100,
                            data: TlvUInt32.encodeTlv(17),
                        },
                    },
                ],
            });

            const chunks = await collect(report);

            expect(chunks).deep.equal([
                {
                    kind: "attr-value",
                    path: {
                        nodeId: undefined,
                        endpointId: EndpointNumber(0),
                        clusterId: ClusterId(BasicInformation.id),
                        attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                    },
                    tlv: chunks[0].kind === "attr-value" ? chunks[0].tlv : undefined,
                    value: 17,
                    version: 100,
                },
            ]);
        });

        it("preserves cross-path order (A.1, B.1, A.2, B.2 → same order out)", async () => {
            const vendorId = ClusterId(BasicInformation.id);
            const otherId = ClusterId(OnOff.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: vendorId,
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(11),
                        },
                    },
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(1),
                                clusterId: otherId,
                                attributeId: AttributeId(OnOff.attributes.onOff.id),
                            },
                            dataVersion: 2,
                            data: TlvBoolean.encodeTlv(true),
                        },
                    },
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: vendorId,
                                attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(0xfff1),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            const summary = chunks.map(c =>
                c.kind === "attr-value"
                    ? {
                          endpointId: c.path.endpointId,
                          clusterId: c.path.clusterId,
                          attributeId: c.path.attributeId,
                          value: c.value,
                      }
                    : null,
            );

            expect(summary).deep.equal([
                {
                    endpointId: EndpointNumber(0),
                    clusterId: vendorId,
                    attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                    value: 11,
                },
                {
                    endpointId: EndpointNumber(1),
                    clusterId: otherId,
                    attributeId: AttributeId(OnOff.attributes.onOff.id),
                    value: true,
                },
                {
                    endpointId: EndpointNumber(0),
                    clusterId: vendorId,
                    attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                    value: 0xfff1,
                },
            ]);
        });

        it("restores tag-compressed paths from the previous fully-qualified entry", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId,
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 200,
                            data: TlvUInt32.encodeTlv(1),
                        },
                    },
                    {
                        attributeData: {
                            // Only attributeId given; endpoint/cluster/dataVersion inherit
                            path: {
                                enableTagCompression: true,
                                attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                            },
                            data: TlvUInt32.encodeTlv(0xfff1),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks).has.length(2);
            const second = chunks[1];
            expect(second.kind).equal("attr-value");
            if (second.kind !== "attr-value") return;
            expect(second.path.endpointId).equal(EndpointNumber(0));
            expect(second.path.clusterId).equal(clusterId);
            expect(second.path.attributeId).equal(AttributeId(BasicInformation.attributes.vendorId.id));
            expect(second.value).equal(0xfff1);
            expect(second.version).equal(200);
        });

        it("emits attr-value then attr-status when a different-path status follows data", async () => {
            // Different paths → path change → flush data group, then status emits as its own chunk.
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.dataModelRevision.id);
            const statusAttrId = AttributeId(BasicInformation.attributes.vendorId.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: attrId },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(7),
                        },
                    },
                    {
                        attributeStatus: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: statusAttrId },
                            status: { status: Status.UnsupportedAttribute },
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks.map(c => c.kind)).deep.equal(["attr-value", "attr-status"]);
            expect(chunks[1].kind === "attr-status" && chunks[1].status).equal(Status.UnsupportedAttribute);
            expect(chunks[1].kind === "attr-status" && chunks[1].received).equal(true);
        });

        it("drops a SUCCESS status and keeps data and error statuses", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeStatus: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId,
                                attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                            },
                            status: { status: Status.Success },
                        },
                    },
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId,
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(7),
                        },
                    },
                    {
                        attributeStatus: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId,
                                attributeId: AttributeId(BasicInformation.attributes.productId.id),
                            },
                            status: { status: Status.UnsupportedAttribute },
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks.map(c => c.kind)).deep.equal(["attr-value", "attr-status"]);
            expect(chunks[1].kind === "attr-status" && chunks[1].status).equal(Status.UnsupportedAttribute);
        });

        it("resolves a tag-compressed entry against the path of a dropped SUCCESS status", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeStatus: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId,
                                attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                            },
                            status: { status: Status.Success },
                        },
                    },
                    {
                        attributeData: {
                            path: {
                                enableTagCompression: true,
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 5,
                            data: TlvUInt32.encodeTlv(9),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks).has.length(1);
            const [chunk] = chunks;
            expect(chunk.kind).equal("attr-value");
            if (chunk.kind !== "attr-value") return;
            expect(chunk.path.endpointId).equal(EndpointNumber(0));
            expect(chunk.path.clusterId).equal(clusterId);
            expect(chunk.value).equal(9);
        });

        it("does not split a chunked list at a dropped SUCCESS status", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const basePath = {
                endpointId: EndpointNumber(0),
                clusterId,
                attributeId: AttributeId(BasicInformation.attributes.capabilityMinima.id),
            };
            const report = buildReport({
                moreChunkedMessages: true,
                attributeReports: [
                    { attributeData: { path: { ...basePath }, dataVersion: 5, data: TlvUInt32.encodeTlv(1) } },
                    {
                        attributeStatus: {
                            path: { ...basePath, attributeId: AttributeId(BasicInformation.attributes.vendorId.id) },
                            status: { status: Status.Success },
                        },
                    },
                    { attributeData: { path: { ...basePath, listIndex: null }, data: TlvUInt32.encodeTlv(2) } },
                ],
            });

            const leftover = new Array<TypeFromSchema<typeof TlvAttributeReport>>();
            const chunks = await collect(report, leftover);

            expect(chunks).has.length(0);
            expect(leftover).has.length(2);
        });

        it("keeps adjacent same-cluster different-attribute entries from being lumped", async () => {
            // Three attrs of the same cluster, interleaved data and status. Each entry has its own attribute path
            // → each flushes on path change, emitted in wire order. A status entry must not cause the next-path
            // data entry to be skipped or reordered.
            const clusterId = ClusterId(BasicInformation.id);
            const a1 = AttributeId(BasicInformation.attributes.dataModelRevision.id);
            const a2 = AttributeId(BasicInformation.attributes.vendorId.id);
            const a3 = AttributeId(BasicInformation.attributes.productId.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: a1 },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(11),
                        },
                    },
                    {
                        attributeStatus: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: a2 },
                            status: { status: Status.UnsupportedAttribute },
                        },
                    },
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: a3 },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(33),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks.map(c => c.kind)).deep.equal(["attr-value", "attr-status", "attr-value"]);
            const ids = chunks.map(c =>
                c.kind === "attr-value" || c.kind === "attr-status" ? c.path.attributeId : undefined,
            );
            expect(ids).deep.equal([a1, a2, a3]);
        });

        it("emits data and status for the same path in wire order", async () => {
            // Spec-pathological (data + status for the same attribute), but the streamer flushes on kind change
            // within a path so the output preserves wire order: value first, status second.
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.dataModelRevision.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: attrId },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(5),
                        },
                    },
                    {
                        attributeStatus: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: attrId },
                            status: { status: Status.Failure },
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks.map(c => c.kind)).deep.equal(["attr-value", "attr-status"]);
        });

        it("stashes a chunked-array tail (listIndex entries) when moreChunkedMessages is set", async () => {
            // Initial value entry + listIndex=null append entry, same path. The append-action listIndex marks the
            // tail as chunked, so the whole group is stashed for the next report.
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.capabilityMinima.id);
            const basePath = { endpointId: EndpointNumber(0), clusterId, attributeId: attrId };

            const reportN = buildReport({
                moreChunkedMessages: true,
                attributeReports: [
                    {
                        attributeData: {
                            path: { ...basePath },
                            dataVersion: 5,
                            data: TlvUInt32.encodeTlv(1),
                        },
                    },
                    {
                        attributeData: {
                            path: { ...basePath, listIndex: null },
                            data: TlvUInt32.encodeTlv(2),
                        },
                    },
                ],
            });

            const leftover = new Array<TypeFromSchema<typeof TlvAttributeReport>>();
            const chunksN = await collect(reportN, leftover);

            expect(chunksN).has.length(0);
            expect(leftover).has.length(2);
        });

        it("stashes a chunked-array tail (single array-typed initial value) when moreChunkedMessages is set", async () => {
            // Exercises the second branch of isChunkedArrayTail: single entry, no listIndex, but the TLV stream
            // starts with an Array container and carries >1 inner element. Matches the publisher pattern where the
            // first chunk of a multi-report list comes as the bare array.
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.capabilityMinima.id);
            const TlvU32Array = TlvArray(TlvUInt32);

            const reportN = buildReport({
                moreChunkedMessages: true,
                attributeReports: [
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: attrId },
                            dataVersion: 11,
                            data: TlvU32Array.encodeTlv([1, 2, 3]),
                        },
                    },
                ],
            });

            const leftover = new Array<TypeFromSchema<typeof TlvAttributeReport>>();
            const chunksN = await collect(reportN, leftover);

            expect(chunksN).has.length(0);
            expect(leftover).has.length(1);
        });

        it("prepends leftover into the next call and clears the leftover buffer", async () => {
            // The leftover-merge step does not decode by itself, but we can verify the buffer flow: the next call
            // sees the prepended entries and drains the buffer regardless of what it then chooses to do with them.
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.capabilityMinima.id);
            const basePath = { endpointId: EndpointNumber(0), clusterId, attributeId: attrId };

            const leftover: TypeFromSchema<typeof TlvAttributeReport>[] = [
                { attributeData: { path: { ...basePath }, dataVersion: 5, data: TlvUInt32.encodeTlv(1) } },
                { attributeData: { path: { ...basePath, listIndex: null }, data: TlvUInt32.encodeTlv(2) } },
            ];

            // Final report — moreChunkedMessages false, leftover gets consumed.
            const reportFinal = buildReport({
                moreChunkedMessages: false,
                attributeReports: [],
            });
            await collect(reportFinal, leftover);

            expect(leftover).has.length(0);
        });

        it("flushes (not stashes) when moreChunkedMessages is false", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.dataModelRevision.id);
            const report = buildReport({
                moreChunkedMessages: false,
                attributeReports: [
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: attrId },
                            dataVersion: 9,
                            data: TlvUInt32.encodeTlv(3),
                        },
                    },
                ],
            });

            const leftover = new Array<TypeFromSchema<typeof TlvAttributeReport>>();
            const chunks = await collect(report, leftover);
            expect(chunks).has.length(1);
            expect(leftover).has.length(0);
        });

        it("skips a tag-compressed leading entry with no prior path and still yields the next", async () => {
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: {
                                enableTagCompression: true,
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(7),
                        },
                    },
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: ClusterId(BasicInformation.id),
                                attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(0xfff1),
                        },
                    },
                ],
            });

            const chunks = await collect(report);

            expect(chunks).has.length(1);
            expect(chunks[0].kind).equal("attr-value");
            if (chunks[0].kind !== "attr-value") return;
            expect(chunks[0].path.attributeId).equal(AttributeId(BasicInformation.attributes.vendorId.id));
            expect(chunks[0].value).equal(0xfff1);
        });

        it("skips an entry with an incomplete uncompressed path and still yields the next", async () => {
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(7),
                        },
                    },
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: ClusterId(BasicInformation.id),
                                attributeId: AttributeId(BasicInformation.attributes.vendorId.id),
                            },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(0xfff1),
                        },
                    },
                ],
            });

            const chunks = await collect(report);

            expect(chunks).has.length(1);
            expect(chunks[0].kind).equal("attr-value");
            if (chunks[0].kind !== "attr-value") return;
            expect(chunks[0].path.attributeId).equal(AttributeId(BasicInformation.attributes.vendorId.id));
        });
    });

    describe("events", () => {
        it("preserves wire (EventNumber) order across interleaved event types (#3785)", async () => {
            // Mimic Generic-Switch-style alternating sequence on a single path:
            //   startUp(en=1), shutDown(en=2), startUp(en=3) → must come out in that exact order.
            const startUp = EventId(BasicInformation.events.startUp.id);
            const shutDown = EventId(BasicInformation.events.shutDown.id);
            const clusterId = ClusterId(BasicInformation.id);
            const data: TypeFromSchema<typeof TlvEventData>[] = [
                {
                    path: { endpointId: EndpointNumber(0), clusterId, eventId: startUp },
                    eventNumber: EventNumber(1),
                    priority: 1,
                    epochTimestamp: 0,
                    data: TlvStartUpEvent.encodeTlv({ softwareVersion: 1 }),
                },
                {
                    path: { endpointId: EndpointNumber(0), clusterId, eventId: shutDown },
                    eventNumber: EventNumber(2),
                    priority: 1,
                    epochTimestamp: 0,
                    data: TlvVoid.encodeTlv(),
                },
                {
                    path: { endpointId: EndpointNumber(0), clusterId, eventId: startUp },
                    eventNumber: EventNumber(3),
                    priority: 1,
                    epochTimestamp: 0,
                    data: TlvStartUpEvent.encodeTlv({ softwareVersion: 3 }),
                },
            ];

            const report = buildReport({
                eventReports: data.map(eventData => ({ eventData })),
            });

            const chunks = await collect(report);
            expect(chunks).has.length(3);
            expect(chunks.map(c => (c.kind === "event-value" ? c.number : undefined))).deep.equal([
                EventNumber(1),
                EventNumber(2),
                EventNumber(3),
            ]);
            expect(chunks.map(c => (c.kind === "event-value" ? c.path.eventId : undefined))).deep.equal([
                startUp,
                shutDown,
                startUp,
            ]);
        });

        it("propagates the wire timestamp variant fields onto the chunk", async () => {
            // Publisher chose the systemTimestamp variant; only that field carries the value, the others stay
            // undefined. `timestamp` reflects the collapsed convenience.
            const eventId = EventId(BasicInformation.events.startUp.id);
            const clusterId = ClusterId(BasicInformation.id);
            const report = buildReport({
                eventReports: [
                    {
                        eventData: {
                            path: { endpointId: EndpointNumber(0), clusterId, eventId },
                            eventNumber: EventNumber(1),
                            priority: 1,
                            systemTimestamp: 1234,
                            data: TlvStartUpEvent.encodeTlv({ softwareVersion: 1 }),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks).has.length(1);
            const ev = chunks[0];
            expect(ev.kind).equal("event-value");
            if (ev.kind !== "event-value") return;
            expect(ev.systemTimestamp).equal(1234);
            expect(ev.epochTimestamp).equal(undefined);
            expect(ev.deltaEpochTimestamp).equal(undefined);
            expect(ev.deltaSystemTimestamp).equal(undefined);
            expect(ev.timestamp).equal(1234);
        });

        it("emits a single event-status chunk when both status and clusterStatus are set (B2 regression)", async () => {
            // clusterStatus is wire-typed as uint8 but the TLV schema uses the Status enum; cluster-specific codes
            // are not Status enum members, so cast to satisfy the (overly narrow) type.
            const clusterStatus = 42 as Status;
            const report = buildReport({
                eventReports: [
                    {
                        eventStatus: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: ClusterId(BasicInformation.id),
                                eventId: EventId(BasicInformation.events.startUp.id),
                            },
                            status: { status: Status.Failure, clusterStatus },
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks).has.length(1);
            const only = chunks[0];
            expect(only.kind).equal("event-status");
            if (only.kind !== "event-status") return;
            expect(only.status).equal(Status.Failure);
            expect(only.received).equal(true);
            expect(only.clusterStatus).equal(clusterStatus);
        });

        it("skips an event entry with an invalid path and still yields the next", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const startUp = EventId(BasicInformation.events.startUp.id);
            const report = buildReport({
                eventReports: [
                    {
                        eventData: {
                            path: { endpointId: EndpointNumber(0), eventId: startUp },
                            eventNumber: EventNumber(1),
                            priority: 1,
                            epochTimestamp: 0,
                            data: TlvStartUpEvent.encodeTlv({ softwareVersion: 1 }),
                        },
                    },
                    {
                        eventData: {
                            path: { endpointId: EndpointNumber(0), clusterId, eventId: startUp },
                            eventNumber: EventNumber(2),
                            priority: 1,
                            epochTimestamp: 0,
                            data: TlvStartUpEvent.encodeTlv({ softwareVersion: 2 }),
                        },
                    },
                ],
            });

            const chunks = await collect(report);

            expect(chunks).has.length(1);
            expect(chunks[0].kind).equal("event-value");
            if (chunks[0].kind !== "event-value") return;
            expect(chunks[0].number).equal(EventNumber(2));
        });

        describe("resolved timestamps", () => {
            const clusterId = ClusterId(BasicInformation.id);
            const eventId = EventId(BasicInformation.events.startUp.id);

            type TimestampVariant = Pick<
                TypeFromSchema<typeof TlvEventData>,
                "epochTimestamp" | "systemTimestamp" | "deltaEpochTimestamp" | "deltaSystemTimestamp"
            >;

            function event(number: number, timestamp: TimestampVariant, path: { clusterId?: ClusterId } = {}) {
                return {
                    eventData: {
                        path: { endpointId: EndpointNumber(0), clusterId, eventId, ...path },
                        eventNumber: EventNumber(number),
                        priority: 1,
                        ...timestamp,
                        data: TlvStartUpEvent.encodeTlv({ softwareVersion: 1 }),
                    },
                };
            }

            async function resolvedOf(eventReports: DataReport["eventReports"]) {
                const resolved = new Array<number | undefined>();
                for (const chunk of await collect(buildReport({ eventReports }))) {
                    if (chunk.kind === "event-value") {
                        resolved.push(chunk.resolvedTimestamp);
                    }
                }
                return resolved;
            }

            it("adds each system delta to the event before it, as the CHIP SDK encodes a report", async () => {
                const base = 0x4364c617;
                const deltas = [1, 4, 1, 3, 1, 4, 1];
                const report = await collect(
                    buildReport({
                        eventReports: [
                            event(1, { systemTimestamp: base }),
                            ...deltas.map((delta, i) => event(i + 2, { deltaSystemTimestamp: delta })),
                        ],
                    }),
                );

                const expected = [base];
                for (const delta of deltas) expected.push(expected[expected.length - 1] + delta);
                expect(report.map(chunk => chunk.kind === "event-value" && chunk.resolvedTimestamp)).deep.equal(
                    expected,
                );
                const last = report[report.length - 1];
                expect(last.kind).equal("event-value");
                if (last.kind !== "event-value") return;
                expect(last.deltaSystemTimestamp).equal(1);
                expect(last.timestamp).equal(1);
            });

            it("resolves epoch deltas against the prior epoch timestamp", async () => {
                expect(
                    await resolvedOf([
                        event(1, { epochTimestamp: 1_700_000_000_000 }),
                        event(2, { deltaEpochTimestamp: 250 }),
                    ]),
                ).deep.equal([1_700_000_000_000, 1_700_000_000_250]);
            });

            it("leaves a delta unresolved when no absolute timestamp precedes it in the message", async () => {
                expect(
                    await resolvedOf([event(1, { deltaSystemTimestamp: 5 }), event(2, { deltaSystemTimestamp: 7 })]),
                ).deep.equal([undefined, undefined]);
            });

            it("leaves a delta unresolved when the prior event used the other clock", async () => {
                expect(
                    await resolvedOf([
                        event(1, { systemTimestamp: 1000 }),
                        event(2, { epochTimestamp: 1_700_000_000_000 }),
                        event(3, { deltaSystemTimestamp: 5 }),
                        event(4, { deltaSystemTimestamp: 7 }),
                    ]),
                ).deep.equal([1000, 1_700_000_000_000, undefined, undefined]);
            });

            it("does not skip back over an unresolved delta to an older absolute timestamp", async () => {
                expect(
                    await resolvedOf([
                        event(1, { systemTimestamp: 1000 }),
                        event(2, { deltaEpochTimestamp: 5 }),
                        event(3, { deltaSystemTimestamp: 7 }),
                    ]),
                ).deep.equal([1000, undefined, undefined]);
            });

            it("does not skip back over an event without a timestamp", async () => {
                expect(
                    await resolvedOf([
                        event(1, { systemTimestamp: 1000 }),
                        event(2, {}),
                        event(3, { deltaSystemTimestamp: 7 }),
                    ]),
                ).deep.equal([1000, undefined, undefined]);
            });

            it("keeps the chain across an entry with an invalid path", async () => {
                expect(
                    await resolvedOf([
                        event(1, { systemTimestamp: 1000 }),
                        event(2, { deltaSystemTimestamp: 5 }, { clusterId: undefined }),
                        event(3, { deltaSystemTimestamp: 7 }),
                    ]),
                ).deep.equal([1000, 1012]);
            });

            it("keeps the chain across an entry whose payload fails to decode", async () => {
                const malformed = event(2, { deltaSystemTimestamp: 5 });
                malformed.eventData.data = TlvBoolean.encodeTlv(true);
                expect(
                    await resolvedOf([
                        event(1, { systemTimestamp: 1000 }),
                        malformed,
                        event(3, { deltaSystemTimestamp: 7 }),
                    ]),
                ).deep.equal([1000, 1012]);
            });

            it("starts each report message without a prior timestamp", async () => {
                expect(await resolvedOf([event(1, { systemTimestamp: 1000 })])).deep.equal([1000]);
                expect(await resolvedOf([event(2, { deltaSystemTimestamp: 5 })])).deep.equal([undefined]);
            });
        });
    });

    describe("ordering across attributes and events", () => {
        it("yields attributes first, then events (matches wire layout)", async () => {
            const clusterId = ClusterId(BasicInformation.id);
            const attrId = AttributeId(BasicInformation.attributes.dataModelRevision.id);
            const eventId = EventId(BasicInformation.events.startUp.id);
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: { endpointId: EndpointNumber(0), clusterId, attributeId: attrId },
                            dataVersion: 1,
                            data: TlvUInt32.encodeTlv(1),
                        },
                    },
                ],
                eventReports: [
                    {
                        eventData: {
                            path: { endpointId: EndpointNumber(0), clusterId, eventId },
                            eventNumber: EventNumber(1),
                            priority: 1,
                            epochTimestamp: 0,
                            data: TlvStartUpEvent.encodeTlv({ softwareVersion: 1 }),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks.map(c => c.kind)).deep.equal(["attr-value", "event-value"]);
        });
    });

    describe("FeatureMap", () => {
        const featureMapId = AttributeId(0xfffc);

        async function featureMapOf(clusterId: number, featureMap: number) {
            const chunks = await collect(
                buildReport({
                    attributeReports: [
                        {
                            attributeData: {
                                path: {
                                    endpointId: EndpointNumber(1),
                                    clusterId: ClusterId(clusterId),
                                    attributeId: featureMapId,
                                },
                                dataVersion: 1,
                                data: TlvUInt32.encodeTlv(featureMap),
                            },
                        },
                    ],
                }),
            );
            expect(chunks).has.length(1);
            expect(chunks[0].kind).equal("attr-value");
            if (chunks[0].kind !== "attr-value") expect.fail("Expected an attribute value");
            return chunks[0].value;
        }

        it("keeps every bit of the FeatureMap of a cluster outside the model as the encoded value", async () => {
            const value = await featureMapOf(0xfff1fc01, 0b1011);
            expect(value).deep.equal({});
            expect(encodedBitmapValue(value)).equal(0b1011);
        });

        it("keeps a FeatureMap bit the model does not name as the encoded value", async () => {
            const value = await featureMapOf(OnOff.id, 0b1 | (1 << 20));
            expect(value).deep.include({ lighting: true });
            expect(encodedBitmapValue(value)).equal(0b1 | (1 << 20));
        });
    });

    describe("with a custom model", () => {
        const vendorId = 0xfff1fc01;
        const onOff = Matter.clusters(OnOff.id)!.clone();
        onOff.featureMap.children.push(new FieldModel({ name: "VF", title: "VendorFeature", constraint: "20" }));
        const vendorCluster = ClusterElement(
            { id: vendorId, name: "VendorCluster" },
            AttributeElement(
                { id: 0, name: "Flags", type: "map8" },
                FieldElement({ name: "First", constraint: "0" }),
                FieldElement({ name: "Second", constraint: "1" }),
            ),
            AttributeElement(
                { id: 1, name: "Info", type: "struct" },
                FieldElement({ id: 0, name: "Count", type: "uint8" }),
            ),
            EventElement(
                { id: 0, name: "Happened", priority: "info" },
                FieldElement({ id: 0, name: "Count", type: "uint8" }),
            ),
        );
        const matter = Matter.withClusters(onOff, new ClusterModel(vendorCluster));
        const TlvCount = TlvObject({ count: TlvField(0, TlvUInt8) });

        async function valueOf(clusterId: number, attributeId: number, data: TlvStream, model?: MatterModel) {
            const path = {
                endpointId: EndpointNumber(1),
                clusterId: ClusterId(clusterId),
                attributeId: AttributeId(attributeId),
            };
            const report = buildReport({ attributeReports: [{ attributeData: { path, dataVersion: 1, data } }] });
            const [chunk] = await collect(report, undefined, model);
            if (chunk?.kind !== "attr-value") expect.fail("Expected an attribute value");
            return chunk.value;
        }

        it("names a FeatureMap bit only that model defines", async () => {
            const data = TlvUInt32.encodeTlv(1 | (1 << 20));

            expect(await valueOf(OnOff.id, 0xfffc, data, matter)).deep.include({ lighting: true, vendorFeature: true });
            expect(await valueOf(OnOff.id, 0xfffc, data)).not.property("vendorFeature");
        });

        it("decodes a bitmap attribute of a cluster only that model defines", async () => {
            expect(await valueOf(vendorId, 0, TlvUInt8.encodeTlv(2), matter)).deep.equal({
                first: false,
                second: true,
            });
        });

        it("names the fields of a struct only that model defines", async () => {
            expect(await valueOf(vendorId, 1, TlvCount.encodeTlv({ count: 3 }), matter)).deep.equal({ count: 3 });
        });

        it("names the fields of an event only that model defines", async () => {
            const eventData = {
                path: { endpointId: EndpointNumber(1), clusterId: ClusterId(vendorId), eventId: EventId(0) },
                eventNumber: EventNumber(1),
                priority: 1,
                epochTimestamp: 1,
                data: TlvCount.encodeTlv({ count: 3 }),
            };
            const [chunk] = await collect(buildReport({ eventReports: [{ eventData }] }), undefined, matter);
            if (chunk?.kind !== "event-value") expect.fail("Expected an event value");
            expect(chunk.value).deep.equal({ count: 3 });
        });
    });

    describe("relaxed integer type checks", () => {
        // dataModelRevision is an unsigned attribute; encode its value as a signed integer to mimic a non-compliant
        // device. Data report decode tolerates the mismatch so the entry is not dropped.
        it("decodes a signed-encoded value for an unsigned attribute", async () => {
            const report = buildReport({
                attributeReports: [
                    {
                        attributeData: {
                            path: {
                                endpointId: EndpointNumber(0),
                                clusterId: ClusterId(BasicInformation.id),
                                attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
                            },
                            dataVersion: 1,
                            data: TlvInt32.encodeTlv(17),
                        },
                    },
                ],
            });

            const chunks = await collect(report);
            expect(chunks.length).equal(1);
            expect((chunks[0] as ReadResult.AttributeValue).value).equal(17);
        });
    });
});
