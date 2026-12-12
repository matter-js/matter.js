/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { NodeActivity } from "#behavior/context/NodeActivity.js";
import { DescriptorBehavior, DescriptorServer } from "#behaviors/descriptor";
import { OnOffServer } from "#behaviors/on-off";
import { ColorTemperatureLightDevice } from "#devices/color-temperature-light";
import { OnOffLightDevice } from "#devices/on-off-light";
import { OnOffLightSwitchDevice } from "#devices/on-off-light-switch";
import { TemperatureSensorDevice } from "#devices/temperature-sensor";
import { Endpoint } from "#endpoint/Endpoint.js";
import { MutableEndpoint } from "#endpoint/type/MutableEndpoint.js";
import { AggregatorEndpoint } from "#endpoints/aggregator";
import { BridgedNodeEndpoint } from "#endpoints/bridged-node";
import type { Node } from "#node/Node.js";
import { ImplementationError } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { ClusterId, DeviceTypeId, EndpointNumber } from "@matter/types";
import { MockEndpointType } from "../../behavior/mock-behavior.js";
import { MockEndpoint } from "../../endpoint/mock-endpoint.js";

async function createFamily() {
    const parent = await MockEndpoint.create({
        type: MockEndpointType,
        number: 1,
    });

    const child = await MockEndpoint.create({ type: MockEndpointType, number: 2, owner: parent });

    return {
        parent,
        child,
        async [Symbol.asyncDispose]() {
            await parent.close();
        },
    };
}

describe("DescriptorServer", () => {
    it("properly extends endpoint type", () => {
        const device = MutableEndpoint({
            name: "Foo",
            deviceType: 1,
            deviceRevision: 1,
        }).with(DescriptorServer);

        device.defaults satisfies {
            descriptor: {
                deviceTypeList?: Array<{ deviceType: DeviceTypeId; revision: number }>;
                partsList: Array<EndpointNumber>;
                serverList: Array<ClusterId>;
                clientList: Array<ClusterId>;
            };
        };
    });

    it("adds device type automatically if necessary", async () => {
        await using device = await MockEndpoint.create(MockEndpointType);
        expect(device.state.descriptor.deviceTypeList).deep.equals([
            {
                deviceType: 1,
                revision: 1,
            },
        ]);
    });

    it("does not add device type automatically if unnecessary", async () => {
        const Device2Endpoint = MockEndpointType.set({
            descriptor: { deviceTypeList: [{ deviceType: DeviceTypeId(2), revision: 2 }] },
        });

        await using device = await MockEndpoint.create(Device2Endpoint);
        expect(device.state.descriptor.deviceTypeList).deep.equals([
            {
                deviceType: 2,
                revision: 2,
            },
        ]);
    });

    it("adds servers automatically", async () => {
        await using device = await MockEndpoint.create(MockEndpointType);

        const promise = new Promise<void>(resolve => {
            device.events.descriptor.serverList$Changed.once(() => {
                resolve();
            });
        });

        device.behaviors.require(OnOffServer);

        await promise;

        expect(device.state.descriptor.serverList).deep.equals([29, 6]);
    });

    it("adds parts automatically", async () => {
        await using family = await createFamily();
        const { parent } = family;

        if (!parent.state.descriptor.partsList.length) {
            await parent.events.descriptor.partsList$Changed;
        }

        const partsList = parent.state.descriptor.partsList;
        expect(partsList).deep.equals([2]);
    });

    it("removes parts automatically", async () => {
        await using family = await createFamily();
        const { parent, child } = family;

        if (!parent.state.descriptor.partsList.length) {
            await parent.events.descriptor.partsList$Changed;
        }

        const partsState = parent.state.descriptor;
        expect(partsState.partsList).deep.equals([2]);

        await child.close();

        if (parent.state.descriptor.partsList.length) {
            await parent.events.descriptor.partsList$Changed;
        }
        expect(parent.state.descriptor.partsList.length).equals(0);

        expect(partsState.partsList).deep.equals([]);
    });

    it("stops watching a removed part", async () => {
        await using family = await createFamily();
        const { parent, child } = family;

        await child.close();
        if (parent.state.descriptor.partsList.length) {
            await parent.events.descriptor.partsList$Changed;
        }

        expect(parent.state.descriptor.partsList).deep.equals([]);
        expect(child.lifecycle.destroyed.isObserved).equals(false);
    });

    it("fully populates device types", async () => {
        await using light = await MockEndpoint.create(ColorTemperatureLightDevice, {
            colorControl: {
                colorMode: 0,
                colorTempPhysicalMinMireds: 1,
                colorTempPhysicalMaxMireds: 65279,
                coupleColorTempToLevelMinMireds: 1,
                startUpColorTemperatureMireds: null,
            },
        });

        expect(light.state.descriptor.deviceTypeList).deep.equals([
            { deviceType: 268, revision: 5 },
            // Code to add these is currently disabled
            // { deviceType: 257, revision: 3 },
            // { deviceType: 256, revision: 3 },
        ]);
    });

    describe("addDeviceTypes", () => {
        it("keeps a listed device type at its listed revision", async () => {
            const Device2Endpoint = MockEndpointType.set({
                descriptor: { deviceTypeList: [{ deviceType: DeviceTypeId(2), revision: 1 }] },
            });
            await using endpoint = await MockEndpoint.create(Device2Endpoint);
            await endpoint.act(agent =>
                agent.descriptor.addDeviceTypes(
                    { deviceType: DeviceTypeId(2), revision: 2 },
                    { deviceType: DeviceTypeId(3), revision: 1 },
                    { deviceType: DeviceTypeId(3), revision: 1 },
                ),
            );

            expect(endpoint.state.descriptor.deviceTypeList).deep.equals([
                { deviceType: 2, revision: 1 },
                { deviceType: 3, revision: 1 },
            ]);
        });
    });

    describe("addTags", () => {
        const TaggedEndpoint = MockEndpointType.with(DescriptorServer.with("TagList"));

        function tag(tag: number, label?: string | null) {
            return { mfgCode: null, namespaceId: 7, tag, label };
        }

        async function createTagged() {
            return MockEndpoint.create({ type: TaggedEndpoint, descriptor: { tagList: [tag(1)] } });
        }

        function addTags(endpoint: MockEndpoint<typeof TaggedEndpoint>, ...tags: ReturnType<typeof tag>[]) {
            return endpoint.act(agent => agent.descriptor.addTags(...tags));
        }

        function tagsOf(endpoint: MockEndpoint<typeof TaggedEndpoint>) {
            return endpoint.state.descriptor.tagList.map(({ tag, label }) => ({ tag, label }));
        }

        it("adds a tag that is already listed only once", async () => {
            await using endpoint = await createTagged();
            await addTags(endpoint, tag(1), tag(2), tag(2));

            expect(tagsOf(endpoint)).deep.equals([
                { tag: 1, label: undefined },
                { tag: 2, label: undefined },
            ]);
        });

        it("does not add a listed tag again when the label is the same", async () => {
            await using endpoint = await createTagged();
            await addTags(endpoint, tag(1, "Kitchen"));
            await addTags(endpoint, tag(1, "Kitchen"));

            expect(tagsOf(endpoint)).deep.equals([{ tag: 1, label: "Kitchen" }]);
        });

        it("replaces the label of a listed tag", async () => {
            await using endpoint = await createTagged();
            await addTags(endpoint, tag(1, "Kitchen"));
            await addTags(endpoint, tag(1, "Bedroom"));

            expect(tagsOf(endpoint)).deep.equals([{ tag: 1, label: "Bedroom" }]);
        });

        it("keeps the label when a listed tag is added without one", async () => {
            await using endpoint = await createTagged();
            await addTags(endpoint, tag(1, "Kitchen"));
            await addTags(endpoint, tag(1));
            await addTags(endpoint, tag(1, null));

            expect(tagsOf(endpoint)).deep.equals([{ tag: 1, label: "Kitchen" }]);
        });

        it("requires the TagList feature", async () => {
            await using endpoint = await MockEndpoint.create(MockEndpointType);
            expect(() => endpoint.act(agent => agent.get(DescriptorServer).addTags(tag(1)))).throws(
                ImplementationError,
            );
        });
    });

    describe("composition", () => {
        it("lists every descendant for an aggregator and a bridged node and only children for a light", async () => {
            await using node = await MockServerNode.create({
                number: 0,
                parts: [
                    {
                        type: AggregatorEndpoint,
                        number: 1,
                        parts: [
                            {
                                type: BridgedNodeEndpoint,
                                number: 2,
                                parts: [
                                    {
                                        type: OnOffLightDevice,
                                        number: 3,
                                        parts: [{ type: OnOffLightDevice, number: 4 }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            });

            await node.env.get(NodeActivity).inactive;

            const aggregator = [...node.parts][0];
            const bridgedNode = [...aggregator.parts][0];
            const light = [...bridgedNode.parts][0];

            expect(aggregator.stateOf(DescriptorBehavior).partsList).deep.equals([2, 3, 4]);
            expect(bridgedNode.stateOf(DescriptorBehavior).partsList).deep.equals([3, 4]);
            expect(light.stateOf(DescriptorBehavior).partsList).deep.equals([4]);
        });

        async function createBridgedNodeTree() {
            const node = await MockServerNode.create({
                number: 0,
                parts: [
                    {
                        type: AggregatorEndpoint,
                        number: 1,
                        parts: [
                            {
                                type: BridgedNodeEndpoint,
                                number: 2,
                                parts: [
                                    {
                                        type: OnOffLightDevice,
                                        number: 3,
                                        parts: [{ type: OnOffLightDevice, number: 4 }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            });
            await node.env.get(NodeActivity).inactive;

            const aggregator = [...node.parts][0];
            const bridgedNode = [...aggregator.parts][0];
            const light = [...bridgedNode.parts][0];
            return {
                node,
                aggregator,
                bridgedNode,
                light,
                async [Symbol.asyncDispose]() {
                    await node.close();
                },
            };
        }

        it("lists every descendant once a full-family device type is added at runtime", async () => {
            await using tree = await createBridgedNodeTree();
            const { node, aggregator } = tree;
            await aggregator.set({
                descriptor: { deviceTypeList: [{ deviceType: OnOffLightDevice.deviceType, revision: 1 }] },
            });
            await node.env.get(NodeActivity).inactive;
            expect(aggregator.stateOf(DescriptorBehavior).partsList).deep.equals([2]);

            await aggregator.act(agent => agent.get(DescriptorServer).addDeviceTypes("Aggregator"));
            await node.env.get(NodeActivity).inactive;

            expect(aggregator.stateOf(DescriptorBehavior).partsList).deep.equals([2, 3, 4]);
        });

        it("lists only children once the full-family device type is replaced at runtime", async () => {
            await using tree = await createBridgedNodeTree();
            const { node, aggregator } = tree;
            expect(aggregator.stateOf(DescriptorBehavior).partsList).deep.equals([2, 3, 4]);

            await aggregator.set({
                descriptor: { deviceTypeList: [{ deviceType: OnOffLightDevice.deviceType, revision: 1 }] },
            });
            await node.env.get(NodeActivity).inactive;

            expect(aggregator.stateOf(DescriptorBehavior).partsList).deep.equals([2]);
        });
    });

    describe("adds parts automatically with indexed grandparent and parent", () => {
        async function expectFullPartsLists(node: Node, ...extraChildren: Endpoint[]) {
            const parent = [...node.parts][0];
            const child = [...parent.parts][0];
            const extraNumbers = [...extraChildren].map(child => child.number);

            const activity = node.env.get(NodeActivity);
            await activity.inactive;

            expect(node.stateOf(DescriptorBehavior).partsList).deep.equals([
                parent.number,
                child.number,
                ...extraNumbers,
            ]);
            expect(parent.stateOf(DescriptorBehavior).partsList).deep.equals([child.number, ...extraNumbers]);
        }

        it("when constructed with full hierarchy (auto ID)", async () => {
            await using node = await MockServerNode.create({
                parts: [
                    {
                        type: AggregatorEndpoint,
                        parts: [
                            {
                                type: OnOffLightDevice,
                            },
                        ],
                    },
                ],
            });

            await expectFullPartsLists(node);
        });

        it("when constructed with full hierarchy (manual ID)", async () => {
            await using node = await MockServerNode.create({
                id: "grandparent",
                number: 0,
                parts: [
                    {
                        type: AggregatorEndpoint,
                        id: "parent",
                        number: 1,
                        parts: [
                            {
                                type: OnOffLightDevice,
                                id: "child",
                                number: 2,
                            },
                        ],
                    },
                ],
            });

            await expectFullPartsLists(node);
        });

        it("when child is added before parent (auto ID)", async () => {
            const parent = new Endpoint({
                type: AggregatorEndpoint,
                parts: [OnOffLightDevice],
            });

            await using node = await MockServerNode.create();
            await node.add(parent);

            await expectFullPartsLists(node);
        });

        it("when child is added before parent (manual ID)", async () => {
            const parent = new Endpoint({
                id: "parent",
                number: 1,
                type: AggregatorEndpoint,
                parts: [
                    {
                        id: "child",
                        number: 2,
                        type: OnOffLightDevice,
                    },
                ],
            });

            await using node = await MockServerNode.create({
                id: "grandparent",
                number: 0,
            });
            await node.add(parent);

            await expectFullPartsLists(node);
        });

        it("when parent is added before child (auto ID)", async () => {
            const child = new Endpoint(OnOffLightDevice);

            await using node = await MockServerNode.create({ parts: [AggregatorEndpoint] });

            const parent = [...node.parts][0];

            await parent.add(child);

            await expectFullPartsLists(node);
        });

        it("when parent is added before child (manual ID)", async () => {
            const child = new Endpoint(OnOffLightDevice, { id: "child", number: 2 });

            await using node = await MockServerNode.create({
                id: "grandparent",
                number: 0,

                parts: [
                    {
                        id: "parent",
                        number: 1,
                        type: AggregatorEndpoint,
                    },
                ],
            });

            const parent = [...node.parts][0];

            await parent.add(child);

            await expectFullPartsLists(node);
        });

        it("when additional child is added (auto ID)", async () => {
            await using node = await MockServerNode.create({
                parts: [
                    {
                        type: AggregatorEndpoint,
                        parts: [
                            {
                                type: OnOffLightDevice,
                            },
                        ],
                    },
                ],
            });

            await expectFullPartsLists(node);

            const secondChild = await [...node.parts][0].add(OnOffLightSwitchDevice);

            await expectFullPartsLists(node, secondChild);
        });

        it("when additional child is added (manual ID)", async () => {
            await using node = await MockServerNode.create({
                parts: [
                    {
                        type: AggregatorEndpoint,
                        parts: [
                            {
                                type: OnOffLightDevice,
                            },
                        ],
                    },
                ],
            });

            await expectFullPartsLists(node);

            const secondChild = await [...node.parts][0].add(OnOffLightSwitchDevice, { id: "secondChild", number: 3 });

            await expectFullPartsLists(node, secondChild);
        });
    });

    describe("membership changes that keep the count", () => {
        async function settledPartsListOf(endpoint: Endpoint) {
            await endpoint.env.get(NodeActivity).inactive;
            await MockTime.yield3();
            return [...endpoint.stateOf(DescriptorBehavior).partsList];
        }

        /**
         * Close one of two children, then add a replacement after {@link delay} microtasks. Returns the settled
         * parts list of the parent and of the root, whether the closed child was still a part of
         * {@link parentType} at the moment the replacement was added, and every value the parent's PartsList was
         * written to in between, so a caller can assert the timing window it means to exercise instead of just the
         * precondition.
         */
        async function replaceChild(parentType: typeof OnOffLightDevice | typeof AggregatorEndpoint, delay: number) {
            await using node = await MockServerNode.createOnline(undefined, { device: undefined });
            const parent = await node.add(parentType, { id: "parent", number: 1 });
            await parent.add(TemperatureSensorDevice, { id: "c1", number: 2 });
            const closing = await parent.add(TemperatureSensorDevice, { id: "c2", number: 3 });
            expect(await settledPartsListOf(parent)).deep.equals([2, 3]);

            const partsListWrites = new Array<number[]>();
            const onPartsListChanged = (value: EndpointNumber[]) => {
                partsListWrites.push([...value]);
            };
            parent.eventsOf(DescriptorBehavior).partsList$Changed.on(onPartsListChanged);

            const closed = closing.close();
            for (let i = 0; i < delay; i++) {
                await Promise.resolve();
            }
            const closedChildStillPresent = parent.parts.has(closing);

            await parent.add(TemperatureSensorDevice, { id: "c3", number: 4 });
            await closed;

            const partsList = await settledPartsListOf(parent);
            const rootPartsList = await settledPartsListOf(node);
            parent.eventsOf(DescriptorBehavior).partsList$Changed.off(onPartsListChanged);
            return { partsList, rootPartsList, closedChildStillPresent, partsListWrites };
        }

        interface ReplaceChildCase {
            name: string;
            parentType: typeof OnOffLightDevice | typeof AggregatorEndpoint;
            delay: number;
            expectStillPresent: boolean;
            /**
             * The exact PartsList write sequence that proves this case reaches the timing window it claims.
             * Omitted where HEAD writes the final list directly and no intermediate write distinguishes the
             * window from any other delay that also leaves the closed child present.
             */
            expectedWrites?: number[][];
        }

        const cases: ReplaceChildCase[] = [
            {
                name: "a composed parent while the closed child is still a part",
                parentType: OnOffLightDevice,
                delay: 32,
                expectStillPresent: true,
            },
            {
                name: "a composed parent whose replacement is listed before the closed child's removal is",
                parentType: OnOffLightDevice,
                delay: 26,
                expectStillPresent: true,
                expectedWrites: [
                    [2, 3, 4],
                    [2, 4],
                ],
            },
            {
                name: "an aggregator while the closed child is still a part",
                parentType: AggregatorEndpoint,
                delay: 41,
                expectStillPresent: true,
            },
            {
                name: "an aggregator after the closed child is gone (characterization)",
                parentType: AggregatorEndpoint,
                delay: 52,
                expectStillPresent: false,
            },
        ];

        for (const { name, parentType, delay, expectStillPresent, expectedWrites } of cases) {
            it(`updates ${name}`, async () => {
                const { partsList, rootPartsList, closedChildStillPresent, partsListWrites } = await replaceChild(
                    parentType,
                    delay,
                );

                expect(
                    closedChildStillPresent,
                    `window precondition for "${name}": closed child present at the delay checkpoint`,
                ).equals(expectStillPresent);

                if (expectedWrites) {
                    expect(
                        partsListWrites,
                        `PartsList write sequence for "${name}" must show the stale intermediate list before the ` +
                            "corrected final write; if this fails after a scheduling change, retune the delay " +
                            "rather than treat it as a regression",
                    ).deep.equals(expectedWrites);
                }

                expect(partsList, `settled PartsList for "${name}"`).deep.equals([2, 4]);

                // The root's Index-backed PartsList includes the parent and its children (Matter Core § 9.2.8).
                expect(rootPartsList, `settled root PartsList for "${name}"`).deep.equals([1, 2, 4]);
            });
        }
    });

    it("orders PartsList numerically", async () => {
        const numbers = [1, 2, 4, 6, 8, 9, 10];
        await using node = await MockServerNode.createOnline(undefined, { device: undefined });
        for (const number of [10, 9, 8, 6, 4, 2, 1]) {
            await node.add(OnOffLightDevice, { id: `light${number}`, number });
        }
        await node.env.get(NodeActivity).inactive;
        await MockTime.yield3();

        expect(node.stateOf(DescriptorBehavior).partsList).deep.equals(numbers);
    });
});
