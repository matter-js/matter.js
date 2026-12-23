/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { Transitions } from "#behavior/Transitions.js";
import { ColorControlServer } from "#behaviors/color-control";
import { ExtendedColorLightDevice } from "#devices/extended-color-light";
import { Agent } from "#endpoint/Agent.js";
import { Duration, MatterError, MaybePromise, Millis, Time, Timespan, Timestamp } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { ColorControl } from "@matter/types/clusters/color-control";

const ColorLightDevice = ExtendedColorLightDevice.with(
    ColorControlServer.with("HueSaturation", "EnhancedHue", "ColorLoop", "Xy", "ColorTemperature"),
);

const ColorLightDeviceWithoutColorLoop = ExtendedColorLightDevice.with(
    ColorControlServer.with("HueSaturation", "EnhancedHue", "Xy", "ColorTemperature"),
);

describe("ColorControlServer", () => {
    it("defaults colorLoopDirection to Decrement", () => {
        expect(ColorControlServer.with("HueSaturation", "EnhancedHue", "ColorLoop").defaults.colorLoopDirection).equals(
            ColorControl.ColorLoopDirection.Decrement,
        );
    });

    it("transitions cyclic hue downwards with correct events", async () => {
        const { node, endpoint, events, complete } = await setup();

        await endpoint.set({
            colorControl: {
                currentHue: 128,
            },
        });

        await node.online({ command: true }, async agent => {
            const endpointAgent = endpoint.agentFor(agent.context);

            await agent.context.transaction.addResources(endpointAgent.colorControl);

            await endpointAgent.colorControl.moveToHue({
                hue: 129,
                direction: ColorControl.Direction.Down,
                transitionTime: 60,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.resolve(complete, { stepMs: 10 });

        await node.close();

        // 254 in 6s aka 42/s
        expect(events).deep.equals([
            // Startup
            { kind: "hue", value: 128, ms: 0 },

            // Initiate transition
            { kind: "time", value: 60, ms: 0 },

            // Transitioning
            { kind: "hue", value: 90, ms: 1000 },
            { kind: "hue", value: 48, ms: 1000 },
            { kind: "hue", value: 5, ms: 1000 },
            { kind: "hue", value: 218, ms: 1000 },
            { kind: "hue", value: 176, ms: 1000 },
            { kind: "hue", value: 133, ms: 1000 },

            // Transition complete
            { kind: "hue", value: 129, ms: 0 },
            { kind: "time", value: 0, ms: 0 },
        ]);
    });

    async function hueValuesOfMoveToHue(
        currentHue: number,
        hue: number,
        direction: ColorControl.Direction,
        transitionTime: number,
    ) {
        const { node, endpoint, events, complete } = await setup();

        await endpoint.set({ colorControl: { currentHue } });

        await node.online({ command: true }, async agent => {
            const endpointAgent = endpoint.agentFor(agent.context);
            await agent.context.transaction.addResources(endpointAgent.colorControl);
            await endpointAgent.colorControl.moveToHue({
                hue,
                direction,
                transitionTime,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.resolve(complete, { stepMs: 10 });
        await node.close();

        return events.filter(({ kind }) => kind === "hue").map(({ value, ms }) => [value, ms]);
    }

    it("runs a transition to the hue minimum for the requested time", async () => {
        const { node, endpoint, events, complete } = await setup();

        await endpoint.set({ colorControl: { currentHue: 254 } });

        await node.online({ command: true }, async agent => {
            const endpointAgent = endpoint.agentFor(agent.context);
            await agent.context.transaction.addResources(endpointAgent.colorControl);
            await endpointAgent.colorControl.moveToHue({
                hue: 0,
                direction: ColorControl.Direction.Up,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.resolve(complete, { stepMs: 10 });
        await node.close();

        const total = events.reduce((sum, { ms }) => sum + ms, 0);
        expect(total).equals(10_000);
    });

    it("ends a transition when the target value is written", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 200,
                direction: ColorControl.Direction.Up,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await MockTime.advance(Millis(1000));
        await endpoint.set({ colorControl: { currentHue: 200 } });
        await MockTime.yield();

        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("ends a transition when the target value is written again after the timer wrote it", async () => {
        const { node, endpoint, invoke } = await setup();

        await endpoint.set({ colorControl: { currentHue: 254 } });

        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 0,
                direction: ColorControl.Direction.Up,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        // The rounded value reaches the target after half the transition time
        await MockTime.advance(Millis(6000));
        expect(endpoint.state.colorControl.currentHue).equals(0);
        expect(endpoint.state.colorControl.remainingTime).greaterThan(0);

        await endpoint.set({ colorControl: { currentHue: 1 } });
        await endpoint.set({ colorControl: { currentHue: 0 } });
        await MockTime.yield();

        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("takes the shortest way across the hue minimum", async () => {
        expect(await hueValuesOfMoveToHue(1, 253, ColorControl.Direction.Shortest, 30)).deep.equals([
            [1, 0],
            [0, 1000],
            [254, 1000],
            [253, 1000],
        ]);
    });

    it("takes the longest way across the hue minimum", async () => {
        expect(await hueValuesOfMoveToHue(128, 129, ColorControl.Direction.Longest, 60)).deep.equals([
            [128, 0],
            [90, 1000],
            [48, 1000],
            [5, 1000],
            [218, 1000],
            [176, 1000],
            [133, 1000],
            [129, 0],
        ]);
    });
});

/** Sends the transition steps to "hardware" and leaves the state to hardware feedback. */
class HardwareTransitions<B extends Behavior> extends Transitions<B> {
    static sent = new Array<string>();

    protected override applyUpdates(_behavior: B, changes: Partial<Transitions.StateOf<B>>) {
        HardwareTransitions.sent.push(...Object.entries(changes).map(([name, value]) => `${name}=${value}`));
        return changes;
    }
}

class HardwareColorControlServer extends ColorControlServer.with(
    "HueSaturation",
    "EnhancedHue",
    "ColorLoop",
    "Xy",
    "ColorTemperature",
) {
    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
        return new HardwareTransitions(this.endpoint, config);
    }
}

describe("ColorControl with hardware feedback", () => {
    before(MockTime.enable);

    it("reports x and y before the remaining time where one feedback write sets both targets", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(ColorLightDevice, {
            ...colorLightState(true),
            colorControl: { ...colorLightState(true).colorControl, currentX: 10000, currentY: 10000 },
        });
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).colorControl.moveToColor({
                colorX: 20000,
                colorY: 30000,
                transitionTime: 50,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(1500));

        const reports = new Array<string>();
        endpoint.events.colorControl.currentX$Changed!.online.on(value => void reports.push(`currentX=${value}`));
        endpoint.events.colorControl.currentY$Changed!.online.on(value => void reports.push(`currentY=${value}`));
        endpoint.events.colorControl.remainingTime$Changed!.online.on(
            value => void reports.push(`remainingTime=${value}`),
        );
        await endpoint.set({ colorControl: { currentX: 20000, currentY: 30000 } });

        expect(reports).deep.equals(["currentX=20000", "currentY=30000", "remainingTime=0"]);

        await node.close();
    });

    it("runs the onEnd hook of a transition once where the onEnd hook of another one in the same end ends it", async () => {
        const ends = new Array<string>();

        /** Ends the transition of currentY from the onEnd hook of the transition of currentX. */
        class EndingYTransitions<B extends Behavior> extends Transitions<B> {
            #names = new Map<string, Transitions.PropertyOf<B>>();

            override start(request: Transitions.Request<B>) {
                const { name, onEnd } = request;
                this.#names.set(name, name);
                return super.start({
                    ...request,
                    onEnd: () => {
                        ends.push(name);
                        onEnd?.();
                        const y = this.#names.get("currentY");
                        if (name === this.#names.get("currentX") && y !== undefined) {
                            this.finish(y);
                        }
                    },
                });
            }
        }

        class EndingYColorControlServer extends ColorControlServer.with(
            "HueSaturation",
            "EnhancedHue",
            "ColorLoop",
            "Xy",
            "ColorTemperature",
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new EndingYTransitions(this.endpoint, config);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(ExtendedColorLightDevice.with(EndingYColorControlServer), {
            ...colorLightState(true),
            colorControl: { ...colorLightState(true).colorControl, currentX: 10000, currentY: 10000 },
        });
        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).colorControl.moveToColor({
                colorX: 20000,
                colorY: 30000,
                transitionTime: 50,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(1500));

        await endpoint.set({ colorControl: { currentX: 20000, currentY: 30000 } });

        expect(ends.sort()).deep.equals(["currentX", "currentY"]);

        await node.close();
    });

    it("sends nothing more for a property that waits while another one still moves", async () => {
        const { node, invoke } = await setupHardwareColorLight();

        await invoke(async colorControl => {
            await colorControl.moveToSaturation({
                saturation: 100,
                transitionTime: 10,
                optionsMask: {},
                optionsOverride: {},
            });
            await colorControl.moveToHue({
                hue: 100,
                direction: ColorControl.Direction.Up,
                transitionTime: 50,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.advance(Millis(3000));

        expect(HardwareTransitions.sent.filter(sent => sent === "currentSaturation=100").length).equals(1);

        await node.close();
    });

    it("reports a remaining time of zero when the last moving transition ends while a short one waits", async () => {
        const { node, endpoint, reports, invoke } = await setupHardwareColorLight();

        await invoke(async colorControl => {
            await colorControl.moveToHue({
                hue: 100,
                direction: ColorControl.Direction.Up,
                transitionTime: 5,
                optionsMask: {},
                optionsOverride: {},
            });
            await colorControl.moveToSaturation({
                saturation: 100,
                transitionTime: 50,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await MockTime.advance(Millis(1000));
        expect(reports).deep.equals([50]);

        await endpoint.set({ colorControl: { currentSaturation: 100 } });
        await MockTime.yield();

        expect(reports).deep.equals([50, 0]);

        await node.close();
    });
});

async function setupHardwareColorLight() {
    MockTime.reset();
    HardwareTransitions.sent = [];

    const device = ExtendedColorLightDevice.with(HardwareColorControlServer);
    const node = await MockServerNode.createOnline(undefined, { device: undefined });
    const endpoint = await node.add(device, {
        ...colorLightState(true),
        colorControl: { ...colorLightState(true).colorControl, currentHue: 0, currentSaturation: 0 },
    });

    const reports = new Array<number>();
    endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
        reports.push(value);
    });

    const invoke = (actor: (colorControl: Agent.Instance<typeof device>["colorControl"]) => Promise<void>) =>
        node.online({ command: true }, async agent => {
            await actor(endpoint.agentFor(agent.context).colorControl);
        });

    return { node, endpoint, reports, invoke };
}

/** Records which stop hook a command calls, as hardware that stops movement itself overrides them. */
class StopHookColorControlServer extends ColorControlServer.with(
    "HueSaturation",
    "EnhancedHue",
    "ColorLoop",
    "Xy",
    "ColorTemperature",
) {
    static calls = new Array<string>();

    override stopHueAndSaturationMovement() {
        StopHookColorControlServer.calls.push("hueAndSaturation");
        return super.stopHueAndSaturationMovement();
    }

    override stopColorTemperatureMovement() {
        StopHookColorControlServer.calls.push("colorTemperature");
        return super.stopColorTemperatureMovement();
    }

    override stopColorLoopLogic() {
        StopHookColorControlServer.calls.push("colorLoop");
        return super.stopColorLoopLogic();
    }

    override stopMoveStepLogic() {
        StopHookColorControlServer.calls.push("moveStep");
        return super.stopMoveStepLogic();
    }

    override stopAllColorMovement() {
        StopHookColorControlServer.calls.push("allColor");
        return super.stopAllColorMovement();
    }
}

describe("ColorControl stop hooks", () => {
    before(MockTime.enable);

    async function stopHookCalls(
        ...commands: ((colorControl: Agent.Instance<typeof device>["colorControl"]) => MaybePromise)[]
    ) {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        try {
            const endpoint = await node.add(device, colorLightState(true));
            const calls = new Array<string>();
            for (const command of commands) {
                StopHookColorControlServer.calls = new Array<string>();
                await node.online({ command: true }, async agent => {
                    await command(endpoint.agentFor(agent.context).colorControl);
                });
                calls.push(StopHookColorControlServer.calls.join("+"));
            }
            return calls;
        } finally {
            await node.close();
        }
    }

    const device = ExtendedColorLightDevice.with(StopHookColorControlServer);

    const activateColorLoop = (colorControl: Agent.Instance<typeof device>["colorControl"]) =>
        colorControl.colorLoopSet({
            updateFlags: { updateAction: true },
            action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
            direction: ColorControl.ColorLoopDirection.Increment,
            time: 25,
            startHue: 0,
            optionsMask: {},
            optionsOverride: {},
        });

    it("stops the color temperature through its hook on MoveColorTemperature with MoveMode Stop", async () => {
        const calls = await stopHookCalls(colorControl =>
            colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(calls).deep.equals(["colorTemperature"]);
    });

    it("stops hue and saturation through their hook on MoveHue with MoveMode Stop", async () => {
        const calls = await stopHookCalls(colorControl =>
            colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(calls).deep.equals(["hueAndSaturation"]);
    });

    it("stops through the StopMoveStep hook on StopMoveStep and on MoveColor with zero rates", async () => {
        const calls = await stopHookCalls(
            colorControl => colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }),
            colorControl => colorControl.moveColor({ rateX: 0, rateY: 0, optionsMask: {}, optionsOverride: {} }),
        );

        expect(calls).deep.equals(["moveStep", "moveStep"]);
    });

    it("stops through the StopMoveStep hook on MoveHue with MoveMode Stop while a color loop moves", async () => {
        const calls = await stopHookCalls(activateColorLoop, colorControl =>
            colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(calls[1]).equals("moveStep");
    });

    it("stops a moving color loop through its hook where a hue command takes over the hue", async () => {
        const calls = await stopHookCalls(
            activateColorLoop,
            colorControl =>
                colorControl.enhancedMoveToHue({
                    enhancedHue: 1000,
                    direction: ColorControl.Direction.Up,
                    transitionTime: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            colorControl =>
                colorControl.colorLoopSet({
                    updateFlags: { updateAction: true },
                    action: ColorControl.ColorLoopAction.Deactivate,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: 25,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        );

        expect(calls.slice(1)).deep.equals(["colorLoop", ""]);
    });

    it("stops a moving color loop through its hook where a command switches the color mode", async () => {
        const calls = await stopHookCalls(activateColorLoop, colorControl =>
            colorControl.moveToColor({
                colorX: 20000,
                colorY: 20000,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(calls[1]).equals("colorLoop+allColor+hueAndSaturation");
    });

    it("leaves the color loop hook alone where a command switches the color mode without a color loop", async () => {
        const calls = await stopHookCalls(colorControl =>
            colorControl.moveToColor({
                colorX: 20000,
                colorY: 20000,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(calls).deep.equals(["allColor+hueAndSaturation"]);
    });
});

/** Optionally stops a color loop in hardware without the default, as an override that does not call super does. */
class OwnLoopStopColorControlServer extends ColorControlServer.with(
    "HueSaturation",
    "EnhancedHue",
    "ColorLoop",
    "Xy",
    "ColorTemperature",
) {
    static ownLoopStop = true;

    override stopColorLoopLogic() {
        if (OwnLoopStopColorControlServer.ownLoopStop) {
            return;
        }
        return super.stopColorLoopLogic();
    }

    switchToXy() {
        return this.setColorMode(ColorControl.ColorMode.CurrentXAndCurrentY);
    }

    get loopMovesHue() {
        return this.colorLoopMovesHue;
    }
}

describe("ColorControl color loop ownership", () => {
    before(MockTime.enable);

    const device = ExtendedColorLightDevice.with(OwnLoopStopColorControlServer);

    async function setupLoop(ownLoopStop = true) {
        MockTime.reset();
        OwnLoopStopColorControlServer.ownLoopStop = ownLoopStop;
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(device, colorLightState(true));
        const invoke = (actor: (colorControl: Agent.Instance<typeof device>["colorControl"]) => MaybePromise) =>
            node.online({ command: true }, async agent => {
                await actor(endpoint.agentFor(agent.context).colorControl);
            });
        const colorLoopSet = (
            updateFlags: ColorControl.ColorLoopSetRequest["updateFlags"],
            action: ColorControl.ColorLoopAction,
            time = 25,
        ) =>
            invoke(colorControl =>
                colorControl.colorLoopSet({
                    updateFlags,
                    action,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        const moveToColor = () =>
            invoke(colorControl =>
                colorControl.moveToColor({
                    colorX: 20000,
                    colorY: 20000,
                    transitionTime: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        const startLoop = async () => {
            await colorLoopSet({ updateAction: true }, ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue);
            await MockTime.advance(Millis(1000));
            await MockTime.yield();
        };
        return { node, endpoint, invoke, colorLoopSet, moveToColor, startLoop };
    }

    async function hueMovesWithin(endpoint: { state: { colorControl: { enhancedCurrentHue: number } } }) {
        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();
        return endpoint.state.colorControl.enhancedCurrentHue !== hueBefore;
    }

    it("stops the enhanced hue where a command switches the color mode and the color loop hook leaves it moving", async () => {
        const { node, endpoint, moveToColor, startLoop } = await setupLoop();
        await startLoop();

        await moveToColor();

        expect(await hueMovesWithin(endpoint)).equals(false);

        await node.close();
    });

    it("leaves the enhanced hue alone where ColorLoopSet deactivates a color loop after a color mode switch", async () => {
        const { node, endpoint, colorLoopSet, moveToColor, startLoop } = await setupLoop();
        await startLoop();
        await moveToColor();
        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        expect(hueBefore).not.equals(endpoint.state.colorControl.colorLoopStoredEnhancedHue);

        await colorLoopSet({ updateAction: true }, ColorControl.ColorLoopAction.Deactivate);

        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Inactive);
        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);

        await node.close();
    });

    it("restores the stored enhanced hue and keeps a hue transition moving on Deactivate after EnhancedMoveToHue ended the loop movement", async () => {
        const { node, endpoint, invoke, colorLoopSet, startLoop } = await setupLoop(false);
        await startLoop();
        await invoke(colorControl =>
            colorControl.enhancedMoveToHue({
                enhancedHue: 40000,
                direction: ColorControl.Direction.Up,
                transitionTime: 50,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await colorLoopSet({ updateAction: true }, ColorControl.ColorLoopAction.Deactivate);

        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(
            endpoint.state.colorControl.colorLoopStoredEnhancedHue,
        );
        expect(await hueMovesWithin(endpoint)).equals(true);

        await node.close();
    });

    it("does not count a color loop as moving the enhanced hue after the application set another color mode", async () => {
        const { node, endpoint, startLoop } = await setupLoop(false);
        await startLoop();

        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
            },
        });

        expect(await endpoint.act(agent => agent.get(OwnLoopStopColorControlServer).loopMovesHue)).equals(false);

        await node.close();
    });

    it("leaves the enhanced hue alone on Deactivate after MoveToHue ended the loop movement", async () => {
        const { node, endpoint, invoke, colorLoopSet, startLoop } = await setupLoop(false);
        await startLoop();
        expect(await endpoint.act(agent => agent.get(OwnLoopStopColorControlServer).loopMovesHue)).equals(true);
        await invoke(colorControl =>
            colorControl.moveToHue({
                hue: 100,
                direction: ColorControl.Direction.Up,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        expect(await endpoint.act(agent => agent.get(OwnLoopStopColorControlServer).loopMovesHue)).equals(false);
        expect(endpoint.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
        );
        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;

        await colorLoopSet({ updateAction: true }, ColorControl.ColorLoopAction.Deactivate);

        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Inactive);
        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);

        await node.close();
    });

    it("leaves the enhanced hue alone where ColorLoopSet changes the time after the application switched the color mode", async () => {
        const { node, endpoint, colorLoopSet, startLoop } = await setupLoop();
        await startLoop();

        await endpoint.act(agent => agent.get(OwnLoopStopColorControlServer).switchToXy());
        await colorLoopSet({ updateTime: true }, ColorControl.ColorLoopAction.Deactivate, 10);

        expect(await hueMovesWithin(endpoint)).equals(false);

        await node.close();
    });
});

describe("ColorControl hue move", () => {
    before(MockTime.enable);

    async function hueAfterMove(currentHue: number, moveMode: ColorControl.MoveMode) {
        const { node, endpoint, invoke } = await setup();

        await endpoint.set({ colorControl: { currentHue } });

        await invoke(agent => agent.colorControl.moveHue({ moveMode, rate: 10, optionsMask: {}, optionsOverride: {} }));

        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        const hue = endpoint.state.colorControl.currentHue;
        await node.close();
        return hue;
    }

    it("moves hue downwards past the minimum", async () => {
        expect(await hueAfterMove(0, ColorControl.MoveMode.Down)).greaterThan(200);
    });

    it("moves hue upwards past the maximum", async () => {
        expect(await hueAfterMove(254, ColorControl.MoveMode.Up)).lessThan(50);
    });

    it("sets the enhanced hue color mode on EnhancedMoveToHue", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.enhancedMoveToHue({
                enhancedHue: 1000,
                direction: ColorControl.Direction.Up,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(endpoint.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
        );

        await node.close();
    });

    it("keeps moving hue while saturation commands arrive faster than the step interval", async () => {
        const { node, endpoint, invoke } = await setup();

        await endpoint.set({ colorControl: { currentHue: 0 } });
        await invoke(agent =>
            agent.colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Up,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        for (let saturation = 10; saturation <= 100; saturation += 10) {
            await invoke(agent =>
                agent.colorControl.moveToSaturation({
                    saturation,
                    transitionTime: 10,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
            for (let elapsed = 0; elapsed < 50; elapsed += 10) {
                await MockTime.resolve(MockTime.advance(Millis(10)), { macrotasks: true });
            }
        }

        // 500 ms at 100 per second
        expect(endpoint.state.colorControl.currentHue).greaterThanOrEqual(40);

        await node.close();
    });
});

describe("ColorControl rate moves", () => {
    before(MockTime.enable);

    for (const [moveMode, saturation] of [
        [ColorControl.MoveMode.Up, 254],
        [ColorControl.MoveMode.Down, 0],
    ] as const) {
        it(`sets the saturation to ${saturation} on MoveSaturation ${ColorControl.MoveMode[moveMode]} without managed transitions`, async () => {
            const { node, endpoint, invoke } = await setup({ managedTransitionTimeHandling: false });
            await endpoint.set({ colorControl: { currentSaturation: 100 } });

            await invoke(agent =>
                agent.colorControl.moveSaturation({ moveMode, rate: 10, optionsMask: {}, optionsOverride: {} }),
            );

            expect(endpoint.state.colorControl.currentSaturation).equals(saturation);

            await node.close();
        });
    }

    it("sets x and y to the bound of their direction on MoveColor without managed transitions", async () => {
        const { node, endpoint, invoke } = await setup({ managedTransitionTimeHandling: false });
        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                currentX: 20000,
                currentY: 30000,
            },
        });

        await invoke(agent =>
            agent.colorControl.moveColor({ rateX: 100, rateY: -100, optionsMask: {}, optionsOverride: {} }),
        );

        expect(endpoint.state.colorControl.currentX).equals(0xfeff);
        expect(endpoint.state.colorControl.currentY).equals(0);

        await node.close();
    });

    it("leaves y and the stated end time alone on MoveColor with a rate for x only without managed transitions", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });
        const endTime = Timestamp(Time.nowMs + 10_000);
        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                currentX: 20000,
                currentY: 30000,
                transitionEndTime: endTime,
            },
        });

        await invoke(agent =>
            agent.colorControl.moveColor({ rateX: -100, rateY: 0, optionsMask: {}, optionsOverride: {} }),
        );

        expect(endpoint.state.colorControl.currentX).equals(0);
        expect(endpoint.state.colorControl.currentY).equals(30000);
        expect(endpoint.state.colorControl.transitionEndTime).equals(endTime);
        expect(endpoint.state.colorControl.remainingTime).equals(100);
        expect(reports).not.includes(0);

        await node.close();
    });

    it("holds y on MoveColor with a rate for x only while a previous MoveColor moves y", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                currentX: 20000,
                currentY: 30000,
            },
        });

        await invoke(agent =>
            agent.colorControl.moveColor({ rateX: 100, rateY: 100, optionsMask: {}, optionsOverride: {} }),
        );
        await MockTime.advance(Millis(1000));
        await MockTime.yield();
        await invoke(agent =>
            agent.colorControl.moveColor({ rateX: -100, rateY: 0, optionsMask: {}, optionsOverride: {} }),
        );
        const heldY = endpoint.state.colorControl.currentY;
        const xAtSecondMove = endpoint.state.colorControl.currentX;
        await MockTime.advance(Millis(2000));
        await MockTime.yield();

        expect(heldY).greaterThan(30000);
        expect(endpoint.state.colorControl.currentY).equals(heldY);
        expect(endpoint.state.colorControl.currentX).lessThan(xAtSecondMove);

        await node.close();
    });

    it("holds x on StepColor with a step for y only while a previous StepColor moves x", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                currentX: 20000,
                currentY: 30000,
            },
        });

        await invoke(agent =>
            agent.colorControl.stepColor({
                stepX: 1000,
                stepY: 1000,
                transitionTime: 40,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.advance(Millis(1000));
        await MockTime.yield();
        await invoke(agent =>
            agent.colorControl.stepColor({
                stepX: 0,
                stepY: -500,
                transitionTime: 10,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        const heldX = endpoint.state.colorControl.currentX;
        const yAtSecondStep = endpoint.state.colorControl.currentY;
        await MockTime.advance(Millis(4000));
        await MockTime.yield();

        expect(heldX).within(20001, 20999);
        expect(endpoint.state.colorControl.currentX).equals(heldX);
        expect(endpoint.state.colorControl.currentY).equals(yAtSecondStep - 500);

        await node.close();
    });

    it("leaves the hue alone on MoveHue without managed transitions", async () => {
        const { node, endpoint, invoke } = await setup({ managedTransitionTimeHandling: false });
        await endpoint.set({ colorControl: { currentHue: 100 } });

        await invoke(agent =>
            agent.colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Up,
                rate: 10,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(endpoint.state.colorControl.currentHue).equals(100);

        await node.close();
    });

    it("moves the saturation by the rate and reports the time to its maximum on MoveSaturation with managed transitions", async () => {
        const { node, endpoint, reports, invoke } = await setup();
        await endpoint.set({ colorControl: { currentSaturation: 200 } });

        await invoke(agent =>
            agent.colorControl.moveSaturation({
                moveMode: ColorControl.MoveMode.Up,
                rate: 10,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.advance(Millis(2000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.currentSaturation).within(201, 220);
        expect(reports).deep.equals([54]);

        await node.close();
    });
});

describe("ColorControl cropped targets", () => {
    before(MockTime.enable);

    const xyMode = {
        colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
        enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
    };
    const temperatureMode = {
        colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
        enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
    };

    type ColorState = { currentSaturation: number; currentX: number; colorTemperatureMireds: number };

    async function halfwayAndEnd(
        state: Record<string, number>,
        command: (agent: Agent.Instance<typeof ColorLightDevice>) => MaybePromise,
        read: (state: ColorState) => number,
    ) {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({ colorControl: state });

        const elapse = async (ms: number) => {
            for (let elapsed = 0; elapsed < ms; elapsed += 10) {
                await MockTime.resolve(MockTime.advance(Millis(10)), { macrotasks: true });
            }
        };

        await invoke(command);
        await elapse(500);
        const halfway = read(endpoint.state.colorControl);
        await elapse(600);
        const end = read(endpoint.state.colorControl);

        await node.close();
        return { halfway, end };
    }

    it("takes the whole transition time to the maximum on StepSaturation beyond it", async () => {
        const { halfway, end } = await halfwayAndEnd(
            { currentSaturation: 234 },
            agent =>
                agent.colorControl.stepSaturation({
                    stepMode: ColorControl.StepMode.Up,
                    stepSize: 200,
                    transitionTime: 10,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            state => state.currentSaturation,
        );

        expect(halfway).within(240, 248);
        expect(end).equals(254);
    });

    it("takes the whole transition time to the minimum on StepColor beyond it", async () => {
        const { halfway, end } = await halfwayAndEnd(
            { ...xyMode, currentX: 1000, currentY: 30000 },
            agent =>
                agent.colorControl.stepColor({
                    stepX: -20000,
                    stepY: 0,
                    transitionTime: 10,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            state => state.currentX,
        );

        expect(halfway).within(300, 700);
        expect(end).equals(0);
    });

    it("takes the whole transition time to the physical maximum on MoveToColorTemperature beyond it", async () => {
        const { halfway, end } = await halfwayAndEnd(
            { ...temperatureMode, colorTemperatureMireds: 300 },
            agent =>
                agent.colorControl.moveToColorTemperature({
                    colorTemperatureMireds: 600,
                    transitionTime: 10,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            state => state.colorTemperatureMireds,
        );

        expect(halfway).within(325, 345);
        expect(end).equals(370);
    });

    it("moves down to the command maximum on StepColorTemperature Up from above it", async () => {
        const { end } = await halfwayAndEnd(
            { ...temperatureMode, colorTemperatureMireds: 360 },
            agent =>
                agent.colorControl.stepColorTemperature({
                    stepMode: ColorControl.StepMode.Up,
                    stepSize: 10,
                    transitionTime: 10,
                    colorTemperatureMinimumMireds: 0,
                    colorTemperatureMaximumMireds: 300,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            state => state.colorTemperatureMireds,
        );

        expect(end).equals(300);
    });

    it("takes the whole transition time to the command maximum on StepColorTemperature beyond it", async () => {
        const { halfway, end } = await halfwayAndEnd(
            { ...temperatureMode, colorTemperatureMireds: 300 },
            agent =>
                agent.colorControl.stepColorTemperature({
                    stepMode: ColorControl.StepMode.Up,
                    stepSize: 200,
                    transitionTime: 10,
                    colorTemperatureMinimumMireds: 0,
                    colorTemperatureMaximumMireds: 340,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            state => state.colorTemperatureMireds,
        );

        expect(halfway).within(310, 330);
        expect(end).equals(340);
    });
});

describe("ColorControl primaries", () => {
    // The specification leaves the primaries optional where NumberOfPrimaries does not require them
    it("accepts a primary a light supplies without stating the number of primaries", async () => {
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        try {
            const endpoint = await node.add(ColorLightDeviceWithoutColorLoop, {
                ...colorLightState(true),
                colorControl: { ...colorLightState(true).colorControl, numberOfPrimaries: null, primary1X: 100 },
            });

            expect(endpoint.stateOf(ColorControlServer).primary1X).equals(100);
        } finally {
            await node.close();
        }
    });
});

/** Writes the saturation at which "hardware" stopped, as an override of the stop hook does. */
class FinalSaturationColorControlServer extends ColorControlServer.with(
    "HueSaturation",
    "EnhancedHue",
    "ColorLoop",
    "Xy",
    "ColorTemperature",
) {
    override stopHueAndSaturationMovement() {
        return MaybePromise.then(super.stopHueAndSaturationMovement(), () => {
            this.state.currentSaturation = 70;
        });
    }
}

async function setupWithoutColorLoop() {
    MockTime.reset();

    const node = await MockServerNode.createOnline(undefined, { device: undefined });
    const endpoint = await node.add(ColorLightDeviceWithoutColorLoop, colorLightState(true));

    const reports = Array<number>();
    endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
        reports.push(value);
    });

    const invoke = async (actor: (agent: Agent.Instance<typeof ColorLightDeviceWithoutColorLoop>) => MaybePromise) => {
        await node.online({ command: true }, async agent => {
            await actor(endpoint.agentFor(agent.context));
        });
    };

    return { node, endpoint, reports, invoke };
}

async function setup(options?: { managedTransitionTimeHandling?: boolean }) {
    MockTime.reset();

    const { node, endpoint } = await initializeDimmableHueLight(options);

    const events = Array<{
        kind: "hue" | "saturation" | "time";
        value: number | null;
        ms: Duration;
    }>();

    const reports = Array<number>();

    let last = Time.nowMs;

    endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
        events.push({ kind: "time", value, ms: Timespan(last, Time.nowMs).duration });
        reports.push(value);
        last = Time.nowMs;
    });

    endpoint.events.colorControl.currentHue$Changed.online.on(value => {
        events.push({ kind: "hue", value, ms: Timespan(last, Time.nowMs).duration });
        last = Time.nowMs;
    });

    const complete = new Promise<void>(resolve =>
        endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
            if (value === 0) {
                resolve();
            }
        }),
    );

    const invoke = async (actor: (agent: Agent.Instance<typeof ColorLightDevice>) => MaybePromise) => {
        await node.online({ command: true }, async agent => {
            await actor(endpoint.agentFor(agent.context));
        });
    };

    return { node, endpoint, events, reports, complete, invoke };
}

async function initializeDimmableHueLight(options?: { managedTransitionTimeHandling?: boolean }) {
    const node = await MockServerNode.createOnline(undefined, {
        device: undefined,
    });

    const endpoint = await node.add(ColorLightDevice, colorLightState(options?.managedTransitionTimeHandling ?? true));

    return { node, endpoint };
}

function colorLightState(managedTransitionTimeHandling: boolean) {
    return {
        onOff: { onOff: true },
        levelControl: {
            currentLevel: 254,
        },
        colorControl: {
            managedTransitionTimeHandling,
            colorTempPhysicalMinMireds: 153,
            colorTempPhysicalMaxMireds: 370,
            colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
            enhancedColorMode: ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
            remainingTime: 0,
            options: { executeIfOff: true },
            numberOfPrimaries: 0,
            coupleColorTempToLevelMinMireds: 153,
            startUpColorTemperatureMireds: null,
        },
    };
}

describe("ColorControl startup", () => {
    async function startedLight(colorControl: {
        colorMode: ColorControl.ColorMode;
        enhancedColorMode?: ColorControl.EnhancedColorMode;
        startUpColorTemperatureMireds?: number | null;
    }) {
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const { enhancedColorMode: _enhancedColorMode, ...state } = colorLightState(false).colorControl;
        const endpoint = await node.add(ColorLightDevice, {
            ...colorLightState(false),
            colorControl: { ...state, colorTemperatureMireds: 250, ...colorControl },
        });
        return { node, endpoint };
    }

    it("sets both color modes to color temperature where StartUpColorTemperatureMireds is the current value", async () => {
        const { node, endpoint } = await startedLight({
            colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
            enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
            startUpColorTemperatureMireds: 250,
        });

        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.ColorTemperatureMireds);
        expect(endpoint.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.ColorTemperatureMireds,
        );
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(250);

        await node.close();
    });

    it("ignores a StartUpColorTemperatureMireds outside the physical range", async () => {
        const { node, endpoint } = await startedLight({
            colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
            enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
            startUpColorTemperatureMireds: 400,
        });

        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.CurrentXAndCurrentY);
        expect(endpoint.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
        );
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(250);

        await node.close();
    });

    const disagreeingModes = [
        { colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation, enhancedColorMode: undefined },
        {
            colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
            enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
        },
        { colorMode: ColorControl.ColorMode.ColorTemperatureMireds, enhancedColorMode: undefined },
    ];
    for (const { colorMode, enhancedColorMode } of disagreeingModes) {
        it(`copies ColorMode ${ColorControl.ColorMode[colorMode]} to EnhancedColorMode ${enhancedColorMode === undefined ? "left at its default" : ColorControl.EnhancedColorMode[enhancedColorMode]}`, async () => {
            const { node, endpoint } = await startedLight(
                enhancedColorMode === undefined ? { colorMode } : { colorMode, enhancedColorMode },
            );

            expect(endpoint.state.colorControl.enhancedColorMode).equals(colorMode);

            await node.close();
        });
    }

    it("keeps the enhanced hue mode with ColorMode CurrentHueAndCurrentSaturation", async () => {
        const { node, endpoint } = await startedLight({
            colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
            enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
        });

        expect(endpoint.state.colorControl.enhancedColorMode).equals(
            ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
        );

        await node.close();
    });
});

describe("ColorControl with a failing command", () => {
    before(MockTime.enable);

    it("keeps stepping the hue where a saturation command fails", async () => {
        class SaturationRefused extends MatterError {}

        class RefusingTransitions<B extends Behavior> extends Transitions<B> {
            protected override transitionImmediately(owner: B, name: Transitions.PropertyOf<B>, targetValue: number) {
                if (name === "currentSaturation") {
                    throw new SaturationRefused("hardware refused the saturation");
                }
                return super.transitionImmediately(owner, name, targetValue);
            }
        }

        class RefusingColorControlServer extends ColorControlServer.with(
            "HueSaturation",
            "EnhancedHue",
            "ColorLoop",
            "Xy",
            "ColorTemperature",
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new RefusingTransitions(this.endpoint, config);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(ExtendedColorLightDevice.with(RefusingColorControlServer), {
            ...colorLightState(true),
        });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).colorControl.moveToHue({
                hue: 200,
                direction: ColorControl.Direction.Up,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(500));
        await MockTime.macrotask;

        await expect(
            node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).colorControl.moveToSaturation({
                    saturation: 42,
                    transitionTime: 0,
                    optionsMask: {},
                    optionsOverride: {},
                });
            }),
        ).rejectedWith(SaturationRefused);

        for (let i = 0; i < 30; i++) {
            await MockTime.advance(Millis(100));
            await MockTime.macrotask;
        }

        expect(endpoint.state.colorControl.currentHue).equals(200);

        await node.close();
    });
});

describe("ColorControl with a native transition", () => {
    before(MockTime.enable);

    async function nativeSaturationLight() {
        class NativeSaturationTransitions<B extends Behavior> extends Transitions<B> {
            protected override transitionGradually(state: Transitions.PropertyState<B>) {
                if (state.name !== "currentSaturation") {
                    super.transitionGradually(state);
                }
            }
        }

        class NativeSaturationColorControlServer extends ColorControlServer.with(
            "HueSaturation",
            "EnhancedHue",
            "ColorLoop",
            "Xy",
            "ColorTemperature",
        ) {
            override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
                return new NativeSaturationTransitions(this.endpoint, config);
            }
        }

        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(ExtendedColorLightDevice.with(NativeSaturationColorControlServer), {
            ...colorLightState(true),
        });
        const invoke = (actor: (colorControl: NativeSaturationColorControlServer) => MaybePromise) =>
            node.online({ command: true }, agent => actor(endpoint.agentFor(agent.context).colorControl));
        const options = { optionsMask: {}, optionsOverride: {} };
        await endpoint.set({ colorControl: { currentHue: 0, currentSaturation: 0 } });
        return { node, endpoint, invoke, options };
    }

    it("does not step a native saturation transition while the timer steps the hue", async () => {
        const { node, endpoint, invoke, options } = await nativeSaturationLight();

        await invoke(cc => cc.moveToSaturation({ saturation: 200, transitionTime: 20, ...options }));
        await invoke(cc =>
            cc.moveToHue({ hue: 200, direction: ColorControl.Direction.Up, transitionTime: 20, ...options }),
        );
        for (let i = 0; i < 25; i++) {
            await MockTime.advance(Millis(100));
            await MockTime.macrotask;
        }

        expect(endpoint.state.colorControl.currentHue).equals(200);
        expect(endpoint.state.colorControl.currentSaturation).equals(0);

        // The native transition passes on no position, so the next one counts its time from the command
        await invoke(cc => cc.moveToSaturation({ saturation: 100, transitionTime: 20, ...options }));
        expect(
            endpoint.behaviors.internalsOf(ColorControlServer).transitions?.stateOf("currentSaturation")?.prevStepAt,
        ).equals(Time.nowUs);

        await node.close();
    });

    it("reports the end of the remaining time only once the native transition ends", async () => {
        const { node, endpoint, invoke, options } = await nativeSaturationLight();
        const remainingTimeReports = new Array<number>();
        endpoint.events.colorControl.remainingTime$Changed?.online.on(value => void remainingTimeReports.push(value));

        await invoke(cc => cc.moveToSaturation({ saturation: 200, transitionTime: 40, ...options }));
        await invoke(cc =>
            cc.moveToHue({ hue: 200, direction: ColorControl.Direction.Up, transitionTime: 20, ...options }),
        );
        for (let i = 0; i < 25; i++) {
            await MockTime.advance(Millis(100));
            await MockTime.macrotask;
        }
        expect(endpoint.state.colorControl.currentHue).equals(200);
        expect(remainingTimeReports).not.include(0);

        await endpoint.set({ colorControl: { currentSaturation: 200 } });
        await MockTime.yield();

        expect(remainingTimeReports.at(-1)).equals(0);
        expect(remainingTimeReports.filter(value => value === 0).length).equals(1);

        await node.close();
    });
});

describe("ColorControl continuing a replaced transition", () => {
    before(MockTime.enable);

    type ColorControlAgent = Agent.Instance<typeof ColorLightDevice>["colorControl"];

    async function advance(ms: number) {
        for (let elapsed = 0; elapsed < ms; elapsed += 10) {
            await MockTime.resolve(MockTime.advance(Millis(10)), { macrotasks: true });
        }
    }

    const options = { optionsMask: {}, optionsOverride: {} };
    const up = ColorControl.MoveMode.Up;
    const stepUp = ColorControl.StepMode.Up;
    const mireds = { colorTemperatureMinimumMireds: 153, colorTemperatureMaximumMireds: 370 };

    // Each first command moves 100 units per second (x 1000), so after 150 ms the state holds the step at 100 ms
    const cases = [
        {
            name: "currentSaturation",
            initial: 0,
            moveTo: (cc: ColorControlAgent) => cc.moveToSaturation({ saturation: 200, transitionTime: 20, ...options }),
            move: (cc: ColorControlAgent) => cc.moveSaturation({ moveMode: up, rate: 100, ...options }),
            step: (cc: ColorControlAgent) =>
                cc.stepSaturation({ stepMode: stepUp, stepSize: 10, transitionTime: 10, ...options }),
            atStep: 10,
            mode: "CurrentHueAndCurrentSaturation",
            enhancedMode: "CurrentHueAndCurrentSaturation",
        },
        {
            name: "currentHue",
            initial: 0,
            moveTo: (cc: ColorControlAgent) =>
                cc.moveToHue({ hue: 100, direction: ColorControl.Direction.Shortest, transitionTime: 10, ...options }),
            move: (cc: ColorControlAgent) => cc.moveHue({ moveMode: up, rate: 100, ...options }),
            step: (cc: ColorControlAgent) =>
                cc.stepHue({ stepMode: stepUp, stepSize: 10, transitionTime: 10, ...options }),
            atStep: 10,
            mode: "CurrentHueAndCurrentSaturation",
            enhancedMode: "CurrentHueAndCurrentSaturation",
        },
        {
            name: "enhancedCurrentHue",
            initial: 0,
            moveTo: (cc: ColorControlAgent) =>
                cc.enhancedMoveToHue({
                    enhancedHue: 25600,
                    direction: ColorControl.Direction.Shortest,
                    transitionTime: 10,
                    ...options,
                }),
            move: (cc: ColorControlAgent) => cc.enhancedMoveHue({ moveMode: up, rate: 25600, ...options }),
            step: (cc: ColorControlAgent) =>
                cc.enhancedStepHue({ stepMode: stepUp, stepSize: 2560, transitionTime: 10, ...options }),
            atStep: 2560,
            mode: "CurrentHueAndCurrentSaturation",
            enhancedMode: "EnhancedCurrentHueAndCurrentSaturation",
        },
        {
            name: "colorTemperatureMireds",
            initial: 200,
            moveTo: (cc: ColorControlAgent) =>
                cc.moveToColorTemperature({ colorTemperatureMireds: 300, transitionTime: 10, ...options }),
            move: (cc: ColorControlAgent) =>
                cc.moveColorTemperature({ moveMode: up, rate: 100, ...mireds, ...options }),
            step: (cc: ColorControlAgent) =>
                cc.stepColorTemperature({ stepMode: stepUp, stepSize: 10, transitionTime: 10, ...mireds, ...options }),
            atStep: 210,
            mode: "ColorTemperatureMireds",
            enhancedMode: "ColorTemperatureMireds",
        },
        {
            name: "currentX",
            initial: 1000,
            moveTo: (cc: ColorControlAgent) =>
                cc.moveToColor({ colorX: 2000, colorY: 1000, transitionTime: 10, ...options }),
            move: (cc: ColorControlAgent) => cc.moveColor({ rateX: 1000, rateY: 0, ...options }),
            step: (cc: ColorControlAgent) => cc.stepColor({ stepX: 10, stepY: 0, transitionTime: 10, ...options }),
            atStep: 1100,
            mode: "CurrentXAndCurrentY",
            enhancedMode: "CurrentXAndCurrentY",
        },
    ] as const;

    async function light() {
        const { node, endpoint } = await setup();
        await endpoint.set({ colorControl: { currentX: 1000, currentY: 1000 } });
        const invoke = (actor: (colorControl: ColorControlAgent) => MaybePromise) =>
            node.online({ command: true }, async agent => {
                await actor(endpoint.agentFor(agent.context).colorControl);
            });
        const transitionOf = (name: (typeof cases)[number]["name"] | "currentHue") =>
            endpoint.behaviors.internalsOf(ColorControlServer).transitions?.stateOf(name);
        return { node, endpoint, invoke, transitionOf };
    }

    for (const { name, initial, moveTo, move, step, atStep, mode, enhancedMode } of cases) {
        async function replace(first: typeof moveTo | typeof move, second: typeof moveTo | typeof move | typeof step) {
            const { node, endpoint, invoke, transitionOf } = await light();
            await endpoint.set({
                colorControl: {
                    [name]: initial,
                    colorMode: ColorControl.ColorMode[mode],
                    enhancedColorMode: ColorControl.EnhancedColorMode[enhancedMode],
                },
            });

            await invoke(first);
            await advance(150);
            expect(endpoint.state.colorControl[name]).equals(atStep);
            const stepAt = transitionOf(name)?.prevStepAt;
            await invoke(second);

            expect(transitionOf(name)?.currentValue).equals(atStep);
            expect(transitionOf(name)?.prevStepAt).equals(stepAt);
            await node.close();
        }

        it(`continues a replaced move of ${name} with a move to a value from its last step`, async () => {
            await replace(move, moveTo);
        });

        it(`continues a replaced move to a value of ${name} with a move from its last step`, async () => {
            await replace(moveTo, move);
        });

        it(`continues a replaced move of ${name} with a step from its last step`, async () => {
            await replace(move, step);
        });
    }

    it("moves the saturation where MoveToSaturation repeats 1 ms before each timer step", async () => {
        const { node, endpoint, invoke } = await light();
        await endpoint.set({ colorControl: { currentSaturation: 100 } });
        const pass = (ms: number) => MockTime.resolve(MockTime.advance(Millis(ms)), { macrotasks: true });
        const moveTo = () => invoke(cc => cc.moveToSaturation({ saturation: 101, transitionTime: 10, ...options }));

        await moveTo();
        await pass(99);
        for (let i = 0; i < 20 && endpoint.state.colorControl.currentSaturation !== 101; i++) {
            await moveTo();
            await pass(1);
            await pass(99);
        }

        expect(endpoint.state.colorControl.currentSaturation).equals(101);

        await node.close();
    });

    it("moves the hue Up only toward a target that a replaced fast hue move would have passed", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentHue: 0 } });
        const hues = new Array<number>();

        await invoke(cc => cc.moveHue({ moveMode: up, rate: 200, ...options }));
        await advance(190);
        expect(endpoint.state.colorControl.currentHue).equals(20);
        endpoint.events.colorControl.currentHue$Changed.on(hue => void hues.push(hue));

        // At the rate of the move the hue would be at 38 by now, past the target
        await invoke(cc =>
            cc.moveToHue({ hue: 30, direction: ColorControl.Direction.Up, transitionTime: 10, ...options }),
        );
        expect(transitionOf("currentHue")?.currentValue).equals(20);
        expect(transitionOf("currentHue")?.changePerMs).closeTo(10 / 1000, 1e-9);
        await advance(1010);

        expect(endpoint.state.colorControl.currentHue).equals(30);
        expect(hues.length).greaterThan(0);
        expect(hues.every(hue => hue > 20 && hue <= 30)).equals(true);

        await node.close();
    });

    it("chooses the shortest hue direction from a position that rounds to the state", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentHue: 0 } });

        await invoke(cc => cc.moveHue({ moveMode: up, rate: 4, ...options }));
        await advance(150);
        expect(endpoint.state.colorControl.currentHue).equals(0);

        // The position 0.4 rounds to 0; from both the shortest way to 128 is down
        await invoke(cc =>
            cc.moveToHue({ hue: 128, direction: ColorControl.Direction.Shortest, transitionTime: 10, ...options }),
        );

        expect(transitionOf("currentHue")?.changePerMs).lessThan(0);

        await node.close();
    });

    it("computes the rate of a hue step from a fractional position", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentHue: 0 } });

        await invoke(cc => cc.moveHue({ moveMode: up, rate: 4, ...options }));
        await advance(150);
        expect(transitionOf("currentHue")?.currentValue).closeTo(0.4, 1e-9);

        await invoke(cc => cc.stepHue({ stepMode: stepUp, stepSize: 10, transitionTime: 10, ...options }));

        expect(transitionOf("currentHue")?.changePerMs).closeTo((10 - 0.4) / 1000, 1e-9);

        await node.close();
    });

    it("computes the rate of MoveToHue from a fractional position", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentHue: 0 } });

        await invoke(cc => cc.moveHue({ moveMode: up, rate: 4, ...options }));
        await advance(150);
        expect(transitionOf("currentHue")?.currentValue).closeTo(0.4, 1e-9);

        await invoke(cc =>
            cc.moveToHue({ hue: 10, direction: ColorControl.Direction.Up, transitionTime: 10, ...options }),
        );

        expect(transitionOf("currentHue")?.changePerMs).closeTo((10 - 0.4) / 1000, 1e-9);

        await node.close();
    });

    it("computes the rate of MoveToSaturation from a fractional position", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentSaturation: 0 } });

        await invoke(cc => cc.moveSaturation({ moveMode: up, rate: 4, ...options }));
        await advance(150);
        expect(transitionOf("currentSaturation")?.currentValue).closeTo(0.4, 1e-9);

        await invoke(cc => cc.moveToSaturation({ saturation: 10, transitionTime: 10, ...options }));

        expect(transitionOf("currentSaturation")?.changePerMs).closeTo((10 - 0.4) / 1000, 1e-9);

        await node.close();
    });

    it("continues a downward hue move from a position across the start of the hue range", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentHue: 0 } });

        await invoke(cc => cc.moveHue({ moveMode: ColorControl.MoveMode.Down, rate: 4, ...options }));
        await advance(150);
        expect(endpoint.state.colorControl.currentHue).equals(0);

        await invoke(cc => cc.moveHue({ moveMode: ColorControl.MoveMode.Down, rate: 4, ...options }));

        expect(transitionOf("currentHue")?.currentValue).closeTo(254.6, 1e-9);

        await node.close();
    });

    it("continues an upward hue move from a position that rounds across the end of the hue range", async () => {
        const { node, endpoint, invoke, transitionOf } = await light();
        await endpoint.set({ colorControl: { currentHue: 234 } });

        await invoke(cc => cc.moveHue({ moveMode: up, rate: 205, ...options }));
        await advance(150);
        expect(endpoint.state.colorControl.currentHue).equals(0);

        await invoke(cc => cc.moveHue({ moveMode: up, rate: 100, ...options }));

        expect(transitionOf("currentHue")?.currentValue).closeTo(254.5, 1e-9);

        await node.close();
    });
});

describe("ColorControl stop", () => {
    before(MockTime.enable);

    it("reports zero remaining time on StopMoveStep", async () => {
        const { node, endpoint, reports, invoke } = await transitioningColorTemperature();

        await invoke(agent =>
            agent.colorControl.stopMoveStep({
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100, 0]);
        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("reports zero once where StopMoveStep ends several transitions", async () => {
        const { node, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 200,
                direction: ColorControl.Direction.Up,
                transitionTime: 200,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveToSaturation({
                saturation: 254,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([200]);

        await invoke(agent =>
            agent.colorControl.stopMoveStep({
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([200, 0]);

        await node.close();
    });

    it("reports zero remaining time on MoveColor with zero rates", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToColor({
                colorX: 32768,
                colorY: 19660,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveColor({
                rateX: 0,
                rateY: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100, 0]);
        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("reports zero remaining time on StopMoveStep without the ColorLoop feature", async () => {
        const { node, endpoint, reports, invoke } = await setupWithoutColorLoop();

        await invoke(agent =>
            agent.colorControl.moveToColorTemperature({
                colorTemperatureMireds: 370,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.stopMoveStep({
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100, 0]);
        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("clears the end time the application states on StopMoveStep", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });

        await endpoint.set({
            colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) },
        });

        expect(endpoint.state.colorControl.remainingTime).equals(100);

        await invoke(agent =>
            agent.colorControl.stopMoveStep({
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([0]);
        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);
        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("reports zero on StopMoveStep after a shorter saturation transition replaced a longer one beside a color loop", async () => {
        const { node, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        for (const transitionTime of [100, 10]) {
            await invoke(agent =>
                agent.colorControl.moveToSaturation({
                    saturation: 254,
                    transitionTime,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        }

        expect(reports).deep.equals([100, 10]);

        await invoke(agent => agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }));

        expect(reports).deep.equals([100, 10, 0]);

        await node.close();
    });

    it("stops the saturation, reports zero and keeps a color loop running on StopMoveStep", async () => {
        const { node, endpoint, reports, invoke } = await setup();
        const saturationReports = new Array<number>();
        endpoint.events.colorControl.currentSaturation$Changed!.online.on(value => {
            saturationReports.push(value);
        });

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveToSaturation({
                saturation: 254,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100]);

        await MockTime.advance(Millis(1500));
        await MockTime.yield();

        await invoke(agent =>
            agent.colorControl.stopMoveStep({
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100, 0]);
        expect(saturationReports.at(-1)).equals(endpoint.state.colorControl.currentSaturation);
        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

        const { enhancedCurrentHue, currentSaturation } = endpoint.state.colorControl;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).not.equals(enhancedCurrentHue);
        expect(endpoint.state.colorControl.currentSaturation).equals(currentSaturation);

        await node.close();
    });

    it("stops the color temperature movement and reports zero on MoveColorTemperature with MoveMode Stop", async () => {
        const { node, endpoint, reports, invoke } = await transitioningColorTemperature();

        await MockTime.advance(Millis(500));
        await MockTime.yield();

        await invoke(agent =>
            agent.colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const stoppedAt = endpoint.state.colorControl.colorTemperatureMireds;
        await MockTime.advance(Millis(2000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(stoppedAt);
        expect(reports.at(-1)).equals(0);
        expect(endpoint.state.colorControl.remainingTime).equals(0);

        await node.close();
    });

    it("clears the end time the application states on MoveColorTemperature with MoveMode Stop", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });

        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                transitionEndTime: Timestamp(Time.nowMs + 10_000),
            },
        });

        await invoke(agent =>
            agent.colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([0]);
        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);

        await node.close();
    });

    it("reports the saturation the application set before the remaining time on MoveSaturation with MoveMode Stop", async () => {
        const { node, endpoint, invoke } = await setup({ managedTransitionTimeHandling: false });
        const order = new Array<string>();
        endpoint.events.colorControl.currentSaturation$Changed!.online.on(value => {
            order.push(`saturation=${value}`);
        });
        endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
            order.push(`time=${value}`);
        });

        await endpoint.set({ colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) } });
        await endpoint.set({ colorControl: { currentSaturation: 50 } });
        await endpoint.set({ colorControl: { currentSaturation: 60 } });

        await invoke(agent =>
            agent.colorControl.moveSaturation({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(order).deep.equals(["saturation=50", "saturation=60", "time=0"]);

        await node.close();
    });

    it("keeps the end time the application states on MoveColorTemperature with MoveMode Stop in the hue color mode", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });
        const endTime = Timestamp(Time.nowMs + 10_000);
        await endpoint.set({ colorControl: { transitionEndTime: endTime } });

        await invoke(agent =>
            agent.colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.CurrentHueAndCurrentSaturation);
        expect(endpoint.state.colorControl.transitionEndTime).equals(endTime);
        expect(reports).deep.equals([]);

        await node.close();
    });

    it("holds back the report of a color value the Stop did not end on MoveHue with MoveMode Stop", async () => {
        const { node, endpoint, invoke } = await setup({ managedTransitionTimeHandling: false });
        const order = new Array<string>();
        endpoint.events.colorControl.currentX$Changed!.online.on(value => {
            order.push(`x=${value}`);
        });
        endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
            order.push(`time=${value}`);
        });

        await endpoint.set({ colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) } });
        await endpoint.set({ colorControl: { currentX: 100 } });
        await endpoint.set({ colorControl: { currentX: 200 } });

        await invoke(agent =>
            agent.colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(order).deep.equals(["x=100", "time=0"]);

        await node.close();
    });

    it("reports the saturation a stop hook writes before the remaining time on MoveSaturation with MoveMode Stop", async () => {
        MockTime.reset();
        const device = ExtendedColorLightDevice.with(FinalSaturationColorControlServer);
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(device, colorLightState(false));
        const order = new Array<string>();
        endpoint.events.colorControl.currentSaturation$Changed!.online.on(value => {
            order.push(`saturation=${value}`);
        });
        endpoint.events.colorControl.remainingTime$Changed!.online.on(value => {
            order.push(`time=${value}`);
        });

        await endpoint.set({ colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) } });
        await endpoint.set({ colorControl: { currentSaturation: 50 } });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).colorControl.moveSaturation({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(1500));

        expect(order).deep.equals(["saturation=50", "saturation=70", "time=0"]);

        await node.close();
    });

    it("stops hue and saturation and reports zero on MoveSaturation with MoveMode Stop", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToHueAndSaturation({
                hue: 200,
                saturation: 200,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveSaturation({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const { currentHue, currentSaturation } = endpoint.state.colorControl;
        await MockTime.advance(Millis(2000));
        await MockTime.yield();

        expect(reports).deep.equals([100, 0]);
        expect(endpoint.state.colorControl.currentHue).equals(currentHue);
        expect(endpoint.state.colorControl.currentSaturation).equals(currentSaturation);

        await node.close();
    });

    for (const [command, stop] of [
        [
            "MoveHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveHue({
                    moveMode: ColorControl.MoveMode.Stop,
                    rate: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "MoveSaturation",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveSaturation({
                    moveMode: ColorControl.MoveMode.Stop,
                    rate: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "EnhancedMoveHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.enhancedMoveHue({
                    moveMode: ColorControl.MoveMode.Stop,
                    rate: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
    ] as const) {
        it(`leaves the color mode and the color alone on ${command} with MoveMode Stop while idle`, async () => {
            const { node, endpoint, invoke } = await setup();

            await endpoint.set({
                colorControl: {
                    colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                    enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                    currentX: 20000,
                    currentY: 20000,
                    currentHue: 10,
                    currentSaturation: 10,
                },
            });

            await invoke(stop);

            const state = endpoint.state.colorControl;
            expect(state.colorMode).equals(ColorControl.ColorMode.CurrentXAndCurrentY);
            expect(state.enhancedColorMode).equals(ColorControl.EnhancedColorMode.CurrentXAndCurrentY);
            expect([state.currentX, state.currentY, state.currentHue, state.currentSaturation]).deep.equals([
                20000, 20000, 10, 10,
            ]);

            await node.close();
        });

        // A color loop has no end, so it adds nothing to the remaining time
        it(`stops the saturation, reports zero and keeps a color loop running on ${command} with MoveMode Stop`, async () => {
            const { node, endpoint, reports, invoke } = await setup();

            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags: { updateAction: true },
                    action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: 25,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
            await invoke(agent =>
                agent.colorControl.moveToSaturation({
                    saturation: 254,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );

            await invoke(stop);

            expect(reports).deep.equals([100, 0]);
            expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

            const { enhancedCurrentHue, currentSaturation } = endpoint.state.colorControl;
            await MockTime.advance(Millis(1000));
            await MockTime.yield();

            expect(endpoint.state.colorControl.enhancedCurrentHue).not.equals(enhancedCurrentHue);
            expect(endpoint.state.colorControl.currentSaturation).equals(currentSaturation);

            await node.close();
        });
    }

    for (const [command, stop] of [
        [
            "MoveHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveHue({
                    moveMode: ColorControl.MoveMode.Stop,
                    rate: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "EnhancedMoveHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.enhancedMoveHue({
                    moveMode: ColorControl.MoveMode.Stop,
                    rate: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
    ] as const) {
        it(`stops an enhanced hue transition and reports zero on ${command} with MoveMode Stop`, async () => {
            const { node, endpoint, reports, invoke } = await setup();

            await invoke(agent =>
                agent.colorControl.enhancedMoveToHue({
                    enhancedHue: 40000,
                    direction: ColorControl.Direction.Up,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
            await MockTime.advance(Millis(300));
            await MockTime.yield();

            await invoke(stop);

            const stoppedAt = endpoint.state.colorControl.enhancedCurrentHue;
            await MockTime.advance(Millis(2000));
            await MockTime.yield();

            expect(reports.at(-1)).equals(0);
            expect(endpoint.state.colorControl.enhancedCurrentHue).equals(stoppedAt);

            await node.close();
        });
    }

    it("clears the end time the application states on MoveHue with MoveMode Stop", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });

        await endpoint.set({
            colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) },
        });

        await invoke(agent =>
            agent.colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([0]);
        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);

        await node.close();
    });

    it("keeps hue and saturation moving on MoveColorTemperature with MoveMode Stop", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToSaturation({
                saturation: 254,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100]);

        const saturationBefore = endpoint.state.colorControl.currentSaturation;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.currentSaturation).not.equals(saturationBefore);

        await node.close();
    });

    it("clears the end time the application states on MoveSaturation with MoveMode Stop while a color loop runs", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        const transitionEndTime = Timestamp(Time.nowMs + 10_000);
        await endpoint.set({ colorControl: { transitionEndTime } });

        await invoke(agent =>
            agent.colorControl.moveSaturation({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);
        expect(reports).deep.equals([0]);
        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

        await node.close();
    });

    it("restarts a moving color loop with the new time where ColorLoopSet changes the time", async () => {
        const { node, endpoint, invoke } = await setup();

        for (const [updateFlags, time] of [
            [{ updateAction: true }, 25],
            [{ updateTime: true }, 100],
        ] as const) {
            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags,
                    action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                    direction: ColorControl.ColorLoopDirection.Decrement,
                    time,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        }

        await MockTime.advance(Millis(1000));
        await MockTime.yield();
        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        // A loop time of 100 s decrements the enhanced hue by 655 per second; 25 s would decrement it by 2621
        expect(hueBefore - endpoint.state.colorControl.enhancedCurrentHue).equals(655);

        await node.close();
    });

    for (const [command, move] of [
        [
            "MoveToHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveToHue({
                    hue: 200,
                    direction: ColorControl.Direction.Up,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "MoveHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveHue({
                    moveMode: ColorControl.MoveMode.Up,
                    rate: 10,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "StepHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.stepHue({
                    stepMode: ColorControl.StepMode.Up,
                    stepSize: 50,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "MoveToHueAndSaturation",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveToHueAndSaturation({
                    hue: 200,
                    saturation: 200,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "EnhancedMoveToHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.enhancedMoveToHue({
                    enhancedHue: 30000,
                    direction: ColorControl.Direction.Up,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "EnhancedMoveHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.enhancedMoveHue({
                    moveMode: ColorControl.MoveMode.Up,
                    rate: 1000,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "EnhancedStepHue",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.enhancedStepHue({
                    stepMode: ColorControl.StepMode.Up,
                    stepSize: 10000,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "EnhancedMoveToHueAndSaturation",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.enhancedMoveToHueAndSaturation({
                    enhancedHue: 30000,
                    saturation: 200,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
    ] as const) {
        it(`stops the hue movement of ${command} that replaced a color loop on StopMoveStep`, async () => {
            const { node, endpoint, invoke } = await setup();

            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags: { updateAction: true },
                    action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: 25,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
            await invoke(move);
            await invoke(agent => agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }));

            // A loop that still counted as moving would restart on a new loop time
            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags: { updateTime: true },
                    action: ColorControl.ColorLoopAction.Deactivate,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: 10,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );

            const { enhancedCurrentHue, currentHue } = endpoint.state.colorControl;
            await MockTime.advance(Millis(1000));
            await MockTime.yield();

            expect([
                endpoint.state.colorControl.enhancedCurrentHue,
                endpoint.state.colorControl.currentHue,
            ]).deep.equals([enhancedCurrentHue, currentHue]);

            await node.close();
        });
    }

    it("keeps a color loop started from ColorLoopStartEnhancedHue running on StopMoveStep", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromColorLoopStartEnhancedHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent => agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }));

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).not.equals(hueBefore);

        await node.close();
    });

    it("leaves the enhanced hue alone where ColorLoopSet changes the time after ColorLoopSet deactivated a color loop", async () => {
        const { node, endpoint, invoke } = await setup();

        for (const [updateFlags, action] of [
            [{ updateAction: true }, ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue],
            [{ updateAction: true }, ColorControl.ColorLoopAction.Deactivate],
            [{ updateTime: true }, ColorControl.ColorLoopAction.Deactivate],
        ] as const) {
            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags,
                    action,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: updateFlags.updateTime ? 10 : 25,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        }

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);

        await node.close();
    });

    it("leaves the enhanced hue alone where ColorLoopSet changes the time after a color mode switch stopped a color loop", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.moveToColor({
                colorX: 20000,
                colorY: 20000,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateTime: true },
                action: ColorControl.ColorLoopAction.Deactivate,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 10,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);
        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.CurrentXAndCurrentY);

        await node.close();
    });

    it("clears the end time the application states on StopMoveStep after MoveToHue replaced a color loop", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 200,
                direction: ColorControl.Direction.Up,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await endpoint.set({ colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) } });

        await invoke(agent => agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }));

        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);
        expect(reports).deep.equals([0]);

        await node.close();
    });

    it("clears the end time the application states on StopMoveStep after ColorLoopSet deactivated a color loop", async () => {
        const { node, endpoint, reports, invoke } = await setup({ managedTransitionTimeHandling: false });

        for (const action of [
            ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
            ColorControl.ColorLoopAction.Deactivate,
        ]) {
            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags: { updateAction: true },
                    action,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: 25,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
        }
        await endpoint.set({ colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) } });

        await invoke(agent => agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }));

        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);
        expect(reports).deep.equals([0]);

        await node.close();
    });

    it("clears the end time the application states on MoveColorTemperature with MoveMode Stop after a color mode switch stopped a color loop", async () => {
        const { node, endpoint, invoke } = await setup({ managedTransitionTimeHandling: false });

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.moveToColorTemperature({
                colorTemperatureMireds: 300,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await endpoint.set({ colorControl: { transitionEndTime: Timestamp(Time.nowMs + 10_000) } });

        await invoke(agent =>
            agent.colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);
        expect(endpoint.state.colorControl.transitionEndTime).equals(undefined);

        await node.close();
    });

    it("stops the x and y movement where a command switches the color mode", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToColor({
                colorX: 40000,
                colorY: 30000,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.moveToColorTemperature({
                colorTemperatureMireds: 300,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const { currentX, currentY } = endpoint.state.colorControl;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect([endpoint.state.colorControl.currentX, endpoint.state.colorControl.currentY]).deep.equals([
            currentX,
            currentY,
        ]);

        await node.close();
    });

    it("leaves the color mode and the color alone on MoveColorTemperature with MoveMode Stop while idle", async () => {
        const { node, endpoint, invoke } = await setup();

        await endpoint.set({ colorControl: { currentHue: 100, currentSaturation: 100 } });

        await invoke(agent =>
            agent.colorControl.moveColorTemperature({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const state = endpoint.state.colorControl;
        expect(state.colorMode).equals(ColorControl.ColorMode.CurrentHueAndCurrentSaturation);
        expect([state.currentHue, state.currentSaturation]).deep.equals([100, 100]);

        await node.close();
    });

    it("keeps the color temperature moving on MoveHue with MoveMode Stop", async () => {
        const { node, endpoint, reports, invoke } = await transitioningColorTemperature();

        await invoke(agent =>
            agent.colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100]);
        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.ColorTemperatureMireds);

        const miredsBefore = endpoint.state.colorControl.colorTemperatureMireds;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.colorTemperatureMireds).not.equals(miredsBefore);

        await node.close();
    });

    it("stops the saturation, reports zero and keeps a color loop running on MoveColor with zero rates", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveToSaturation({
                saturation: 254,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveColor({ rateX: 0, rateY: 0, optionsMask: {}, optionsOverride: {} }),
        );

        expect(reports).deep.equals([100, 0]);
        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

        const { enhancedCurrentHue, currentSaturation } = endpoint.state.colorControl;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).not.equals(enhancedCurrentHue);
        expect(endpoint.state.colorControl.currentSaturation).equals(currentSaturation);

        await node.close();
    });

    // A color mode switch ends the movement of the color loop while ColorLoopActive stays Active, as the CHIP SDK does,
    // although § 3.2.8.1 allows only ColorLoopSet to stop it
    it("stops the enhanced hue movement of a color loop where a command switches the color mode", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveToColor({
                colorX: 20000,
                colorY: 20000,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);
        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

        await node.close();
    });

    it("stops an enhanced hue movement that replaced a color loop on EnhancedMoveHue with MoveMode Stop", async () => {
        const { node, endpoint, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.enhancedMoveHue({
                moveMode: ColorControl.MoveMode.Down,
                rate: 1000,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.enhancedMoveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);

        await node.close();
    });

    it("stops an enhanced hue transition that replaced a color loop and reports zero on StopMoveStep", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.colorLoopSet({
                updateFlags: { updateAction: true },
                action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                direction: ColorControl.ColorLoopDirection.Increment,
                time: 25,
                startHue: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await invoke(agent =>
            agent.colorControl.enhancedMoveToHue({
                enhancedHue: 30000,
                direction: ColorControl.Direction.Up,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100]);

        await invoke(agent => agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }));

        expect(reports).deep.equals([100, 0]);

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(hueBefore);

        await node.close();
    });

    it("reports nothing and leaves the color alone on MoveHue with MoveMode Stop while idle in the hue mode", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await endpoint.set({ colorControl: { currentHue: 100, currentSaturation: 100 } });

        let changes = 0;
        endpoint.events.colorControl.currentHue$Changed.on(() => void changes++);
        endpoint.events.colorControl.currentSaturation$Changed.on(() => void changes++);

        await invoke(agent =>
            agent.colorControl.moveHue({
                moveMode: ColorControl.MoveMode.Stop,
                rate: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([]);
        expect(changes).equals(0);
        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.CurrentHueAndCurrentSaturation);

        await node.close();
    });

    for (const [command, stop] of [
        [
            "MoveColorTemperature with MoveMode Stop",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.moveColorTemperature({
                    moveMode: ColorControl.MoveMode.Stop,
                    rate: 0,
                    colorTemperatureMinimumMireds: 0,
                    colorTemperatureMaximumMireds: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
        ],
        [
            "StopMoveStep",
            (agent: Agent.Instance<typeof ColorLightDevice>) =>
                agent.colorControl.stopMoveStep({ optionsMask: {}, optionsOverride: {} }),
        ],
    ] as const) {
        it(`reports zero remaining time on ${command} after a color mode switch stopped a color loop`, async () => {
            const { node, endpoint, reports, invoke } = await setup();

            await invoke(agent =>
                agent.colorControl.colorLoopSet({
                    updateFlags: { updateAction: true },
                    action: ColorControl.ColorLoopAction.ActivateFromEnhancedCurrentHue,
                    direction: ColorControl.ColorLoopDirection.Increment,
                    time: 25,
                    startHue: 0,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );
            await invoke(agent =>
                agent.colorControl.moveToColorTemperature({
                    colorTemperatureMireds: 370,
                    transitionTime: 100,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );

            expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);
            expect(reports).deep.equals([100]);

            await invoke(stop);

            expect(reports).deep.equals([100, 0]);

            await node.close();
        });
    }

    it("reports the new hue before the end where MoveToHue replaces an enhanced hue transition", async () => {
        const { node, endpoint, events, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.enhancedMoveToHue({
                enhancedHue: 40000,
                direction: ColorControl.Direction.Up,
                transitionTime: 200,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.advance(Millis(1050));

        const enhancedHueReports = new Array<number>();
        endpoint.events.colorControl.enhancedCurrentHue$Changed!.online.on(
            value => void enhancedHueReports.push(value),
        );

        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 100,
                direction: ColorControl.Direction.Up,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.yield();

        expect(events.slice(-2).map(({ kind, value }) => `${kind}=${value}`)).deep.equals(["hue=100", "time=0"]);

        // The enhanced hue transition ended with the command, so its last value is not reported after the end
        const reportedBeforeEnd = enhancedHueReports.length;
        await MockTime.advance(Millis(2000));
        expect(enhancedHueReports.length).equals(reportedBeforeEnd);

        await node.close();
    });

    it("reports both new values before the end where MoveToHueAndSaturation replaces their transitions", async () => {
        const { node, endpoint, events, invoke } = await setup();

        endpoint.events.colorControl.currentSaturation$Changed.online.on(value => {
            events.push({ kind: "saturation", value, ms: Millis(0) });
        });

        await invoke(agent =>
            agent.colorControl.moveToHueAndSaturation({
                hue: 200,
                saturation: 200,
                transitionTime: 200,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.advance(Millis(1050));

        await invoke(agent =>
            agent.colorControl.moveToHueAndSaturation({
                hue: 100,
                saturation: 100,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.yield();

        const end = events.map(({ kind, value }) => `${kind}=${value}`).slice(-3);
        expect(end.slice(-1)).deep.equals(["time=0"]);
        expect(end.slice(0, 2).sort()).deep.equals(["hue=100", "saturation=100"]);

        await node.close();
    });

    it("leaves the rate limit of a moving hue alone where a command sets the saturation at once", async () => {
        const { node, endpoint, invoke } = await setup();

        const hueReportTimes = new Array<number>();
        endpoint.events.colorControl.currentHue$Changed.online.on(() => void hueReportTimes.push(Time.nowMs));

        const moveHue = () =>
            invoke(agent =>
                agent.colorControl.moveToHue({
                    hue: 200,
                    direction: ColorControl.Direction.Up,
                    transitionTime: 300,
                    optionsMask: {},
                    optionsOverride: {},
                }),
            );

        await moveHue();
        await MockTime.advance(Millis(500));
        await moveHue();
        await MockTime.advance(Millis(1550));

        await invoke(agent =>
            agent.colorControl.moveToSaturation({
                saturation: 100,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.advance(Millis(900));

        expect(endpoint.behaviors.internalsOf(ColorControlServer).transitions?.stateOf("currentHue")).not.undefined;
        for (let i = 1; i < hueReportTimes.length; i++) {
            expect(hueReportTimes[i] - hueReportTimes[i - 1]).greaterThanOrEqual(1000);
        }

        await node.close();
    });

    it("reports the converted saturation before the end where MoveToHue ends a color temperature transition", async () => {
        const { node, endpoint, events, invoke } = await setup();

        endpoint.events.colorControl.currentSaturation$Changed.online.on(value => {
            events.push({ kind: "saturation", value, ms: Millis(0) });
        });

        await invoke(agent =>
            agent.colorControl.moveToColorTemperature({
                colorTemperatureMireds: 370,
                transitionTime: 200,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.advance(Millis(1050));

        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 100,
                direction: ColorControl.Direction.Up,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );
        await MockTime.yield();

        const kinds = events.map(({ kind }) => kind);
        expect(kinds.at(-1)).equals("time");
        expect(kinds.lastIndexOf("saturation")).greaterThan(kinds.lastIndexOf("time", -2));
        expect(events.at(-1)?.value).equals(0);

        await node.close();
    });

    it("reports the end of level and hue transitions that one transaction replaces", async () => {
        MockTime.reset();
        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const state = colorLightState(true);
        const endpoint = await node.add(ColorLightDevice, {
            ...state,
            levelControl: { ...state.levelControl, managedTransitionTimeHandling: true },
        });

        const events = new Array<string>();
        endpoint.events.levelControl.remainingTime$Changed.online.on(value => void events.push(`level time=${value}`));
        endpoint.events.colorControl.remainingTime$Changed!.online.on(value => void events.push(`color time=${value}`));
        endpoint.events.levelControl.currentLevel$Changed.online.on(value => void events.push(`level=${value}`));
        endpoint.events.colorControl.currentHue$Changed.online.on(value => void events.push(`hue=${value}`));

        await node.online({ command: true }, async agent => {
            const { levelControl, colorControl } = endpoint.agentFor(agent.context);
            await levelControl.moveToLevel({ level: 1, transitionTime: 200, optionsMask: {}, optionsOverride: {} });
            await colorControl.moveToHue({
                hue: 200,
                direction: ColorControl.Direction.Up,
                transitionTime: 200,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.advance(Millis(1050));

        await node.online({ command: true }, async agent => {
            const { levelControl, colorControl } = endpoint.agentFor(agent.context);
            await levelControl.moveToLevel({ level: 100, transitionTime: 0, optionsMask: {}, optionsOverride: {} });
            await colorControl.moveToHue({
                hue: 100,
                direction: ColorControl.Direction.Up,
                transitionTime: 0,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await MockTime.yield();

        const end = events.slice(-4);
        expect(end.indexOf("level=100")).lessThan(end.indexOf("level time=0"));
        expect(end.indexOf("hue=100")).lessThan(end.indexOf("color time=0"));
        expect(end.indexOf("level=100")).greaterThanOrEqual(0);
        expect(end.indexOf("hue=100")).greaterThanOrEqual(0);

        await node.close();
    });

    // Characterization test: a color mode switch ends the transitions it replaces silently, so the remaining time the
    // client sees is the one the new transition states
    it("reports only the new remaining time where a command switches color mode", async () => {
        const { node, endpoint, reports, invoke } = await setup();

        await invoke(agent =>
            agent.colorControl.moveToHue({
                hue: 200,
                direction: ColorControl.Direction.Up,
                transitionTime: 200,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await invoke(agent =>
            agent.colorControl.moveToColorTemperature({
                colorTemperatureMireds: 370,
                transitionTime: 100,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(endpoint.state.colorControl.colorMode).equals(ColorControl.ColorMode.ColorTemperatureMireds);
        expect(reports).deep.equals([200, 100]);

        await node.close();
    });
});

async function transitioningColorTemperature() {
    const result = await setup();

    await result.invoke(agent =>
        agent.colorControl.moveToColorTemperature({
            colorTemperatureMireds: 370,
            transitionTime: 100,
            optionsMask: {},
            optionsOverride: {},
        }),
    );

    expect(result.endpoint.state.colorControl.remainingTime).greaterThan(0);

    return result;
}

describe("ColorControl step timing", () => {
    before(MockTime.enable);

    async function advance(ms: number) {
        for (let elapsed = 0; elapsed < ms; elapsed += 10) {
            await MockTime.resolve(MockTime.advance(10), { macrotasks: true });
        }
    }

    it("steps the hue down over the transition time", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({ colorControl: { currentHue: 200 } });

        await invoke(agent =>
            agent.colorControl.stepHue({
                stepMode: ColorControl.StepMode.Down,
                stepSize: 100,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await advance(1000);
        expect(endpoint.state.colorControl.currentHue).within(145, 155);
        await advance(1100);
        expect(endpoint.state.colorControl.currentHue).equals(100);

        await node.close();
    });

    it("steps the enhanced hue down over the transition time", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({
            colorControl: {
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                enhancedCurrentHue: 40000,
            },
        });

        await invoke(agent =>
            agent.colorControl.enhancedStepHue({
                stepMode: ColorControl.StepMode.Down,
                stepSize: 10000,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await advance(1000);
        expect(endpoint.state.colorControl.enhancedCurrentHue).within(34500, 35500);
        await advance(1100);
        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(30000);

        await node.close();
    });

    it("steps the saturation down over the transition time", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({ colorControl: { currentSaturation: 200 } });

        await invoke(agent =>
            agent.colorControl.stepSaturation({
                stepMode: ColorControl.StepMode.Down,
                stepSize: 100,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await advance(1000);
        expect(endpoint.state.colorControl.currentSaturation).within(145, 155);
        await advance(1100);
        expect(endpoint.state.colorControl.currentSaturation).equals(100);

        await node.close();
    });

    it("steps x down and y up over the transition time", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.CurrentXAndCurrentY,
                enhancedColorMode: ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
                currentX: 30000,
                currentY: 30000,
            },
        });

        await invoke(agent =>
            agent.colorControl.stepColor({
                stepX: -10000,
                stepY: 10000,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await advance(1000);
        expect(endpoint.state.colorControl.currentX).within(24500, 25500);
        expect(endpoint.state.colorControl.currentY).within(34500, 35500);
        await advance(1100);
        expect(endpoint.state.colorControl.currentX).equals(20000);
        expect(endpoint.state.colorControl.currentY).equals(40000);

        await node.close();
    });

    it("steps the color temperature down over the transition time", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({
            colorControl: {
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 300,
            },
        });

        await invoke(agent =>
            agent.colorControl.stepColorTemperature({
                stepMode: ColorControl.StepMode.Down,
                stepSize: 100,
                transitionTime: 20,
                colorTemperatureMinimumMireds: 0,
                colorTemperatureMaximumMireds: 0,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await advance(1000);
        expect(endpoint.state.colorControl.colorTemperatureMireds).within(245, 255);
        await advance(1100);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(200);

        await node.close();
    });

    it("moves the enhanced hue and saturation over the transition time", async () => {
        const { node, endpoint, invoke } = await setup();
        await endpoint.set({
            colorControl: {
                enhancedColorMode: ColorControl.EnhancedColorMode.EnhancedCurrentHueAndCurrentSaturation,
                enhancedCurrentHue: 10000,
                currentSaturation: 50,
            },
        });

        await invoke(agent =>
            agent.colorControl.enhancedMoveToHueAndSaturation({
                enhancedHue: 30000,
                saturation: 150,
                transitionTime: 20,
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        await advance(1000);
        expect(endpoint.state.colorControl.enhancedCurrentHue).within(19500, 20500);
        expect(endpoint.state.colorControl.currentSaturation).within(95, 105);
        await advance(1100);
        expect(endpoint.state.colorControl.enhancedCurrentHue).equals(30000);
        expect(endpoint.state.colorControl.currentSaturation).equals(150);

        await node.close();
    });
});
