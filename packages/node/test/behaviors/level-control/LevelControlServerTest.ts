/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { Transitions } from "#behavior/Transitions.js";
import { LevelControlBaseServer, LevelControlServer } from "#behaviors/level-control";
import { DimmableLightDevice } from "#devices/dimmable-light";
import { Endpoint } from "#endpoint/Endpoint.js";
import { Millis, Time } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { LevelControl } from "@matter/types/clusters/level-control";

describe("LevelControlServer", () => {
    before(MockTime.enable);

    // TODO - this test is not deterministic.  We need to wait between steps before incrementing time.  Otherwise it
    // takes several VM cycles for promises to resolve and things like the spinner can cause slight variance.  Disabling
    // for now until we can rewrite as there's plenty of coverage in CHIP tests.

    // TODO - not sure why only this test is non-deterministic.  Greater number of steps seems to play a role, possibly
    // introducing additional noise from new gen GC

    // it.only("emits CurrentLevel and RemainingTime updates quietly", async () => {
    //     const { node, endpoint, events, complete } = await setup();

    //     await changeLevel(endpoint);

    //     await complete;

    //     await node.close();

    //     expect(events).deep.equals([
    //         { kind: "time", ms: 0, value: 150 },
    //         { kind: "level", ms: 300, value: 4 },
    //         { kind: "level", ms: 1000, value: 13 },
    //         { kind: "level", ms: 1000, value: 30 },
    //         { kind: "level", ms: 1000, value: 47 },
    //         { kind: "level", ms: 1000, value: 63 },
    //         { kind: "level", ms: 1000, value: 80 },
    //         { kind: "level", ms: 1000, value: 97 },
    //         { kind: "level", ms: 1000, value: 114 },
    //         { kind: "level", ms: 1000, value: 131 },
    //         { kind: "level", ms: 1000, value: 149 },
    //         { kind: "level", ms: 1000, value: 170 },
    //         { kind: "level", ms: 1000, value: 187 },
    //         { kind: "level", ms: 1000, value: 203 },
    //         { kind: "level", ms: 1000, value: 220 },
    //         { kind: "level", ms: 1000, value: 237 },
    //         { kind: "level", ms: 800, value: 254 },
    //         { kind: "time", ms: 0, value: 0 },
    //     ]);
    // });

    it("transitions to off with correct events", async () => {
        const { node, endpoint, events, complete } = await setup();

        await endpoint.set({
            levelControl: {
                currentLevel: 128,
            },

            onOff: {
                onOff: true,
            },
        });

        await node.online({ command: true }, async agent => {
            const endpointAgent = endpoint.agentFor(agent.context);

            await agent.context.transaction.addResources(endpointAgent.levelControl);

            await endpointAgent.levelControl.moveToLevelWithOnOff({
                level: 1,
                transitionTime: 40,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.resolve(complete, { stepMs: 10 });

        expect(endpoint.state.levelControl.currentLevel).equals(1);

        await node.close();

        expect(events).deep.equals([
            // Startup
            { kind: "level", value: 128, ms: 0 },

            // Initiate transition
            { kind: "time", value: 40, ms: 0 },

            // Transitioning
            { kind: "level", value: 99, ms: 1000 },
            { kind: "level", value: 68, ms: 1000 },
            { kind: "level", value: 36, ms: 1000 },
            { kind: "level", value: 4, ms: 1000 },

            // Transition complete
            { kind: "level", value: 1, ms: 0 },
            { kind: "time", value: 0, ms: 0 },
        ]);
    });

    it("takes the requested time moving up", async () => {
        const { node, endpoint, events, complete } = await setup();

        await endpoint.set({ levelControl: { currentLevel: 1 }, onOff: { onOff: true } });

        await node.online({ command: true }, async agent => {
            const endpointAgent = endpoint.agentFor(agent.context);
            await agent.context.transaction.addResources(endpointAgent.levelControl);
            await endpointAgent.levelControl.moveToLevel({
                level: 128,
                transitionTime: 40,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.resolve(complete, { stepMs: 10 });

        expect(endpoint.state.levelControl.currentLevel).equals(128);

        await node.close();

        expect(events.reduce((total, { ms }) => total + ms, 0)).equals(4000);
    });

    it("takes the OnOffTransitionTime where the command gives no transition time", async () => {
        const { node, endpoint, events, complete } = await setup();

        await endpoint.set({ levelControl: { currentLevel: 1, onOffTransitionTime: 20 }, onOff: { onOff: true } });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level: 128,
                transitionTime: null,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.resolve(complete, { stepMs: 10 });

        expect(endpoint.state.levelControl.currentLevel).equals(128);

        await node.close();

        expect(events.reduce((total, { ms }) => total + ms, 0)).equals(2000);
    });

    it("steps down over the transition time", async () => {
        const { node, endpoint } = await setup();

        await endpoint.set({ levelControl: { currentLevel: 200 }, onOff: { onOff: true } });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.step({
                stepMode: LevelControl.StepMode.Down,
                stepSize: 100,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await advance(1000);
        expect(endpoint.state.levelControl.currentLevel).within(145, 155);
        await advance(1100);
        expect(endpoint.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    it("steps up with OnOff over the transition time", async () => {
        const { node, endpoint } = await setup();

        await endpoint.set({ levelControl: { currentLevel: 100 }, onOff: { onOff: true } });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stepWithOnOff({
                stepMode: LevelControl.StepMode.Up,
                stepSize: 50,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await advance(1000);
        expect(endpoint.state.levelControl.currentLevel).within(120, 130);
        await advance(1100);
        expect(endpoint.state.levelControl.currentLevel).equals(150);

        await node.close();
    });

    it("ends a move at its exact time where the time is no multiple of the step interval", async () => {
        const { node, endpoint } = await setup();

        await endpoint.set({ levelControl: { currentLevel: 1 }, onOff: { onOff: true } });

        // 253 levels at 100 levels per second take 2530 ms
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.move({
                moveMode: LevelControl.MoveMode.Up,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        for (let elapsed = 0; elapsed < 2520; elapsed += 10) {
            await MockTime.resolve(MockTime.advance(Millis(10)), { macrotasks: true });
        }
        await MockTime.resolve(MockTime.advance(Millis(9)), { macrotasks: true });
        expect(endpoint.state.levelControl.currentLevel).lessThan(254);

        await MockTime.resolve(MockTime.advance(Millis(1)), { macrotasks: true });
        expect(endpoint.state.levelControl.currentLevel).equals(254);

        await node.close();
    });

    it("ends a running transition on a command to the level the state holds", async () => {
        const { node, endpoint, events } = await setup();

        await moveLevel(node, endpoint, 128, 40);
        await MockTime.advance(Millis(1000));
        await moveLevel(node, endpoint, endpoint.state.levelControl.currentLevel!, 40);

        expect(events.filter(({ kind }) => kind === "time").map(({ value }) => value)).deep.equals([40, 0]);

        await node.close();
    });

    it("reports the end of a transition that a command without transition time replaces", async () => {
        const { node, endpoint, events } = await setup();

        await moveLevel(node, endpoint, 128, 40);
        await MockTime.advance(Millis(1000));
        await moveLevel(node, endpoint, 200, 0);
        await MockTime.yield();

        expect(events.filter(({ kind }) => kind === "time").map(({ value }) => value)).deep.equals([40, 0]);

        expect(events.slice(-2).map(({ kind, value }) => `${kind}=${value}`)).deep.equals(["level=200", "time=0"]);

        await node.close();
    });

    it("reports the end of a transition that a command shorter than a second replaces", async () => {
        const { node, endpoint, events, complete } = await setup();

        await moveLevel(node, endpoint, 128, 40);
        await MockTime.advance(Millis(1000));
        await moveLevel(node, endpoint, 200, 5);
        await MockTime.resolve(complete, { stepMs: 10 });

        expect(events.filter(({ kind }) => kind === "time").map(({ value }) => value)).deep.equals([40, 0]);
        expect(endpoint.state.levelControl.currentLevel).equals(200);

        await node.close();
    });

    it("emits RemainingTime with command changes", async () => {
        const { node, endpoint } = await initializeDimmableLight();

        const remainingTimeReports = Array<number>();

        const complete = new Promise<void>(resolve =>
            endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
                remainingTimeReports.push(value);
                if (value === 0) {
                    resolve();
                }
            }),
        );

        // Partial steps so transition doesn't complete
        await changeLevel(endpoint, 50);

        await MockTime.yield();

        // Start new transition; should report because initiated by command
        await changeLevel(endpoint);

        await complete;

        expect(remainingTimeReports).deep.equals([150, 0]);

        await node.close();
    });

    it("stops transition timers when destroyed", async () => {
        (globalThis as any).KILLME = true;

        // No timers should be present initially
        expectTimers(0);

        // Ensure test is repeatable regardless of previous tests
        MockTime.reset();

        const { node, endpoint } = await initializeDimmableLight();

        await MockTime.yield();

        // Partial steps so transition doesn't complete.  The step value here will affect the state of the tests; since
        // state is deterministic we know that 50 (5 seconds) results in having a deferred emit queued
        await changeLevel(endpoint, 50);

        // Confirm timers are active
        expectTimers(1);

        // Close with small step interval because otherwise timer may resolve while awaiting close
        await node.close(10);

        // Ensure timers are cleaned up
        expectTimers(0);

        // To be on the safe side, advance time beyond when the timer would trigger.  If nothing blows up, timers were
        // correctly shut down
        await MockTime.advance(100_000);
    });

    it("works with anonymous class and downlevel features", async () => {
        const endpoint = new Endpoint(
            DimmableLightDevice.with(createLevelControlServer().with(LevelControl.Feature.Lighting)),
        );

        function createLevelControlServer() {
            return class extends LevelControlServer {};
        }

        const node = await MockServerNode.createOnline(undefined, { device: endpoint });

        await node.close();
    });
});

const TRANSITION_TIMER = "transition-node0.part0-LevelControlBaseServer";

function expectTimers(count: number) {
    expect(MockTime.timerCountFor(TRANSITION_TIMER), "transition timer").equals(count);
    expect(MockTime.timerCountFor("delayed emit"), "deferred emit timer").equals(count);
}

/** Sends the transition steps to "hardware" and leaves the state to hardware feedback. */
class HardwareTransitions<B extends Behavior> extends Transitions<B> {
    static sent = new Array<string>();

    protected override applyUpdates(_behavior: B, changes: Partial<Transitions.StateOf<B>>) {
        HardwareTransitions.sent.push(...Object.entries(changes).map(([name, value]) => `${name}=${value}`));
        return changes;
    }
}

class HardwareLevelControlServer extends LevelControlServer.with(
    LevelControl.Feature.Lighting,
    LevelControl.Feature.OnOff,
) {
    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
        return new HardwareTransitions(this.endpoint, config);
    }
}

describe("LevelControl with hardware feedback", () => {
    before(MockTime.enable);

    it("ends a transition when the feedback reaches the target", async () => {
        const { node, endpoint, remainingTimeReports, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(3000));

        // The final step goes to the hardware once, then the timer waits for feedback
        expect(HardwareTransitions.sent.filter(sent => sent === "currentLevel=128").length).equals(1);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);
        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.levelControl.remainingTime).equals(0);
        expect(remainingTimeReports).deep.equals([20, 0]);
        expect(transitionOf()?.awaitingFeedback).equals(true);

        await endpoint.set({ levelControl: { currentLevel: 128 } });
        await MockTime.yield();

        expect(transitionOf()).equals(undefined);
        expect(remainingTimeReports).deep.equals([20, 0]);

        await node.close();
    });

    it("keeps waiting when the feedback differs from the target", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(3000));
        await endpoint.set({ levelControl: { currentLevel: 127 } });
        await MockTime.advance(Millis(3000));

        expect(transitionOf()?.awaitingFeedback).equals(true);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);
        expect(HardwareTransitions.sent.filter(sent => sent === "currentLevel=128").length).equals(1);

        await node.close();
    });

    it("ends a waiting transition on a command to the level the state holds", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(3000));

        const levelReports = new Array<number | null>();
        endpoint.events.levelControl.currentLevel$Changed.online.on(value => {
            levelReports.push(value);
        });
        await endpoint.set({ levelControl: { currentLevel: 126 } });
        await endpoint.set({ levelControl: { currentLevel: 127 } });
        await MockTime.yield();
        expect(levelReports).deep.equals([126]);

        await moveToLevel(127);

        // The end of a transition reports the level at once
        expect(levelReports).deep.equals([126, 127]);
        expect(transitionOf()).equals(undefined);

        await node.close();
    });

    it("starts the timer again on a new command while waiting", async () => {
        const { node, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(3000));

        await moveToLevel(200);

        expect(transitionOf()?.awaitingFeedback).equals(false);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(1);

        await MockTime.advance(Millis(3000));

        expect(HardwareTransitions.sent.filter(sent => sent === "currentLevel=200").length).equals(1);

        await node.close();
    });

    it("ends a waiting transition on Stop", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(3000));

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stop({ optionsMask: {}, optionsOverride: {} });
        });

        expect(transitionOf()).equals(undefined);

        await node.close();
    });
});

async function setupHardwareLight() {
    MockTime.reset();
    HardwareTransitions.sent = [];

    const node = await MockServerNode.createOnline(undefined, { device: undefined });
    const endpoint = await node.add(DimmableLightDevice.with(HardwareLevelControlServer), {
        onOff: { onOff: true },
        levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
    });

    const remainingTimeReports = new Array<number>();
    endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
        remainingTimeReports.push(value);
    });

    const moveToLevel = (level: number) =>
        node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });

    const transitionOf = () =>
        endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel");

    return { node, endpoint, remainingTimeReports, moveToLevel, transitionOf };
}

describe("LevelControl stop", () => {
    before(MockTime.enable);

    it("stops a transition on StopWithOnOff while the device is off", async () => {
        const { node, endpoint } = await transitioningWhileOff();

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stopWithOnOff({
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.levelControl.remainingTime).equals(0);

        await node.close();
    });

    it("reports the end of a transition that turning on replaces with the OnLevel", async () => {
        const { node, endpoint } = await transitioningWhileOff(200);
        await MockTime.advance(Millis(1000));

        const events = new Array<string>();
        endpoint.events.levelControl.remainingTime$Changed.online.on(value => void events.push(`time=${value}`));
        endpoint.events.levelControl.currentLevel$Changed.online.on(value => void events.push(`level=${value}`));

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                level: 200,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.yield();

        expect(events.slice(-2)).deep.equals(["level=200", "time=0"]);

        await node.close();
    });

    it("leaves a transition running on Stop while the device is off", async () => {
        const { node, endpoint } = await transitioningWhileOff();

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stop({
                optionsMask: {},
                optionsOverride: {},
            });
        });

        // Stop is one of the commands the ExecuteIfOff option gates, so an off device ignores it
        expect(endpoint.state.levelControl.remainingTime).greaterThan(0);

        await node.close();
    });
});

/** A device that is off, with a transition underway that only an ExecuteIfOff override could have started. */
async function transitioningWhileOff(onLevel: number | null = null) {
    MockTime.reset();

    const node = await MockServerNode.createOnline(undefined, { device: undefined });

    const endpoint = await node.add(DimmableLightDevice, {
        onOff: { onOff: false },
        levelControl: { managedTransitionTimeHandling: true, currentLevel: 1, options: {}, onLevel },
    });

    await node.online({ command: true }, async agent => {
        await endpoint.agentFor(agent.context).levelControl.moveToLevel({
            level: 254,
            transitionTime: 300,
            optionsMask: { executeIfOff: true },
            optionsOverride: { executeIfOff: true },
        });
    });

    expect(endpoint.state.levelControl.remainingTime).greaterThan(0);

    return { node, endpoint };
}

async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
        await MockTime.resolve(MockTime.advance(Millis(10)), { macrotasks: true });
    }
}

async function setup() {
    MockTime.reset();

    const { node, endpoint } = await initializeDimmableLight();

    const events = Array<{
        kind: "level" | "time";
        value: number | null;
        ms: number;
    }>();

    let last = Time.nowMs;

    endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
        const now = Time.nowMs;
        events.push({ kind: "time", value, ms: now - last });
        last = now;
    });

    endpoint.events.levelControl.currentLevel$Changed.online.on(value => {
        const now = Time.nowMs;
        events.push({ kind: "level", value, ms: now - last });
        last = now;
    });

    const complete = new Promise<void>(resolve =>
        endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
            if (value === 0) {
                resolve();
            }
        }),
    );

    return { node, endpoint, events, complete };
}

function moveLevel(
    node: MockServerNode,
    endpoint: Endpoint<DimmableLightDevice>,
    level: number,
    transitionTime: number,
) {
    return node.online({ command: true }, async agent => {
        await endpoint.agentFor(agent.context).levelControl.moveToLevel({
            level,
            transitionTime,
            optionsMask: {},
            optionsOverride: {},
        });
    });
}

async function initializeDimmableLight() {
    const node = await MockServerNode.createOnline(undefined, {
        device: undefined,
    });

    const endpoint = await node.add(DimmableLightDevice, {
        onOff: { onOff: true },
        levelControl: {
            managedTransitionTimeHandling: true,
            currentLevel: 1,
        },
    });

    return { node, endpoint };
}

async function changeLevel(endpoint: Endpoint<DimmableLightDevice>, steps = 200) {
    const node = endpoint.owner as MockServerNode;
    await node.online({ command: true }, async agent => {
        const endpointAgent = endpoint.agentFor(agent.context);

        await agent.context.transaction.addResources(endpointAgent.levelControl);

        await endpointAgent.levelControl.moveToLevel({
            level: 254,
            transitionTime: 150,
            optionsMask: {},
            optionsOverride: {},
        });
    });

    for (let i = 0; i < steps; i++) {
        await MockTime.advance(99);
    }
}
