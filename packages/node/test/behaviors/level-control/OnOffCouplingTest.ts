/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { DimmableLightDevice } from "#devices/dimmable-light";
import { MockServerNode } from "@matter/node/testing";
import { LevelControl } from "@matter/types/clusters/level-control";

describe("LevelControl on/off coupling", () => {
    before(MockTime.enable);

    it("applies OnLevel to an OnOff change that follows a rolled back level command in the same transaction", async () => {
        const { node, endpoint } = await coupledLight();

        await node.online({ command: true }, async agent => {
            const { levelControl, onOff } = endpoint.agentFor(agent.context);
            await levelControl.moveToLevelWithOnOff({
                level: 50,
                transitionTime: null,
                optionsMask: {},
                optionsOverride: {},
            });
            await agent.context.transaction.rollback();

            await onOff.on();
        });

        expect(endpoint.state.onOff.onOff).equals(true);
        expect(endpoint.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    it("keeps the commanded level when MoveToLevelWithOnOff turns the device on with an OnLevel", async () => {
        const { node, endpoint } = await coupledLight();

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                level: 50,
                transitionTime: null,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.onOff.onOff).equals(true);
        expect(endpoint.state.levelControl.currentLevel).equals(50);

        await node.close();
    });
    it("turns off after a move down reaches the minimum level", async () => {
        const { node, endpoint } = await coupledLight({ onOff: true, currentLevel: 254, onLevel: null });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 254,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("turns off after a step down overshoots the minimum level", async () => {
        const { node, endpoint } = await coupledLight({ onOff: true, currentLevel: 50, onLevel: null });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stepWithOnOff({
                stepMode: LevelControl.StepMode.Down,
                stepSize: 100,
                transitionTime: null,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("stays off for a move down while the device is off", async () => {
        const { node, endpoint } = await coupledLight({ onOff: false, currentLevel: 50, onLevel: null });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 254,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("turns on for a move up while the device is off", async () => {
        const { node, endpoint } = await coupledLight({ onOff: false, currentLevel: 50, onLevel: null });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Up,
                rate: 254,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.levelControl.currentLevel).equals(254);
        expect(endpoint.state.onOff.onOff).equals(true);

        await node.close();
    });
});

async function coupledLight(state: { onOff?: boolean; currentLevel?: number; onLevel?: number | null } = {}) {
    const node = await MockServerNode.createOnline(undefined, { device: undefined });

    const { onOff = false, currentLevel = 1, onLevel = 100 } = state;

    const endpoint = await node.add(DimmableLightDevice, {
        onOff: { onOff },
        levelControl: { currentLevel, onLevel },
    });

    return { node, endpoint };
}
