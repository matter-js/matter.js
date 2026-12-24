/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ColorControlServer } from "#behaviors/color-control";
import { ScenesManagementServer } from "#behaviors/scenes-management";
import { ColorTemperatureLightDevice } from "#devices/color-temperature-light";
import { ExtendedColorLightDevice } from "#devices/extended-color-light";
import type { Agent } from "#endpoint/Agent.js";
import type { Endpoint } from "#endpoint/Endpoint.js";
import { MockExchange, MockServerNode } from "@matter/node/testing";
import { AttributeId, ClusterId, type FabricIndex, GroupId, NodeId } from "@matter/types";
import { ColorControl } from "@matter/types/clusters/color-control";
import type { ScenesManagement } from "@matter/types/clusters/scenes-management";

const COLOR_CONTROL = ClusterId(ColorControl.id);

const Attribute = {
    currentSaturation: AttributeId(0x0001),
    currentX: AttributeId(0x0003),
    currentY: AttributeId(0x0004),
    colorTemperatureMireds: AttributeId(0x0007),
    enhancedCurrentHue: AttributeId(0x4000),
    enhancedColorMode: AttributeId(0x4001),
    colorLoopActive: AttributeId(0x4002),
    colorLoopDirection: AttributeId(0x4003),
    colorLoopTime: AttributeId(0x4004),
};

type AttributeValue = ScenesManagement.AttributeValuePair;

const COLOR_STATE = {
    colorTempPhysicalMinMireds: 153,
    colorTempPhysicalMaxMireds: 370,
    coupleColorTempToLevelMinMireds: 153,
    startUpColorTemperatureMireds: null,
    numberOfPrimaries: 0,
    managedTransitionTimeHandling: true,
};

async function sceneNode() {
    MockTime.reset();

    const node = await MockServerNode.createOnline(undefined, { device: undefined });
    const { fabricIndex } = await node.addFabric();

    const invoke = (endpoint: Endpoint, actor: (agent: Agent) => unknown) =>
        node.online({ exchange: adminExchange(fabricIndex), command: true }, async agent => {
            await actor(endpoint.agentFor(agent.context));
        });

    const storeScene = (endpoint: Endpoint, transitionTime: number, attributeValueList: AttributeValue[]) =>
        invoke(endpoint, agent =>
            agent.get(ScenesManagementServer).addScene({
                groupId: GroupId(0),
                sceneId: 1,
                transitionTime,
                sceneName: "scene",
                extensionFieldSetStructs: [{ clusterId: COLOR_CONTROL, attributeValueList }],
            }),
        );

    const recallScene = (endpoint: Endpoint) =>
        invoke(endpoint, agent => agent.get(ScenesManagementServer).recallScene({ groupId: GroupId(0), sceneId: 1 }));

    return { node, invoke, storeScene, recallScene };
}

function adminExchange(fabricIndex: FabricIndex) {
    return new MockExchange({ fabricIndex, nodeId: NodeId(0n) });
}

async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
        await MockTime.resolve(MockTime.advance(10), { macrotasks: true });
    }
}

const XyLight = ExtendedColorLightDevice.with(ColorControlServer.with("Xy", "ColorTemperature"));
const HueSaturationServer = ColorControlServer.with("HueSaturation", "Xy", "ColorTemperature");
const HueSaturationLight = ExtendedColorLightDevice.with(HueSaturationServer);
const ColorLoopServer = ColorControlServer.with("HueSaturation", "EnhancedHue", "ColorLoop", "Xy", "ColorTemperature");
const ColorLoopLight = ExtendedColorLightDevice.with(ColorLoopServer);

describe("ColorControl scene recall", () => {
    before(MockTime.enable);

    it("moves the color temperature of a light without enhanced hue over the scene transition time", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorTemperatureLightDevice, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 200,
            },
        });

        await storeScene(light, 2000, [
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 2 },
            { attributeId: Attribute.colorTemperatureMireds, valueUnsigned16: 300 },
        ]);
        await recallScene(light);

        await advance(1000);
        expect(light.state.colorControl.colorTemperatureMireds).within(240, 260);

        await advance(1100);
        expect(light.state.colorControl.colorTemperatureMireds).equals(300);

        await node.close();
    });

    it("moves x and y of a light without enhanced hue and switches to xy mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(XyLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 250,
            },
        });

        await storeScene(light, 2000, [
            { attributeId: Attribute.currentX, valueUnsigned16: 20000 },
            { attributeId: Attribute.currentY, valueUnsigned16: 20000 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 1 },
            { attributeId: Attribute.colorTemperatureMireds, valueUnsigned16: 250 },
        ]);
        await recallScene(light);

        expect(light.state.colorControl.enhancedColorMode).equals(ColorControl.EnhancedColorMode.CurrentXAndCurrentY);
        expect(light.state.colorControl.colorMode).equals(ColorControl.ColorMode.CurrentXAndCurrentY);

        await advance(2100);
        expect(light.state.colorControl.currentX).equals(20000);
        expect(light.state.colorControl.currentY).equals(20000);

        await node.close();
    });

    it("moves the saturation of a hue and saturation scene and switches to that mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(HueSaturationLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 250,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 2000, [
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 210 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 0 },
        ]);
        await recallScene(light);

        expect(light.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
        );

        await advance(1000);
        expect(light.state.colorControl.currentSaturation).within(80, 140);

        await advance(1100);
        expect(light.state.colorControl.currentSaturation).equals(210);

        await node.close();
    });

    it("converts the xy color to hue where a hue and saturation scene switches from xy mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(HueSaturationLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                // A green: x 0.17, y 0.7
                currentX: 11141,
                currentY: 45875,
                currentHue: 0,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 200 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 0 },
        ]);
        await recallScene(light);
        await advance(100);

        // Green is about 120° of 360°, which is about 85 of 254
        expect(light.state.colorControl.currentHue).within(70, 100);

        await node.close();
    });

    it("starts an enhanced hue scene from the converted xy color", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                // A green: x 0.17, y 0.7, about 85 of 254 as hue
                currentX: 11141,
                currentY: 45875,
                currentHue: 0,
                enhancedCurrentHue: 1000,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 2000, [
            { attributeId: Attribute.enhancedCurrentHue, valueUnsigned16: 30000 },
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 200 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 3 },
        ]);
        await recallScene(light);
        await advance(100);

        expect(light.state.colorControl.enhancedCurrentHue).within(18000, 26000);

        await node.close();
    });

    it("starts an enhanced hue scene from the converted color temperature", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 250,
                currentHue: 0,
                enhancedCurrentHue: 1000,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 2000, [
            { attributeId: Attribute.enhancedCurrentHue, valueUnsigned16: 30000 },
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 200 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 3 },
        ]);
        await recallScene(light);

        const { currentHue, enhancedCurrentHue } = light.state.colorControl;
        expect(currentHue).greaterThan(0);
        expect(enhancedCurrentHue).equals(currentHue << 8);

        await node.close();
    });

    it("starts an enhanced hue scene from the hue of hue and saturation mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
                currentHue: 100,
                enhancedCurrentHue: 1000,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 2000, [
            { attributeId: Attribute.enhancedCurrentHue, valueUnsigned16: 30000 },
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 200 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 3 },
        ]);
        await recallScene(light);

        expect(light.state.colorControl.enhancedCurrentHue).equals(100 << 8);

        await node.close();
    });

    it("sets the hue from the enhanced hue where a hue and saturation scene follows enhanced hue mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                currentHue: 10,
                enhancedCurrentHue: 200 << 8,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 150 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 0 },
        ]);
        await recallScene(light);

        expect(light.state.colorControl.currentHue).equals(200);

        await node.close();
    });

    it("limits the hue from the highest enhanced hues to the hue maximum", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                currentHue: 10,
                enhancedCurrentHue: 0xfffe,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 150 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 0 },
        ]);
        await recallScene(light);

        expect(light.state.colorControl.currentHue).equals(254);
        expect(light.state.colorControl.currentSaturation).equals(150);

        await node.close();
    });

    it("ignores the color of a scene in a color mode the light does not support", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorTemperatureLightDevice, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 200,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 0 },
            { attributeId: Attribute.colorTemperatureMireds, valueUnsigned16: 300 },
        ]);
        await recallScene(light);
        await advance(100);

        expect(light.state.colorControl.colorTemperatureMireds).equals(200);
        expect(light.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.ColorTemperatureMireds,
        );

        await node.close();
    });

    it("leaves the color mode where a scene lacks the values of its color mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(XyLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 250,
            },
        });

        await storeScene(light, 0, [{ attributeId: Attribute.enhancedColorMode, valueUnsigned8: 1 }]);
        await recallScene(light);
        await advance(100);

        expect(light.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.ColorTemperatureMireds,
        );

        await node.close();
    });

    it("starts no color loop from a scene in an unknown color mode", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                enhancedCurrentHue: 1000,
                currentSaturation: 100,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 7 },
            { attributeId: Attribute.colorLoopActive, valueUnsigned8: 1 },
        ]);
        await recallScene(light);
        await advance(100);

        expect(light.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Inactive);

        await node.close();
    });

    it("stops a running hue move where a scene in the same color mode is recalled", async () => {
        const { node, invoke, storeScene, recallScene } = await sceneNode();
        const light = await node.add(HueSaturationLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
                currentHue: 10,
                currentSaturation: 10,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 200 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 0 },
        ]);
        await invoke(light, agent =>
            agent.get(HueSaturationServer).moveHue({
                moveMode: ColorControl.MoveMode.Up,
                rate: 50,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await advance(500);

        await recallScene(light);
        const hue = light.state.colorControl.currentHue;
        await advance(1000);

        expect(light.state.colorControl.currentHue).equals(hue);
        expect(light.state.colorControl.currentSaturation).equals(200);

        await node.close();
    });

    it("starts the color loop of a scene with the stored direction and time", async () => {
        const { node, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                enhancedCurrentHue: 1000,
                currentSaturation: 100,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.enhancedCurrentHue, valueUnsigned16: 30000 },
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 150 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 3 },
            { attributeId: Attribute.colorLoopActive, valueUnsigned8: 1 },
            { attributeId: Attribute.colorLoopDirection, valueUnsigned8: 1 },
            { attributeId: Attribute.colorLoopTime, valueUnsigned16: 30 },
        ]);
        await recallScene(light);
        await advance(100);

        expect(light.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);
        expect(light.state.colorControl.colorLoopDirection).equals(ColorControl.ColorLoopDirection.Increment);
        expect(light.state.colorControl.colorLoopTime).equals(30);

        await node.close();
    });

    it("stops a running color loop where the scene stores it as inactive", async () => {
        const { node, invoke, storeScene, recallScene } = await sceneNode();
        const light = await node.add(ColorLoopLight, {
            onOff: { onOff: true },
            colorControl: {
                ...COLOR_STATE,
                colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                enhancedCurrentHue: 1000,
                currentSaturation: 100,
            },
        });

        await storeScene(light, 0, [
            { attributeId: Attribute.enhancedCurrentHue, valueUnsigned16: 30000 },
            { attributeId: Attribute.currentSaturation, valueUnsigned8: 150 },
            { attributeId: Attribute.enhancedColorMode, valueUnsigned8: 3 },
            { attributeId: Attribute.colorLoopActive, valueUnsigned8: 0 },
        ]);

        await invoke(light, agent =>
            agent.get(ColorLoopServer).colorLoopSet({
                updateFlags: { updateAction: true, updateTime: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 10,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        expect(light.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

        await recallScene(light);
        await advance(100);

        expect(light.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Inactive);
        expect(light.state.colorControl.enhancedCurrentHue).equals(30000);
        expect(light.state.colorControl.currentSaturation).equals(150);

        await node.close();
    });
});
