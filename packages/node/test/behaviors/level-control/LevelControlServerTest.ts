/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { Transitions } from "#behavior/Transitions.js";
import { LevelControlBaseServer, LevelControlServer } from "#behaviors/level-control";
import { ScenesManagementClient } from "#behaviors/scenes-management";
import { DimmableLightDevice } from "#devices/dimmable-light";
import { SpeakerDevice } from "#devices/speaker";
import { Agent } from "#endpoint/Agent.js";
import { Endpoint } from "#endpoint/Endpoint.js";
import { ServerNode } from "#node/ServerNode.js";
import { MatterError, MaybePromise, Millis, Time } from "@matter/general";
import { MockServerNode, MockSite } from "@matter/node/testing";
import { AttributeId, ClusterId, GroupId, Status, StatusResponseError } from "@matter/types";
import { GeneralDiagnostics } from "@matter/types/clusters/general-diagnostics";
import { LevelControl } from "@matter/types/clusters/level-control";
import { OnOff } from "@matter/types/clusters/on-off";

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

class UnconfiguredLevelControlServer extends LevelControlServer.with(
    LevelControl.Feature.Lighting,
    LevelControl.Feature.OnOff,
) {
    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
        return new Transitions(this.endpoint, { ...config, properties: {} });
    }
}

describe("LevelControl with a transition of an unconfigured property", () => {
    before(MockTime.enable);

    it("stops the transition on Stop", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(UnconfiguredLevelControlServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 10 },
        });
        const command = (actor: (levelControl: UnconfiguredLevelControlServer) => MaybePromise) =>
            node.online({ command: true }, agent => actor(endpoint.agentFor(agent.context).levelControl));

        await command(levelControl =>
            levelControl.moveToLevel({ level: 200, transitionTime: 100, optionsMask: {}, optionsOverride: {} }),
        );
        await MockTime.advance(Millis(2000));
        await command(levelControl => levelControl.stop({ optionsMask: {}, optionsOverride: {} }));
        const stoppedAt = endpoint.state.levelControl.currentLevel;
        await MockTime.advance(Millis(2000));

        expect(endpoint.state.levelControl.currentLevel).equals(stoppedAt);

        await node.close();
    });
});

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

    it("turns OnOff off when the feedback of MoveToLevelWithOnOff reaches the minimum level", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await setupHardwareLight(128);

        await moveToLevel(1, true);
        await MockTime.advance(Millis(3000));
        expect(transitionOf()?.awaitingFeedback).equals(true);

        await endpoint.set({ levelControl: { currentLevel: 50 } });
        expect(endpoint.state.onOff.onOff).equals(true);

        const levelContexts = new Array<unknown>();
        const onOffContexts = new Array<unknown>();
        endpoint.events.levelControl.currentLevel$Changed.on(
            (_value, _old, context) => void levelContexts.push(context),
        );
        endpoint.events.onOff.onOff$Changed.on((_value, _old, context) => void onOffContexts.push(context));

        await endpoint.set({ levelControl: { currentLevel: 1 } });

        expect(endpoint.state.onOff.onOff).equals(false);
        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(transitionOf()).equals(undefined);
        expect(levelContexts).length(1);
        expect(onOffContexts).length(1);
        expect(onOffContexts[0]).equals(levelContexts[0]);

        // Feedback after the end of the transition couples nothing
        await endpoint.set({ onOff: { onOff: true } });
        await endpoint.set({ levelControl: { currentLevel: 2 } });
        await endpoint.set({ levelControl: { currentLevel: 1 } });
        expect(endpoint.state.onOff.onOff).equals(true);

        await node.close();
    });

    it("leaves OnOff on when the feedback of MoveToLevel reaches the minimum level", async () => {
        const { node, endpoint, moveToLevel } = await setupHardwareLight(128);

        await moveToLevel(1);
        await MockTime.advance(Millis(3000));
        await endpoint.set({ levelControl: { currentLevel: 1 } });

        expect(endpoint.state.onOff.onOff).equals(true);

        await node.close();
    });

    it("sends no step and reads a remaining time of 0 while a $Changed observer of the feedback write of the target runs", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(500));
        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let committed = false;
        endpoint.events.levelControl.currentLevel$Changed.on(() => {
            committed = true;
            return held;
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !committed; i++) {
            await MockTime.yield();
        }
        expect(committed).equals(true);
        const sentBefore = HardwareTransitions.sent.length;
        await MockTime.advance(Millis(300));

        expect(HardwareTransitions.sent.slice(sentBefore)).deep.equals([]);
        expect(endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.remainingTime).equals(0);

        release();
        await feedback;
        expect(transitionOf()).equals(undefined);

        await node.close();
    });

    it("keeps a transition that a command starts while a $Changed observer of the feedback write of the target runs", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await setupHardwareLight();

        await moveToLevel(128);
        await MockTime.advance(Millis(500));
        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let committed = false;
        endpoint.events.levelControl.currentLevel$Changed.on(() => {
            committed = true;
            return held;
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !committed; i++) {
            await MockTime.yield();
        }
        expect(committed).equals(true);

        await moveToLevel(200);
        release();
        await feedback;

        expect(transitionOf()?.configuration.targetValue).equals(200);

        await node.close();
    });

    it("fails a feedback write where the coupling of the level fails", async () => {
        class CouplingFailed extends MatterError {}

        class FailingCouplingServer extends HardwareLevelControlServer {
            override couple(withOnOff: boolean, options?: LevelControl.Options, targetLevel?: number) {
                if (this.state.currentLevel === 50) {
                    throw new CouplingFailed("coupled state refused the level");
                }
                return super.couple(withOnOff, options, targetLevel);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(FailingCouplingServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level: 128,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await expect(endpoint.set({ levelControl: { currentLevel: 50 } })).rejectedWith(CouplingFailed);
        expect(endpoint.state.levelControl.currentLevel).equals(1);

        await node.close();
    });

    it("keeps the target that feedback wrote while an earlier observer holds the change notification", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let holding = false;
        endpoint.events.levelControl.currentLevel$Changed.on(level => {
            if (level === 128) {
                holding = true;
                return held;
            }
        });
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level: 128,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(500));

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !holding; i++) {
            await MockTime.yield();
        }
        expect(holding).equals(true);
        await MockTime.advance(Millis(300));

        expect(endpoint.state.levelControl.currentLevel).equals(128);
        expect(endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.remainingTime).equals(0);

        release();
        await feedback;
        expect(endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel")).equals(
            undefined,
        );
        expect(endpoint.state.levelControl.currentLevel).equals(128);

        await node.close();
    });

    it("ends a transition that a command to the same target starts while feedback of the target is pending", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        const moveTo128 = () =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                    level: 128,
                    transitionTime: 20,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });
        await moveTo128();
        await MockTime.advance(Millis(500));

        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let pending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 128 && !pending) {
                pending = true;
                return held;
            }
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !pending; i++) {
            await MockTime.yield();
        }
        expect(pending).equals(true);
        await moveTo128();
        release();
        await feedback;
        await MockTime.advance(Millis(300));

        expect(endpoint.state.levelControl.currentLevel).equals(128);
        expect(endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel")).equals(
            undefined,
        );

        await node.close();
    });

    it("steps a transition that a command to another target starts while a $Changed observer of the feedback write of the old target runs", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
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
        await moveToLevel(128);
        await MockTime.advance(Millis(500));

        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let holding = false;
        endpoint.events.levelControl.currentLevel$Changed.on(level => {
            if (level === 128 && !holding) {
                holding = true;
                return held;
            }
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !holding; i++) {
            await MockTime.yield();
        }
        expect(holding).equals(true);
        await moveToLevel(200);
        await MockTime.advance(Millis(300));

        expect(endpoint.state.levelControl.currentLevel).greaterThan(128);
        expect(endpoint.state.levelControl.remainingTime).greaterThan(0);

        release();
        await feedback;

        await node.close();
    });

    it("ends a transition that a command starts to the value of a pending feedback write of another target", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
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
        await moveToLevel(100);
        await MockTime.advance(Millis(500));

        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let pending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 128 && !pending) {
                pending = true;
                return held;
            }
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !pending; i++) {
            await MockTime.yield();
        }
        expect(pending).equals(true);
        await moveToLevel(128);
        release();
        await feedback;

        expect(endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel")).equals(
            undefined,
        );
        await MockTime.advance(Millis(300));
        expect(endpoint.state.levelControl.currentLevel).equals(128);

        await node.close();
    });

    it("reports the remaining time of a command to the target of a pending feedback write that then fails", async () => {
        class WriteFailed extends MatterError {}

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        const moveTo128 = (transitionTime: number) =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                    level: 128,
                    transitionTime,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });
        const remainingTimeReports = new Array<number>();
        endpoint.events.levelControl.remainingTime$Changed.on(value => void remainingTimeReports.push(value));
        await moveTo128(8);
        await MockTime.advance(Millis(200));

        let refuse = () => {};
        const refused = new Promise<void>((_resolve, reject) => (refuse = () => reject(new WriteFailed("refused"))));
        let pending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 128 && !pending) {
                pending = true;
                return refused;
            }
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !pending; i++) {
            await MockTime.yield();
        }
        expect(pending).equals(true);
        const command = moveTo128(20);
        for (let i = 0; i < 100; i++) {
            await MockTime.yield();
        }
        refuse();
        await expect(feedback).rejectedWith(WriteFailed);
        await command;

        expect(remainingTimeReports).length(1);
        expect(remainingTimeReports[0]).greaterThan(10);

        await node.close();
    });

    it("keeps the steps stopped while a second feedback of the target is pending after the first concludes", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level: 128,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(500));

        let releaseFirst = () => {};
        const firstHeld = new Promise<void>(resolve => (releaseFirst = resolve));
        let releaseSecondNotification = () => {};
        const secondNotificationHeld = new Promise<void>(resolve => (releaseSecondNotification = resolve));
        let firstHolding = false;
        let secondHolding = false;
        endpoint.events.levelControl.currentLevel$Changed.on(level => {
            if (level !== 128) {
                return;
            }
            if (!firstHolding) {
                firstHolding = true;
                return firstHeld;
            }
            if (!secondHolding) {
                secondHolding = true;
                return secondNotificationHeld;
            }
        });
        const first = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !firstHolding; i++) {
            await MockTime.yield();
        }
        expect(firstHolding).equals(true);

        await endpoint.set({ levelControl: { currentLevel: 127 } });

        let releaseSecond = () => {};
        const secondHeld = new Promise<void>(resolve => (releaseSecond = resolve));
        let secondPending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 128 && !secondPending) {
                secondPending = true;
                return secondHeld;
            }
        });
        const second = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !secondPending; i++) {
            await MockTime.yield();
        }
        expect(secondPending).equals(true);

        releaseFirst();
        await first;
        releaseSecond();
        for (let i = 0; i < 100 && !secondHolding; i++) {
            await MockTime.yield();
        }
        expect(secondHolding).equals(true);
        await MockTime.advance(Millis(300));

        expect(endpoint.state.levelControl.currentLevel).equals(128);

        releaseSecondNotification();
        await second;
        expect(endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel")).equals(
            undefined,
        );

        await node.close();
    });

    it("ends a transition that a command starts while a feedback write of its target is pending and no transition ran", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        const remainingTimeReports = new Array<number>();
        endpoint.events.levelControl.remainingTime$Changed.on(value => void remainingTimeReports.push(value));

        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let pending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 128 && !pending) {
                pending = true;
                return held;
            }
        });
        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !pending; i++) {
            await MockTime.yield();
        }
        expect(pending).equals(true);
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level: 128,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        release();
        await feedback;

        const transitionOf = () =>
            endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel");
        for (let i = 0; i < 30 && transitionOf() !== undefined; i++) {
            await MockTime.advance(Millis(100));
        }

        expect(transitionOf()).equals(undefined);
        expect(endpoint.state.levelControl.currentLevel).equals(128);
        expect(remainingTimeReports).deep.equals([20, 0]);

        await node.close();
    });

    it("steps on after a feedback write of the target fails", async () => {
        class WriteFailed extends MatterError {}

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                level: 128,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(500));

        let refuse = () => {};
        const refused = new Promise<void>((_resolve, reject) => (refuse = () => reject(new WriteFailed("refused"))));
        let pending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 128) {
                pending = true;
                return refused;
            }
        });

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !pending; i++) {
            await MockTime.yield();
        }
        expect(pending).equals(true);
        await MockTime.advance(Millis(300));
        refuse();
        await expect(feedback).rejectedWith(WriteFailed);

        const levelAtFailure = endpoint.state.levelControl.currentLevel ?? 0;
        for (let i = 0; i < 20 && endpoint.state.levelControl.currentLevel === levelAtFailure; i++) {
            await MockTime.advance(Millis(100));
        }

        expect(endpoint.state.levelControl.currentLevel).greaterThan(levelAtFailure);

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

describe("LevelControl with commands faster than the step interval", () => {
    before(MockTime.enable);

    async function rapidLight(currentLevel: number) {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel },
        });
        const moveToLevel = (level: number, transitionTime: number) =>
            node.online({ command: true }, agent =>
                endpoint.agentFor(agent.context).levelControl.moveToLevel({
                    level,
                    transitionTime,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        const repeat = async (level: number, transitionTime: number, times: number) => {
            for (let i = 0; i < times; i++) {
                await moveToLevel(level, transitionTime);
                await MockTime.advance(Millis(50));
                // A step commits on a host macrotask, which a real gap of 50 ms between commands always contains
                await MockTime.macrotask;
            }
        };
        return { node, endpoint, moveToLevel, repeat };
    }

    it("steps the level while MoveToLevel repeats every 50 ms", async () => {
        const { node, endpoint, moveToLevel, repeat } = await rapidLight(1);

        await repeat(254, 10, 10);

        expect(endpoint.state.levelControl.currentLevel).greaterThan(40);

        await moveToLevel(254, 0);

        expect(endpoint.state.levelControl.currentLevel).equals(254);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);

        await node.close();
    });

    it("couples once per timer step", async () => {
        class CountingLevelControlServer extends LevelControlServer.with(
            LevelControl.Feature.Lighting,
            LevelControl.Feature.OnOff,
        ) {
            static couplings = 0;

            override couple(withOnOff: boolean, options?: LevelControl.Options, targetLevel?: number) {
                CountingLevelControlServer.couplings++;
                return super.couple(withOnOff, options, targetLevel);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(CountingLevelControlServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        let steps = 0;
        endpoint.events.levelControl.currentLevel$Changed.on(() => void steps++);

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                level: 254,
                transitionTime: 10,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        for (let i = 0; i < 20; i++) {
            await MockTime.advance(Millis(100));
            await MockTime.macrotask;
        }

        expect(endpoint.state.levelControl.currentLevel).equals(254);
        expect(steps).greaterThan(5);
        // One at the command and one for each step
        expect(CountingLevelControlServer.couplings).equals(steps + 1);

        await node.close();
    });

    it("stops the step timer where a command that replaces a transition fails", async () => {
        class LevelRefused extends MatterError {}

        class RefusingTransitions<B extends Behavior> extends Transitions<B> {
            protected override transitionImmediately(owner: B, name: Transitions.PropertyOf<B>, targetValue: number) {
                if (targetValue === 42) {
                    throw new LevelRefused("hardware refused the level");
                }
                return super.transitionImmediately(owner, name, targetValue);
            }
        }

        class RefusingLevelControlServer extends LevelControlServer.with(
            LevelControl.Feature.Lighting,
            LevelControl.Feature.OnOff,
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new RefusingTransitions(this.endpoint, config);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(RefusingLevelControlServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 1 },
        });
        const moveToLevel = (level: number, transitionTime: number) =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                    level,
                    transitionTime,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });

        await moveToLevel(200, 20);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(1);

        await expect(moveToLevel(42, 0)).rejectedWith(LevelRefused);

        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);

        await node.close();
    });

    it("drops a transition whose gradual start fails", async () => {
        class GradualRefused extends MatterError {}

        class RefusingTransitions<B extends Behavior> extends Transitions<B> {
            protected override transitionGradually(state: Transitions.PropertyState<B>) {
                if (state.configuration.targetValue === 42) {
                    throw new GradualRefused("hardware refused the transition");
                }
                super.transitionGradually(state);
            }
        }

        class RefusingLevelControlServer extends LevelControlServer.with(
            LevelControl.Feature.Lighting,
            LevelControl.Feature.OnOff,
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new RefusingTransitions(this.endpoint, config);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(RefusingLevelControlServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 100 },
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

        const remainingTimeReports = new Array<number | null>();
        endpoint.events.levelControl.remainingTime$Changed.online.on(value => void remainingTimeReports.push(value));

        await moveToLevel(200);
        await expect(moveToLevel(42)).rejectedWith(GradualRefused);
        expect(remainingTimeReports).deep.equals([20, 0]);
        for (let i = 0; i < 30; i++) {
            await MockTime.advance(Millis(100));
            await MockTime.macrotask;
        }

        expect(endpoint.state.levelControl.currentLevel).equals(100);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);

        await node.close();
    });

    it("stops the step timer where the first gradual start fails after it started the timer", async () => {
        class GradualRefused extends MatterError {}

        class RefusingTransitions<B extends Behavior> extends Transitions<B> {
            protected override transitionGradually(state: Transitions.PropertyState<B>) {
                super.transitionGradually(state);
                throw new GradualRefused("hardware refused the transition");
            }
        }

        class RefusingLevelControlServer extends LevelControlServer.with(
            LevelControl.Feature.Lighting,
            LevelControl.Feature.OnOff,
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new RefusingTransitions(this.endpoint, config);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(RefusingLevelControlServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 100 },
        });

        await expect(
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                    level: 200,
                    transitionTime: 20,
                    optionsMask: {},
                    optionsOverride: {},
                });
            }),
        ).rejectedWith(GradualRefused);

        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);
        expect(endpoint.state.levelControl.currentLevel).equals(100);

        await node.close();
    });
});

/** Runs a transition to level 200 natively and passes every other one to the default timer. */
class NativeTo200Transitions<B extends Behavior> extends Transitions<B> {
    protected override transitionGradually(state: Transitions.PropertyState<B>) {
        if (state.configuration.targetValue !== 200) {
            super.transitionGradually(state);
        }
    }
}

/** Steps a device itself instead of with the default step. */
class SkippingTransitions<B extends Behavior> extends Transitions<B> {
    protected override async step() {}
}

/** Runs the default step on odd ticks only. */
class OddTickTransitions<B extends Behavior> extends Transitions<B> {
    #ticks = 0;

    protected override async step(behavior: B) {
        if (this.#ticks++ % 2 === 0) {
            await super.step(behavior);
        }
    }
}

/** Adds to the default start of a gradual transition. */
class ExtendedStartTransitions<B extends Behavior> extends Transitions<B> {
    protected override transitionGradually(attr: Transitions.PropertyState<B>) {
        super.transitionGradually(attr);
    }
}

/** Adds to the default step. */
class ExtendedStepTransitions<B extends Behavior> extends Transitions<B> {
    protected override async step(behavior: B) {
        await super.step(behavior);
    }
}

/** Writes the target value of a level transition at its first step, as hardware that moves at once would report it. */
class JumpingTransitions<B extends Behavior> extends Transitions<B> {
    protected override applyUpdates(behavior: B, changes: Partial<Transitions.StateOf<B>>) {
        return super.applyUpdates(behavior, { ...changes, currentLevel: 200 });
    }
}

/** Holds each step after its writes until {@link HeldStepTransitions.held} resolves. */
class HeldStepTransitions<B extends Behavior> extends Transitions<B> {
    static held?: Promise<void>;

    protected override async applyUpdates(behavior: B, changes: Partial<Transitions.StateOf<B>>) {
        const applied = await super.applyUpdates(behavior, changes);
        await HeldStepTransitions.held;
        return applied;
    }
}

/** Runs transitions natively: matter.js tracks them, but no timer steps the state. */
class NativeTransitions<B extends Behavior> extends Transitions<B> {
    protected override transitionGradually() {}
}

describe("LevelControl continuing a replaced transition", () => {
    before(MockTime.enable);

    async function light(currentLevel: number, transitions: typeof Transitions = Transitions) {
        MockTime.reset();
        HardwareTransitions.sent = [];

        class TestLevelControlServer extends LevelControlServer.with(
            LevelControl.Feature.Lighting,
            LevelControl.Feature.OnOff,
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new transitions(this.endpoint, config);
            }
        }

        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(TestLevelControlServer), {
            onOff: { onOff: true },
            levelControl: { managedTransitionTimeHandling: true, currentLevel },
        });
        const command = (actor: (levelControl: TestLevelControlServer) => MaybePromise) =>
            node.online({ command: true }, agent => actor(endpoint.agentFor(agent.context).levelControl));
        const options = { optionsMask: {}, optionsOverride: {} };

        return {
            node,
            endpoint,
            moveToLevel: (level: number, transitionTime: number) =>
                command(levelControl => levelControl.moveToLevel({ level, transitionTime, ...options })),
            move: (rate: number, moveMode = LevelControl.MoveMode.Up) =>
                command(levelControl => levelControl.move({ moveMode, rate, ...options })),
            step: (stepSize: number, transitionTime: number) =>
                command(levelControl =>
                    levelControl.step({ stepMode: LevelControl.StepMode.Up, stepSize, transitionTime, ...options }),
                ),
            transitionOf: () =>
                endpoint.behaviors.internalsOf(LevelControlBaseServer).transitions?.stateOf("currentLevel"),
        };
    }

    const pass = (ms: number) => MockTime.resolve(MockTime.advance(Millis(ms)), { macrotasks: true });

    for (const transitions of [Transitions, ExtendedStepTransitions, ExtendedStartTransitions]) {
        it(`moves the level where MoveToLevel to a level two steps away repeats every 50 ms with ${transitions.name}`, async () => {
            const { node, endpoint, moveToLevel, transitionOf } = await light(128, transitions);

            for (let i = 0; i < 20; i++) {
                await moveToLevel(130, 10);
                await advance(50);
            }

            expect(endpoint.state.levelControl.currentLevel).equals(129);

            await advance(1000);

            expect(endpoint.state.levelControl.currentLevel).equals(130);
            expect(transitionOf()).equals(undefined);

            await node.close();
        });
    }

    for (const { from, to, transitionTime } of [
        { from: 128, to: 129, transitionTime: 10 },
        { from: 128, to: 130, transitionTime: 30 },
        { from: 130, to: 128, transitionTime: 30 },
    ]) {
        it(`moves the level from ${from} to ${to} where MoveToLevel over ${transitionTime / 10} s repeats 1 ms before each timer step`, async () => {
            const { node, endpoint, moveToLevel } = await light(from);

            await moveToLevel(to, transitionTime);
            await pass(99);
            for (let i = 0; i < 50 && endpoint.state.levelControl.currentLevel !== to; i++) {
                await moveToLevel(to, transitionTime);
                await pass(1);
                await pass(99);
            }

            expect(endpoint.state.levelControl.currentLevel).equals(to);

            await node.close();
        });
    }

    it("moves the level where Step by 1 over 1 s repeats every 50 ms", async () => {
        const { node, endpoint, step } = await light(128);

        for (let i = 0; i < 20; i++) {
            await step(1, 10);
            await advance(50);
        }

        expect(endpoint.state.levelControl.currentLevel).equals(129);

        await node.close();
    });

    it("computes the rate of MoveToLevel from the position of a replaced Move at its last step", async () => {
        const { node, endpoint, move, moveToLevel, transitionOf } = await light(1);

        await move(100);
        await advance(150);
        expect(endpoint.state.levelControl.currentLevel).equals(11);
        const stepAt = transitionOf()?.prevStepAt;

        await moveToLevel(100, 10);

        expect(transitionOf()?.currentValue).equals(11);
        expect(transitionOf()?.prevStepAt).equals(stepAt);
        expect(transitionOf()?.changePerMs).closeTo((100 - 11) / 1000, 1e-9);

        // The transition time counts from the last step, 50 ms before the command
        await advance(940);
        expect(endpoint.state.levelControl.currentLevel).lessThan(100);
        await advance(20);
        expect(endpoint.state.levelControl.currentLevel).equals(100);
        expect(transitionOf()).equals(undefined);

        await node.close();
    });

    it("starts each of several commands between two steps from the position of the last step", async () => {
        const { node, endpoint, move, moveToLevel, transitionOf } = await light(1);

        await move(100);
        await advance(150);
        expect(endpoint.state.levelControl.currentLevel).equals(11);
        const stepAt = transitionOf()?.prevStepAt;

        for (let i = 0; i < 20; i++) {
            await moveToLevel(200, 10);
            await pass(1);
        }

        expect(transitionOf()?.currentValue).equals(11);
        expect(transitionOf()?.prevStepAt).equals(stepAt);
        expect(transitionOf()?.changePerMs).closeTo((200 - 11) / 1000, 1e-9);

        await node.close();
    });

    it("steps at once where a replacing transition is due before the next tick", async () => {
        const { node, endpoint, moveToLevel } = await light(100);
        await endpoint.set({ levelControl: { transitionStepInterval: Millis(1000) } });

        await moveToLevel(200, 100);
        await advance(1250);
        expect(endpoint.state.levelControl.currentLevel).equals(110);

        await moveToLevel(111, 1);
        await advance(10);

        expect(endpoint.state.levelControl.currentLevel).equals(111);

        await node.close();
    });

    it("does not step a native transition that replaces one the timer steps", async () => {
        const { node, endpoint, moveToLevel } = await light(100, NativeTo200Transitions);

        await moveToLevel(150, 20);
        await advance(150);
        const level = endpoint.state.levelControl.currentLevel;
        expect(level).greaterThan(100);

        await moveToLevel(200, 20);
        await advance(1000);

        expect(endpoint.state.levelControl.currentLevel).equals(level);
        expect(MockTime.timerCountFor(TRANSITION_TIMER)).equals(0);

        await node.close();
    });

    it("counts the remaining time of a replacing transition from the last step", async () => {
        const { node, endpoint, moveToLevel } = await light(1);

        await moveToLevel(201, 200);
        await advance(1080);
        expect(endpoint.state.levelControl.currentLevel).equals(11);

        // 90 levels in 10 s, counted from the step at 1000 ms
        await moveToLevel(101, 100);

        expect(endpoint.state.levelControl.remainingTime).equals(99);

        await node.close();
    });

    it("computes the rate of MoveToLevel from a fractional position", async () => {
        const { node, endpoint, move, moveToLevel, transitionOf } = await light(100);

        await move(4);
        await advance(150);
        expect(endpoint.state.levelControl.currentLevel).equals(100);
        expect(transitionOf()?.currentValue).closeTo(100.4, 1e-9);

        await moveToLevel(110, 10);

        expect(transitionOf()?.changePerMs).closeTo((110 - 100.4) / 1000, 1e-9);

        await node.close();
    });

    it("continues a replaced transition with Move", async () => {
        const { node, endpoint, move, moveToLevel, transitionOf } = await light(100);

        await moveToLevel(200, 10);
        await advance(150);
        expect(endpoint.state.levelControl.currentLevel).equals(110);
        const stepAt = transitionOf()?.prevStepAt;

        await move(50, LevelControl.MoveMode.Down);

        expect(transitionOf()?.currentValue).equals(110);
        expect(transitionOf()?.prevStepAt).equals(stepAt);

        await node.close();
    });

    it("continues a replaced transition with Step to a level relative to the state", async () => {
        const { node, endpoint, moveToLevel, step, transitionOf } = await light(1);

        await moveToLevel(128, 20);
        await advance(150);
        const position = transitionOf()?.currentValue ?? NaN;
        expect(Number.isInteger(position)).equals(false);
        const stepAt = transitionOf()?.prevStepAt;

        await step(10, 10);

        expect(transitionOf()?.currentValue).equals(position);
        expect(transitionOf()?.prevStepAt).equals(stepAt);
        const target = endpoint.state.levelControl.currentLevel! + 10;
        expect(transitionOf()?.configuration.targetValue).equals(target);
        expect(transitionOf()?.changePerMs).closeTo((target - position) / 1000, 1e-9);

        await node.close();
    });

    it("does not start Move Up from a position that shows the maximum level", async () => {
        const { node, endpoint, move, moveToLevel, transitionOf } = await light(250);

        await moveToLevel(254, 10);
        await advance(950);
        expect(transitionOf()?.currentValue).closeTo(253.6, 1e-9);
        expect(endpoint.state.levelControl.currentLevel).equals(254);

        await move(50);

        expect(transitionOf()).equals(undefined);

        await node.close();
    });

    it("starts from a level written from outside the transition", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(100);

        await moveToLevel(200, 20);
        await advance(500);
        await endpoint.set({ levelControl: { currentLevel: 50 } });
        await moveToLevel(60, 10);

        expect(transitionOf()?.currentValue).equals(50);
        expect(transitionOf()?.prevStepAt).equals(Time.nowUs);
        expect(transitionOf()?.changePerMs).closeTo(10 / 1000, 1e-9);

        await node.close();
    });

    it("moves only toward a target between the level a client sees and the speed of a replaced Move", async () => {
        const { node, endpoint, move, moveToLevel } = await light(1);
        const levels = new Array<number | null>();

        await move(100);
        await advance(150);
        expect(endpoint.state.levelControl.currentLevel).equals(11);
        endpoint.events.levelControl.currentLevel$Changed.on(level => void levels.push(level));

        await moveToLevel(13, 10);
        await advance(1010);

        expect(levels).deep.equals([12, 13]);

        await node.close();
    });

    for (const elapsed of [50, 500]) {
        it(`starts from the state where the timer steps are overridden without the default step, ${elapsed} ms in`, async () => {
            const { node, move, moveToLevel, transitionOf } = await light(100, SkippingTransitions);

            await moveToLevel(200, 20);
            await advance(elapsed);
            await move(100);

            expect(transitionOf()?.currentValue).equals(100);

            await node.close();
        });
    }

    it("counts the time from the command where the last tick skipped the default step", async () => {
        const { node, endpoint, move, moveToLevel } = await light(100, OddTickTransitions);

        await moveToLevel(200, 20);
        await advance(250);
        expect(endpoint.state.levelControl.currentLevel).equals(105);
        await move(100);
        await advance(50);

        expect(endpoint.state.levelControl.currentLevel).equals(110);

        await node.close();
    });

    it("starts from the state where the device runs the transition natively", async () => {
        const { node, moveToLevel, transitionOf } = await light(100, NativeTransitions);

        await moveToLevel(200, 20);
        await advance(500);
        await moveToLevel(150, 10);

        expect(transitionOf()?.currentValue).equals(100);
        expect(transitionOf()?.prevStepAt).equals(Time.nowUs);

        await node.close();
    });

    for (const previous of [false, true]) {
        it(`ends a native transition that starts while a feedback write of its target is pending ${previous ? "after an earlier one ended" : "as the first one"}`, async () => {
            const { node, endpoint, moveToLevel, transitionOf } = await light(100, NativeTransitions);
            if (previous) {
                await moveToLevel(150, 10);
                await endpoint.set({ levelControl: { currentLevel: 150 } });
                expect(transitionOf()).equals(undefined);
            }
            const remainingTimeReports = new Array<number>();
            endpoint.events.levelControl.remainingTime$Changed.on(value => void remainingTimeReports.push(value));

            let release = () => {};
            const held = new Promise<void>(resolve => (release = resolve));
            let pending = false;
            endpoint.events.levelControl.currentLevel$Changing.on(level => {
                if (level === 128 && !pending) {
                    pending = true;
                    return held;
                }
            });
            const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
            for (let i = 0; i < 100 && !pending; i++) {
                await MockTime.yield();
            }
            expect(pending).equals(true);

            await moveToLevel(128, 20);
            expect(transitionOf()).not.equals(undefined);
            release();
            await feedback;

            expect(transitionOf()).equals(undefined);
            expect(remainingTimeReports).deep.equals([20, 0]);

            await node.close();
        });
    }

    it("keeps a native transition to the value of a feedback write that a later write replaced before its notification", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(100, NativeTransitions);

        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let notified = false;
        endpoint.events.levelControl.currentLevel$Changed.on(level => {
            if (level === 128 && !notified) {
                notified = true;
                return held;
            }
        });
        await moveToLevel(150, 10);
        await endpoint.set({ levelControl: { currentLevel: 150 } });
        expect(transitionOf()).equals(undefined);

        const feedback = endpoint.set({ levelControl: { currentLevel: 128 } });
        for (let i = 0; i < 100 && !notified; i++) {
            await MockTime.yield();
        }
        expect(notified).equals(true);
        await endpoint.set({ levelControl: { currentLevel: 100 } });

        await moveToLevel(128, 20);
        release();
        await feedback;

        expect(transitionOf()?.configuration.targetValue).equals(128);

        await node.close();
    });

    it("ends a transition at the next tick where a step override wrote its target value early", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(100, JumpingTransitions);

        await moveToLevel(200, 20);
        await advance(250);

        expect(endpoint.state.levelControl.currentLevel).equals(200);
        expect(transitionOf()).equals(undefined);

        await node.close();
    });

    it("keeps a native transition that starts while a feedback write of another value is pending", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(100, NativeTransitions);

        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let pending = false;
        endpoint.events.levelControl.currentLevel$Changing.on(level => {
            if (level === 120 && !pending) {
                pending = true;
                return held;
            }
        });
        const feedback = endpoint.set({ levelControl: { currentLevel: 120 } });
        for (let i = 0; i < 100 && !pending; i++) {
            await MockTime.yield();
        }
        expect(pending).equals(true);

        await moveToLevel(128, 20);
        release();
        await feedback;

        expect(transitionOf()?.configuration.targetValue).equals(128);

        await node.close();
    });

    it("takes over at most one step interval from a replaced transition whose ticks fell behind", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(100, HeldStepTransitions);
        let release = () => {};
        try {
            await moveToLevel(200, 1000);
            await advance(150);

            HeldStepTransitions.held = new Promise<void>(resolve => (release = resolve));
            await advance(100);
            const stepAt = transitionOf()?.prevStepAt ?? 0;
            await advance(1000);
            expect(transitionOf()?.prevStepAt).equals(stepAt);
            await moveToLevel(105, 5);
            HeldStepTransitions.held = undefined;
            release();
            await advance(100);

            expect(endpoint.state.levelControl.currentLevel).equals(102);
        } finally {
            HeldStepTransitions.held = undefined;
            release();
        }

        await node.close();
    });

    for (const offset of [-10_000, 10_000]) {
        it(`keeps a transition moving at its rate where the wall clock steps by ${offset} ms`, async () => {
            const { node, endpoint, moveToLevel } = await light(100);

            await moveToLevel(200, 100);
            await advance(150);
            expect(endpoint.state.levelControl.currentLevel).equals(101);

            MockTime.stepWallClock(offset);
            await advance(100);

            expect(endpoint.state.levelControl.currentLevel).equals(102);

            await node.close();
        });
    }

    it("continues a transition whose hardware feedback shows the position of the last step", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(1, HardwareTransitions);

        await moveToLevel(128, 20);
        await advance(500);
        const position = transitionOf()?.currentValue ?? NaN;
        expect(Number.isInteger(position)).equals(false);
        const stepAt = transitionOf()?.prevStepAt;

        await endpoint.set({ levelControl: { currentLevel: Math.round(position) } });
        await moveToLevel(200, 20);

        expect(transitionOf()?.currentValue).equals(position);
        expect(transitionOf()?.prevStepAt).equals(stepAt);

        await node.close();
    });

    it("starts from the state now where the replaced transition waits for hardware feedback", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(1, HardwareTransitions);

        await moveToLevel(128, 20);
        await advance(2100);
        expect(transitionOf()?.awaitingFeedback).equals(true);

        await node.online({ command: true }, async agent => {
            const { levelControl } = endpoint.agentFor(agent.context);
            levelControl.state.currentLevel = 128;
            await levelControl.moveToLevel({ level: 200, transitionTime: 20, optionsMask: {}, optionsOverride: {} });
        });

        expect(transitionOf()?.currentValue).equals(128);
        expect(transitionOf()?.prevStepAt).equals(Time.nowUs);

        await node.close();
    });

    it("starts from the hardware feedback now where it lags behind the steps", async () => {
        const { node, endpoint, moveToLevel, transitionOf } = await light(1, HardwareTransitions);

        await moveToLevel(128, 20);
        await advance(500);
        expect(endpoint.state.levelControl.currentLevel).equals(1);

        await moveToLevel(200, 20);

        expect(transitionOf()?.currentValue).equals(1);
        expect(transitionOf()?.prevStepAt).equals(Time.nowUs);

        await node.close();
    });
});

async function setupHardwareLight(currentLevel = 1) {
    MockTime.reset();
    HardwareTransitions.sent = [];

    const node = await MockServerNode.createOnline(undefined, { device: undefined });
    const endpoint = await node.add(DimmableLightDevice.with(HardwareLevelControlServer), {
        onOff: { onOff: true },
        levelControl: { managedTransitionTimeHandling: true, currentLevel },
    });

    const remainingTimeReports = new Array<number>();
    endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
        remainingTimeReports.push(value);
    });

    const moveToLevel = (level: number, withOnOff = false) =>
        node.online({ command: true }, async agent => {
            const { levelControl } = endpoint.agentFor(agent.context);
            const request = { level, transitionTime: 20, optionsMask: {}, optionsOverride: {} };
            await (withOnOff ? levelControl.moveToLevelWithOnOff(request) : levelControl.moveToLevel(request));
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

    it("reports the end of a transition that MoveToLevelWithOnOff replaces while the device is off", async () => {
        const { node, endpoint } = await transitioningWhileOff(100);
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

describe("LevelControl coupling of the On/Off cluster", () => {
    before(MockTime.enable);

    async function light(onOff: { onOff: boolean; onTime?: number }, onLevel: number | null = null) {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff,
            levelControl: { managedTransitionTimeHandling: true, currentLevel: 10, onLevel },
        });

        const moveToLevelWithOnOff = (level: number, transitionTime = 0) =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                    level,
                    transitionTime,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });

        const onOffCommand = (command: "off" | "offWithEffect") =>
            node.online({ command: true }, async agent => {
                const onOff = endpoint.agentFor(agent.context).onOff;
                if (command === "off") {
                    await onOff.off();
                } else {
                    await onOff.offWithEffect({
                        effectIdentifier: OnOff.EffectIdentifier.DelayedAllOff,
                        effectVariant: 0,
                    });
                }
            });

        return { node, endpoint, moveToLevelWithOnOff, onOffCommand };
    }

    it("stays off after an Off command during a MoveToLevelWithOnOff transition", async () => {
        const { node, endpoint, moveToLevelWithOnOff, onOffCommand } = await light({ onOff: true });

        await moveToLevelWithOnOff(200, 100);
        await MockTime.advance(Millis(2000));
        await onOffCommand("off");
        await MockTime.advance(Millis(2000));

        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("stops a running transition on an Off command", async () => {
        const { node, endpoint, moveToLevelWithOnOff, onOffCommand } = await light({ onOff: true });

        await moveToLevelWithOnOff(200, 100);
        await MockTime.advance(Millis(2000));
        await onOffCommand("off");
        await MockTime.yield();
        const levelAtOff = endpoint.state.levelControl.currentLevel;
        await MockTime.advance(Millis(2000));

        expect(levelAtOff).greaterThan(10);
        expect(endpoint.state.levelControl.currentLevel).equals(levelAtOff);
        expect(endpoint.state.levelControl.remainingTime).equals(0);

        await node.close();
    });

    it("reports a remaining time of zero when an Off command stops a running transition", async () => {
        const { node, endpoint, moveToLevelWithOnOff, onOffCommand } = await light({ onOff: true });
        const reports = new Array<number>();
        endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
            reports.push(value);
        });

        await moveToLevelWithOnOff(200, 100);
        await MockTime.advance(Millis(2000));
        await onOffCommand("off");
        await MockTime.yield();

        expect(reports).deep.equals([100, 0]);

        await node.close();
    });

    it("reports the remaining time of a transition that starts in the transaction that stopped the last one", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await light({ onOff: true });
        const reports = new Array<number>();
        endpoint.events.levelControl.remainingTime$Changed.online.on(value => {
            reports.push(value);
        });

        await moveToLevelWithOnOff(200, 100);
        await MockTime.advance(Millis(8000));
        await node.online({ command: true }, async agent => {
            const levelControl = endpoint.agentFor(agent.context).levelControl;
            await levelControl.stop({ optionsMask: {}, optionsOverride: {} });
            await levelControl.moveToLevel({ level: 50, transitionTime: 20, optionsMask: {}, optionsOverride: {} });
        });
        await MockTime.yield();

        expect(reports).deep.equals([100, 20]);

        await node.close();
    });

    it("does not apply OnLevel when MoveToLevelWithOnOff turns the device on", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await light({ onOff: false }, 150);

        await moveToLevelWithOnOff(100, 100);
        expect(endpoint.state.levelControl.currentLevel).equals(10);
        await MockTime.advance(Millis(1000));

        expect(endpoint.state.onOff.onOff).equals(true);
        expect(endpoint.state.levelControl.currentLevel).within(11, 30);

        await node.close();
    });

    it("calls a handleOnOffChange override only for OnOff changes that no level command made", async () => {
        const changes = new Array<boolean>();
        class RecordingLevelControlServer extends DimmableLightDevice.requirements.LevelControlServer {
            override handleOnOffChange(onOff: boolean) {
                changes.push(onOff);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(RecordingLevelControlServer), {
            onOff: { onOff: false },
            levelControl: { currentLevel: 10 },
        });
        const moveToLevelWithOnOff = (level: number) =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                    level,
                    transitionTime: 0,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });

        await moveToLevelWithOnOff(100);
        await moveToLevelWithOnOff(1);
        expect(endpoint.state.onOff.onOff).equals(false);
        expect(changes).deep.equals([]);

        await endpoint.set({ onOff: { onOff: true } });
        await endpoint.set({ onOff: { onOff: false } });
        expect(changes).deep.equals([true, false]);

        await node.close();
    });

    it("does not stop a transition whose last step turns the device off", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await light({ onOff: true });
        await endpoint.set({ levelControl: { currentLevel: 100 } });

        await moveToLevelWithOnOff(1, 20);
        await MockTime.advance(Millis(1000));
        expect(endpoint.state.onOff.onOff).equals(true);
        await MockTime.advance(Millis(1500));

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.onOff.onOff).equals(false);
        expect(endpoint.state.levelControl.remainingTime).equals(0);

        await node.close();
    });

    it("sets GlobalSceneControl when MoveToLevelWithOnOff turns the device on", async () => {
        const { node, endpoint, moveToLevelWithOnOff, onOffCommand } = await light({ onOff: true });
        await onOffCommand("offWithEffect");
        expect(endpoint.state.onOff.globalSceneControl).equals(false);

        await moveToLevelWithOnOff(128);

        expect(endpoint.state.onOff.onOff).equals(true);
        expect(endpoint.state.onOff.globalSceneControl).equals(true);

        await node.close();
    });

    it("calls an off() override that leaves OnOff unchanged once", async () => {
        let offCalls = 0;
        class FeedbackOnOffServer extends DimmableLightDevice.requirements.OnOffServer {
            override off() {
                offCalls++;
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice.with(FeedbackOnOffServer), {
            onOff: { onOff: true },
            levelControl: { currentLevel: 10 },
        });
        // An observer of a pending change makes the transaction run its pre-commit phase a second time
        endpoint.events.levelControl.currentLevel$Changing.on(() => {});

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                level: 1,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(offCalls).equals(1);
        expect(endpoint.state.levelControl.currentLevel).equals(1);

        await node.close();
    });

    it("sets OnTime to 0 when MoveToLevelWithOnOff turns the device off", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await light({ onOff: true, onTime: 600 });

        await moveToLevelWithOnOff(1);

        expect(endpoint.state.onOff.onOff).equals(false);
        expect(endpoint.state.onOff.onTime).equals(0);

        await node.close();
    });
});

describe("LevelControl options without the OnOff feature", () => {
    before(MockTime.enable);

    async function speaker(onOff: boolean, onLevel: number | null = null) {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(SpeakerDevice, {
            onOff: { onOff },
            levelControl: { currentLevel: 10, options: {}, onLevel, managedTransitionTimeHandling: true },
        });

        const moveToLevel = (level: number, executeIfOff: boolean) =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevel({
                    level,
                    transitionTime: 0,
                    optionsMask: { executeIfOff },
                    optionsOverride: { executeIfOff },
                });
            });

        const moveToLevelWithOnOff = (level: number, transitionTime = 0) =>
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                    level,
                    transitionTime,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });

        return { node, endpoint, moveToLevel, moveToLevelWithOnOff };
    }

    it("ignores MoveToLevel while the On/Off cluster of the endpoint is off", async () => {
        const { node, endpoint, moveToLevel } = await speaker(false);

        await moveToLevel(100, false);

        expect(endpoint.state.levelControl.currentLevel).equals(10);

        await node.close();
    });

    it("executes MoveToLevel with an ExecuteIfOff override while the On/Off cluster of the endpoint is off", async () => {
        const { node, endpoint, moveToLevel } = await speaker(false);

        await moveToLevel(100, true);

        expect(endpoint.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    it("executes MoveToLevel while the On/Off cluster of the endpoint is on", async () => {
        const { node, endpoint, moveToLevel } = await speaker(true);

        await moveToLevel(100, false);

        expect(endpoint.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    it("ignores Move, Step and Stop while the On/Off cluster of the endpoint is off", async () => {
        const { node, endpoint, moveToLevel } = await speaker(false);
        const options = { optionsMask: {}, optionsOverride: {} };

        await moveToLevel(200, true);
        await node.online({ command: true }, async agent => {
            const { levelControl } = endpoint.agentFor(agent.context);
            await levelControl.step({
                stepMode: LevelControl.StepMode.Down,
                stepSize: 50,
                transitionTime: 0,
                ...options,
            });
            await levelControl.move({ moveMode: LevelControl.MoveMode.Down, rate: null, ...options });
        });
        expect(endpoint.state.levelControl.currentLevel).equals(200);

        await node.online({ command: true }, async agent => {
            const { levelControl } = endpoint.agentFor(agent.context);
            await levelControl.moveToLevel({
                level: 100,
                transitionTime: 100,
                optionsMask: { executeIfOff: true },
                optionsOverride: { executeIfOff: true },
            });
            await levelControl.stop(options);
        });
        await MockTime.advance(Millis(11000));
        expect(endpoint.state.levelControl.currentLevel).equals(100);

        await node.close();
    });

    it("turns the On/Off cluster on with MoveToLevelWithOnOff above the minimum level", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await speaker(false);

        await moveToLevelWithOnOff(100);

        expect(endpoint.state.levelControl.currentLevel).equals(100);
        expect(endpoint.state.onOff.onOff).equals(true);

        await node.close();
    });

    it("turns the On/Off cluster off with MoveToLevelWithOnOff to the minimum level", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await speaker(true);

        await moveToLevelWithOnOff(0);

        expect(endpoint.state.levelControl.currentLevel).equals(0);
        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("stays off and continues the transition after an Off command during MoveToLevelWithOnOff", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await speaker(true);

        await moveToLevelWithOnOff(200, 100);
        await MockTime.advance(Millis(2000));
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).onOff.off();
        });
        const levelAtOff = endpoint.state.levelControl.currentLevel;
        await MockTime.advance(Millis(2000));

        expect(endpoint.state.levelControl.currentLevel).greaterThan(levelAtOff ?? 0);
        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("does not apply OnLevel when MoveToLevelWithOnOff turns the On/Off cluster on", async () => {
        const { node, endpoint, moveToLevelWithOnOff } = await speaker(false, 50);

        await moveToLevelWithOnOff(100, 100);

        expect(endpoint.state.onOff.onOff).equals(true);
        expect(endpoint.state.levelControl.currentLevel).equals(10);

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

describe("LevelControl step, move and startup", () => {
    before(MockTime.enable);

    async function dimmableLight(
        levelControl: {
            currentLevel: number | null;
            startUpCurrentLevel?: number | null;
            onOffTransitionTime?: number;
            onLevel?: number | null;
            managedTransitionTimeHandling?: boolean;
        },
        onOff = true,
    ) {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(DimmableLightDevice, {
            onOff: { onOff },
            levelControl: { options: {}, ...levelControl },
        });
        return { node, endpoint };
    }

    function invoke(
        node: MockServerNode,
        endpoint: Endpoint<DimmableLightDevice>,
        command: (levelControl: Agent.Instance<DimmableLightDevice>["levelControl"]) => MaybePromise<void>,
    ) {
        return node.online({ command: true }, async agent => {
            await command(endpoint.agentFor(agent.context).levelControl);
        });
    }

    const stepRequest = {
        stepMode: LevelControl.StepMode.Up,
        transitionTime: 10,
        optionsMask: {},
        optionsOverride: {},
    };
    const moveRequest = { moveMode: LevelControl.MoveMode.Up, rate: 10, optionsMask: {}, optionsOverride: {} };

    for (const command of ["step", "stepWithOnOff"] as const) {
        it(`rejects StepSize 0 on ${command} with INVALID_COMMAND while the device is off`, async () => {
            // Off without ExecuteIfOff, so the StepSize check must run before the options check
            const { node, endpoint } = await dimmableLight({ currentLevel: 100 }, false);

            const error = await expect(
                invoke(node, endpoint, levelControl => levelControl[command]({ ...stepRequest, stepSize: 0 })),
            ).rejectedWith(StatusResponseError, "Illegal step size of 0");
            expect(error.code).equals(Status.InvalidCommand);

            expect(endpoint.state.levelControl.currentLevel).equals(100);
            expect(endpoint.state.levelControl.remainingTime).equals(0);
            expect(endpoint.state.onOff.onOff).equals(false);

            await node.close();
        });

        it(`answers ${command} with FAILURE naming the null CurrentLevel`, async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: null });

            const error = await expect(
                invoke(node, endpoint, levelControl => levelControl[command]({ ...stepRequest, stepSize: 10 })),
            ).rejectedWith(StatusResponseError, `Cannot execute ${command === "step" ? "Step" : "StepWithOnOff"}`);
            expect(error.code).equals(Status.Failure);

            expect(endpoint.state.levelControl.currentLevel).equals(null);

            await node.close();
        });
    }

    for (const command of ["move", "moveWithOnOff"] as const) {
        for (const rate of [10, null]) {
            it(`answers ${command} with rate ${rate} with FAILURE while CurrentLevel is null`, async () => {
                const { node, endpoint } = await dimmableLight({ currentLevel: null });

                const error = await expect(
                    invoke(node, endpoint, levelControl => levelControl[command]({ ...moveRequest, rate })),
                ).rejectedWith(StatusResponseError, "CurrentLevel is null");
                expect(error.code).equals(Status.Failure);

                expect(endpoint.state.levelControl.currentLevel).equals(null);

                await node.close();
            });
        }
    }

    for (const command of ["step", "move"] as const) {
        it(`answers ${command} with FAILURE while CurrentLevel is null even if the options check would skip it`, async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: null }, false);

            const error = await expect(
                invoke(node, endpoint, levelControl =>
                    command === "step"
                        ? levelControl.step({ ...stepRequest, stepSize: 10 })
                        : levelControl.move(moveRequest),
                ),
            ).rejectedWith(StatusResponseError, "CurrentLevel is null");
            expect(error.code).equals(Status.Failure);

            expect(endpoint.state.levelControl.currentLevel).equals(null);
            expect(endpoint.state.onOff.onOff).equals(false);

            await node.close();
        });
    }

    for (const managedTransitionTimeHandling of [false, true]) {
        it(`sets the level at once on MoveToLevel with a transition time while CurrentLevel is null (managed ${managedTransitionTimeHandling})`, async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: null, managedTransitionTimeHandling });

            await invoke(node, endpoint, levelControl =>
                levelControl.moveToLevel({ level: 100, transitionTime: 50, optionsMask: {}, optionsOverride: {} }),
            );

            expect(endpoint.state.levelControl.currentLevel).equals(100);
            expect(endpoint.state.levelControl.remainingTime).equals(0);

            await node.close();
        });
    }

    it("sets the level at once on MoveToLevel with OnOffTransitionTime while CurrentLevel is null", async () => {
        const { node, endpoint } = await dimmableLight({
            currentLevel: null,
            onOffTransitionTime: 50,
            managedTransitionTimeHandling: true,
        });

        await invoke(node, endpoint, levelControl =>
            levelControl.moveToLevel({ level: 100, transitionTime: null, optionsMask: {}, optionsOverride: {} }),
        );

        expect(endpoint.state.levelControl.currentLevel).equals(100);
        expect(endpoint.state.levelControl.remainingTime).equals(0);

        await node.close();
    });

    it("sets the level at once on MoveToLevelWithOnOff while CurrentLevel is null, also with an OnLevel", async () => {
        const { node, endpoint } = await dimmableLight(
            { currentLevel: null, onLevel: 50, managedTransitionTimeHandling: true },
            false,
        );

        await invoke(node, endpoint, levelControl =>
            levelControl.moveToLevelWithOnOff({ level: 200, transitionTime: 50, optionsMask: {}, optionsOverride: {} }),
        );

        expect(endpoint.state.onOff.onOff).equals(true);
        expect(endpoint.state.levelControl.currentLevel).equals(200);
        expect(endpoint.state.levelControl.remainingTime).equals(0);

        await node.close();
    });

    it("sets the level at once on scene recall with a transition time while CurrentLevel is null", async () => {
        await using site = new MockSite();
        const light = new Endpoint(DimmableLightDevice, {
            id: "light",
            onOff: { onOff: true },
            levelControl: { currentLevel: null, managedTransitionTimeHandling: true },
        });
        const { controller } = await site.addCommissionedPair({
            device: { type: ServerNode.RootEndpoint, device: light },
        });

        const scenes = controller.peers.get("peer1")!.endpoints.for(light.number).commandsOf(ScenesManagementClient);
        expect(
            await MockTime.resolve(
                scenes.addScene({
                    groupId: GroupId(0),
                    sceneId: 1,
                    transitionTime: 5000,
                    sceneName: "Level",
                    extensionFieldSetStructs: [
                        {
                            clusterId: ClusterId(LevelControl.id),
                            attributeValueList: [{ attributeId: AttributeId(0), valueUnsigned8: 100 }],
                        },
                    ],
                }),
            ),
        ).deep.equals({ status: Status.Success, groupId: GroupId(0), sceneId: 1 });

        await MockTime.resolve(scenes.recallScene({ groupId: GroupId(0), sceneId: 1 }));

        expect(light.state.levelControl.currentLevel).equals(100);
        expect(light.state.levelControl.remainingTime).equals(0);
    });

    describe("with an asynchronous applyUpdates", () => {
        class ApplyUpdatesFailed extends MatterError {}

        /**
         * A light whose {@link Transitions.applyUpdates} waits until the test calls `release`.  The returned
         * `settled` reports whether the command finished while the update was still pending.
         */
        async function moveToLevelWhileApplyPending() {
            let enter!: () => void;
            const entered = new Promise<void>(resolve => (enter = resolve));
            let release!: (error?: Error) => void;
            const released = new Promise<void>((resolve, reject) => {
                release = error => (error ? reject(error) : resolve());
            });

            class DeferredTransitions<B extends Behavior> extends Transitions<B> {
                protected override async applyUpdates(behavior: B, changes: Partial<Transitions.StateOf<B>>) {
                    enter();
                    await released;
                    return super.applyUpdates(behavior, changes);
                }
            }

            class DeferredLevelControlServer extends LevelControlServer.with(
                LevelControl.Feature.OnOff,
                LevelControl.Feature.Lighting,
            ) {
                override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                    return new DeferredTransitions(this.endpoint, config);
                }
            }

            MockTime.reset();
            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(DimmableLightDevice.with(DeferredLevelControlServer), {
                onOff: { onOff: true },
                levelControl: { currentLevel: 50 },
            });

            let settled = false;
            const command = Promise.resolve(
                node.online({ command: true }, agent =>
                    endpoint.agentFor(agent.context).levelControl.moveToLevel({
                        level: 100,
                        transitionTime: null,
                        optionsMask: {},
                        optionsOverride: {},
                    }),
                ),
            ).finally(() => {
                settled = true;
            });

            await entered;
            for (let turn = 0; turn < 5; turn++) {
                await MockTime.macrotask;
            }

            return { node, endpoint, command, release, settled };
        }

        it("completes a command only after applyUpdates resolves", async () => {
            const { node, endpoint, command, release, settled } = await moveToLevelWhileApplyPending();
            try {
                expect(settled).equals(false);

                release();
                await command;

                expect(endpoint.state.levelControl.currentLevel).equals(100);
            } finally {
                await node.close();
            }
        });

        it("fails a command with the error of a rejecting applyUpdates", async () => {
            const { node, endpoint, command, release, settled } = await moveToLevelWhileApplyPending();
            try {
                expect(settled).equals(false);

                release(new ApplyUpdatesFailed("hardware refused the level"));
                await expect(command).rejectedWith(ApplyUpdatesFailed, "hardware refused the level");

                expect(endpoint.state.levelControl.currentLevel).equals(50);
            } finally {
                await node.close();
            }
        });
    });

    it("turns on and sets the level at once on MoveToLevelWithOnOff while CurrentLevel is null", async () => {
        const { node, endpoint } = await dimmableLight({ currentLevel: null }, false);

        await invoke(node, endpoint, levelControl =>
            levelControl.moveToLevelWithOnOff({ level: 100, transitionTime: 50, optionsMask: {}, optionsOverride: {} }),
        );

        expect(endpoint.state.levelControl.currentLevel).equals(100);
        expect(endpoint.state.onOff.onOff).equals(true);

        await node.close();
    });

    it("turns off on MoveToLevelWithOnOff to MinLevel while CurrentLevel is null", async () => {
        const { node, endpoint } = await dimmableLight({ currentLevel: null });

        await invoke(node, endpoint, levelControl =>
            levelControl.moveToLevelWithOnOff({ level: 1, transitionTime: 50, optionsMask: {}, optionsOverride: {} }),
        );

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.onOff.onOff).equals(false);

        await node.close();
    });

    it("limits a retained CurrentLevel of 0 to MinLevel at startup", async () => {
        const { node, endpoint } = await dimmableLight({ currentLevel: 0, startUpCurrentLevel: null });

        expect(endpoint.state.levelControl.currentLevel).equals(1);

        await node.close();
    });

    it("limits CurrentLevel to MinLevel after an OTA reboot, without applying StartUpCurrentLevel", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        await node.set({ generalDiagnostics: { bootReason: GeneralDiagnostics.BootReason.SoftwareUpdateCompleted } });

        const endpoint = await node.add(DimmableLightDevice, {
            levelControl: { currentLevel: 0, startUpCurrentLevel: 50 },
        });

        expect(endpoint.state.levelControl.currentLevel).equals(1);

        await node.close();
    });

    it("limits a retained CurrentLevel to MaxLevel without the Lighting feature", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(SpeakerDevice, {
            levelControl: { currentLevel: 250, maxLevel: 200 },
        });

        expect(endpoint.state.levelControl.currentLevel).equals(200);

        await node.close();
    });

    describe("characterization", () => {
        for (const command of ["move", "moveWithOnOff"] as const) {
            it(`rejects rate 0 on ${command} with INVALID_COMMAND before the null CurrentLevel check`, async () => {
                const { node, endpoint } = await dimmableLight({ currentLevel: null });

                const error = await expect(
                    invoke(node, endpoint, levelControl => levelControl[command]({ ...moveRequest, rate: 0 })),
                ).rejectedWith(StatusResponseError, "Illegal move rate of 0");
                expect(error.code).equals(Status.InvalidCommand);

                await node.close();
            });
        }

        it("keeps a null CurrentLevel at startup", async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: null, startUpCurrentLevel: null });

            expect(endpoint.state.levelControl.currentLevel).equals(null);

            await node.close();
        });

        it("applies StartUpCurrentLevel 0 as MinLevel", async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: 100, startUpCurrentLevel: 0 });

            expect(endpoint.state.levelControl.currentLevel).equals(1);

            await node.close();
        });

        it("applies an in-range StartUpCurrentLevel unchanged", async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: 100, startUpCurrentLevel: 50 });

            expect(endpoint.state.levelControl.currentLevel).equals(50);

            await node.close();
        });

        it("keeps CurrentLevel when StartUpCurrentLevel is null", async () => {
            const { node, endpoint } = await dimmableLight({ currentLevel: 100, startUpCurrentLevel: null });

            expect(endpoint.state.levelControl.currentLevel).equals(100);

            await node.close();
        });
    });
});
