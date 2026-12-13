/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ScenesManagementServer } from "#behaviors/scenes-management";
import { DimmableLightDevice } from "#devices/dimmable-light";
import { MockExchange, MockServerNode } from "@matter/node/testing";
import { AttributeId, ClusterId, GroupId, NodeId } from "@matter/types";
import { LevelControl } from "@matter/types/clusters/level-control";
import { OnOff } from "@matter/types/clusters/on-off";

const LEVEL_CONTROL = ClusterId(LevelControl.id);
const CURRENT_LEVEL = AttributeId(0x0000);
const ON_OFF = ClusterId(OnOff.id);
const ON_OFF_ATTRIBUTE = AttributeId(0x0000);

async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
        await MockTime.resolve(MockTime.advance(10), { macrotasks: true });
    }
}

describe("LevelControl scene recall", () => {
    before(MockTime.enable);

    it("moves the level over the scene transition time", async () => {
        MockTime.reset();

        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const { fabricIndex } = await node.addFabric();
        const light = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });

        await node.online(
            { exchange: new MockExchange({ fabricIndex, nodeId: NodeId(0n) }), command: true },
            async agent => {
                const scenes = light.agentFor(agent.context).get(ScenesManagementServer);
                scenes.addScene({
                    groupId: GroupId(0),
                    sceneId: 1,
                    transitionTime: 2000,
                    sceneName: "scene",
                    extensionFieldSetStructs: [
                        {
                            clusterId: LEVEL_CONTROL,
                            attributeValueList: [{ attributeId: CURRENT_LEVEL, valueUnsigned8: 201 }],
                        },
                    ],
                });
                await scenes.recallScene({ groupId: GroupId(0), sceneId: 1 });
            },
        );

        await advance(1000);
        expect(light.state.levelControl.currentLevel).within(91, 111);

        await advance(1100);
        expect(light.state.levelControl.currentLevel).equals(201);

        await node.close();
    });

    it("stops a transition away from the scene level when the scene is recalled", async () => {
        MockTime.reset();

        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const { fabricIndex } = await node.addFabric();
        const light = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 100 },
        });

        await node.online(
            { exchange: new MockExchange({ fabricIndex, nodeId: NodeId(0n) }), command: true },
            async agent => {
                const { levelControl, scenesManagement } = light.agentFor(agent.context);
                scenesManagement.addScene({
                    groupId: GroupId(0),
                    sceneId: 1,
                    transitionTime: 0,
                    sceneName: "scene",
                    extensionFieldSetStructs: [
                        {
                            clusterId: LEVEL_CONTROL,
                            attributeValueList: [{ attributeId: CURRENT_LEVEL, valueUnsigned8: 100 }],
                        },
                    ],
                });
                await levelControl.moveToLevel({
                    level: 200,
                    transitionTime: 20,
                    optionsMask: {},
                    optionsOverride: {},
                });
            },
        );
        expect(light.state.levelControl.currentLevel).equals(100);

        await node.online(
            { exchange: new MockExchange({ fabricIndex, nodeId: NodeId(0n) }), command: true },
            async agent => {
                await light.agentFor(agent.context).scenesManagement.recallScene({ groupId: GroupId(0), sceneId: 1 });
            },
        );
        expect(light.state.levelControl.remainingTime).equals(0);
        await advance(2500);

        expect(light.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    it("leaves an off device off when a recalled scene holds the current level", async () => {
        MockTime.reset();

        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const { fabricIndex } = await node.addFabric();
        const light = await node.add(DimmableLightDevice, {
            onOff: { onOff: false },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 100 },
        });

        await node.online(
            { exchange: new MockExchange({ fabricIndex, nodeId: NodeId(0n) }), command: true },
            async agent => {
                const scenes = light.agentFor(agent.context).get(ScenesManagementServer);
                scenes.addScene({
                    groupId: GroupId(0),
                    sceneId: 1,
                    transitionTime: 1000,
                    sceneName: "scene",
                    extensionFieldSetStructs: [
                        {
                            clusterId: LEVEL_CONTROL,
                            attributeValueList: [{ attributeId: CURRENT_LEVEL, valueUnsigned8: 100 }],
                        },
                    ],
                });
                await scenes.recallScene({ groupId: GroupId(0), sceneId: 1 });
            },
        );
        await advance(1100);

        expect(light.state.onOff.onOff).equals(false);
        expect(light.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    // Characterization: covers only the order in which the last level step runs before the turn-off
    it("reaches the scene level when the scene also turns the device off at the end of the transition", async () => {
        MockTime.reset();

        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const { fabricIndex } = await node.addFabric();
        const light = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });

        await node.online(
            { exchange: new MockExchange({ fabricIndex, nodeId: NodeId(0n) }), command: true },
            async agent => {
                const scenes = light.agentFor(agent.context).get(ScenesManagementServer);
                scenes.addScene({
                    groupId: GroupId(0),
                    sceneId: 1,
                    transitionTime: 2000,
                    sceneName: "scene",
                    extensionFieldSetStructs: [
                        {
                            clusterId: ON_OFF,
                            attributeValueList: [{ attributeId: ON_OFF_ATTRIBUTE, valueUnsigned8: 0 }],
                        },
                        {
                            clusterId: LEVEL_CONTROL,
                            attributeValueList: [{ attributeId: CURRENT_LEVEL, valueUnsigned8: 201 }],
                        },
                    ],
                });
                await scenes.recallScene({ groupId: GroupId(0), sceneId: 1 });
            },
        );

        await advance(1000);
        expect(light.state.onOff.onOff).equals(true);

        await advance(1100);
        expect(light.state.onOff.onOff).equals(false);
        expect(light.state.levelControl.currentLevel).equals(201);

        await node.close();
    });
});
