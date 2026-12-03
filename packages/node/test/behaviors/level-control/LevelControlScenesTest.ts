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

const LEVEL_CONTROL = ClusterId(LevelControl.id);
const CURRENT_LEVEL = AttributeId(0x0000);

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
});
