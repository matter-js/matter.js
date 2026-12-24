/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Specification } from "@matter/model";
import { MockServerNode } from "@matter/node/testing";
import { AttributeSubscriptionResponse, type DirtyState, Read } from "@matter/protocol";
import { AttributeId, ClusterId, EndpointNumber } from "@matter/types";
import { BasicInformation } from "@matter/types/clusters/basic-information";
import { countAttrs } from "./read-helpers.js";
import INTERACTION_MODEL_REVISION = Specification.INTERACTION_MODEL_REVISION;

describe("AttributeSubscriptionResponse", () => {
    it("reads wildcard endpoint attribute when in filter", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            { [EndpointNumber(0)]: { [ClusterId(40)]: new Set([AttributeId(1)]) } },
            Read.Attribute({
                cluster: BasicInformation,
                attributes: "vendorName",
            }),
        );

        expect(response.data).deep.equals([
            [
                {
                    kind: "attr-value",
                    path: {
                        attributeId: 1,
                        clusterId: 40,
                        endpointId: 0,
                    },
                    tlv: {},
                    value: "Matter.js Test Vendor",
                    version: 0x80808081,
                },
            ],
        ]);
        expect(response.counts).deep.equals({ status: 0, success: 1, existent: 1 });
    });

    it("reads no wildcard endpoint attribute when not in filter", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            { [EndpointNumber(0)]: { [ClusterId(40)]: new Set([AttributeId(2)]) } },
            Read.Attribute({
                cluster: BasicInformation,
                attributes: "vendorName",
            }),
        );

        expect(response.data).deep.equals([]);
        expect(response.counts).deep.equals({ status: 0, success: 0, existent: 0 });
    });

    it("reads concrete path when attribute is dirty", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            { [EndpointNumber(0)]: { [ClusterId(40)]: new Set([AttributeId(1)]) } },
            Read.Attribute({
                endpoint: node,
                cluster: BasicInformation,
                attributes: "vendorName",
            }),
        );

        expect(response.data).deep.equals([
            [
                {
                    kind: "attr-value",
                    path: {
                        attributeId: 1,
                        clusterId: 40,
                        endpointId: 0,
                    },
                    tlv: {},
                    value: "Matter.js Test Vendor",
                    version: 0x80808081,
                },
            ],
        ]);
        expect(response.counts).deep.equals({ status: 0, success: 1, existent: 1 });
    });

    it("ignores concrete path when only a sibling attribute of the same cluster is dirty", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            { [EndpointNumber(0)]: { [ClusterId(40)]: new Set([AttributeId(2)]) } },
            Read.Attribute({
                endpoint: node,
                cluster: BasicInformation,
                attributes: "vendorName",
            }),
        );

        expect(response.data).deep.equals([]);
        expect(response.counts).deep.equals({ status: 0, success: 0, existent: 0 });
    });

    it("ignores concrete path when the cluster has no dirty attributes", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            { [EndpointNumber(0)]: { [ClusterId(41)]: new Set([AttributeId(1)]) } },
            Read.Attribute({
                endpoint: node,
                cluster: BasicInformation,
                attributes: "vendorName",
            }),
        );

        expect(response.data).deep.equals([]);
        expect(response.counts).deep.equals({ status: 0, success: 0, existent: 0 });
    });

    it("reads only the dirty attributes of a cluster with several concrete paths", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            { [EndpointNumber(0)]: { [ClusterId(40)]: new Set([AttributeId(3)]) } },
            Read.Attribute({
                endpoint: node,
                cluster: BasicInformation,
                attributes: "vendorName",
            }),
            Read.Attribute({
                endpoint: node,
                cluster: BasicInformation,
                attributes: "productName",
            }),
        );

        expect(response.data).deep.equals([
            [
                {
                    kind: "attr-value",
                    path: {
                        attributeId: 3,
                        clusterId: 40,
                        endpointId: 0,
                    },
                    tlv: {},
                    value: "Matter.js Test Product",
                    version: 0x80808081,
                },
            ],
        ]);
        expect(response.counts).deep.equals({ status: 0, success: 1, existent: 1 });
    });

    it("reads wildcard endpoint & attributes with 5 in Filter", async () => {
        await using node = await MockServerNode.createOnline();
        const response = await readAttrSub(
            node,
            {
                [EndpointNumber(0)]: {
                    [ClusterId(40)]: new Set([
                        AttributeId(1),
                        AttributeId(2),
                        AttributeId(3),
                        AttributeId(4),
                        AttributeId(5),
                    ]),
                },
            },
            Read.Attribute({
                cluster: BasicInformation,
            }),
        );

        expect(await countAttrs(response.data)).deep.equals({
            0: {
                40: 5,
            },
        });
        expect(response.counts).deep.equals({ status: 0, success: 5, existent: 5 });
    });
});

function readAttrSub(node: MockServerNode, filter: DirtyState.ForNode, ...args: Parameters<typeof Read>) {
    const request = Read(...args);

    if (!Read.containsAttribute(request)) {
        throw new Error("Expected an attribute request");
    }
    return readAttrSubRaw(node, filter, request);
}

async function readAttrSubRaw(node: MockServerNode, filter: DirtyState.ForNode, data: Partial<Read.Attributes>) {
    const request = {
        isFabricFiltered: false,
        interactionModelRevision: INTERACTION_MODEL_REVISION,
        ...data,
    } as Read.Attributes;
    if (!Read.containsAttribute(request)) {
        throw new Error("Expected an attribute request");
    }
    return node.online({}, ({ context }) => {
        const response = new AttributeSubscriptionResponse(node.protocol, context, filter);
        const data = [...response.process(request)];
        data.forEach(chunks => {
            if (Array.isArray(chunks)) {
                chunks.forEach(chunk => {
                    if ("tlv" in chunk) {
                        chunk.tlv = {};
                    }
                });
            }
        });
        return { data, counts: response.counts };
    });
}
