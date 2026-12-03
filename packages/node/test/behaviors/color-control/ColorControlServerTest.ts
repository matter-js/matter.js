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
import { Duration, MaybePromise, Millis, Time, Timespan, Timestamp } from "@matter/general";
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

    // The attribute the color loop carve-out consults is absent without the feature, so it reads undefined rather
    // than Inactive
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

    it("leaves the remaining time alone on StopMoveStep while a color loop runs", async () => {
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

        expect(reports).deep.equals([100]);

        await invoke(agent =>
            agent.colorControl.stopMoveStep({
                optionsMask: {},
                optionsOverride: {},
            }),
        );

        expect(reports).deep.equals([100]);
        expect(endpoint.state.colorControl.colorLoopActive).equals(ColorControl.ColorLoopActive.Active);

        const hueBefore = endpoint.state.colorControl.enhancedCurrentHue;
        await MockTime.advance(Millis(1000));
        await MockTime.yield();

        expect(endpoint.state.colorControl.enhancedCurrentHue).not.equals(hueBefore);

        await node.close();
    });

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
