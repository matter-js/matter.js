/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { Transitions } from "#behavior/Transitions.js";
import { ColorControlServer } from "#behaviors/color-control";
import { LevelControlServer } from "#behaviors/level-control";
import { ColorTemperatureLightDevice } from "#devices/color-temperature-light";
import { ExtendedColorLightDevice } from "#devices/extended-color-light";
import { MaybePromise, Time } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { ColorControl } from "@matter/types/clusters/color-control";
import { LevelControl } from "@matter/types/clusters/level-control";

/** Stops the transition itself before the default stop logic, as hardware that stops movement itself may. */
class SelfStoppingLevelControlServer extends LevelControlServer.with(
    LevelControl.Feature.OnOff,
    LevelControl.Feature.Lighting,
) {
    static stopsByName = false;

    override stopLogic(options?: LevelControl.Options): MaybePromise {
        const { transitions } = this.endpoint.behaviors.internalsOf(LevelControlServer);
        if (SelfStoppingLevelControlServer.stopsByName) {
            transitions?.stop("currentLevel");
        } else {
            transitions?.stop();
        }
        return super.stopLogic(options);
    }
}

/** Sends the transition steps to "hardware" and leaves the state to hardware feedback. */
class FeedbackTransitions<B extends Behavior> extends Transitions<B> {
    protected override applyUpdates(_behavior: B, changes: Partial<Transitions.StateOf<B>>) {
        return changes;
    }
}

class FeedbackLevelControlServer extends LevelControlServer.with(
    LevelControl.Feature.OnOff,
    LevelControl.Feature.Lighting,
) {
    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>) {
        return new FeedbackTransitions(this.endpoint, config);
    }
}

/** Counts how often the end of a coupled level transition reports the color temperature. */
function countReportsNow<B extends Behavior>(transitions: Transitions<B> | undefined) {
    let count = 0;
    if (transitions !== undefined) {
        const reportNow = transitions.reportNow.bind(transitions);
        transitions.reportNow = name => {
            count++;
            reportNow(name);
        };
    }
    return () => count;
}

async function coupledLight(
    options: LevelControl.Options,
    managedTransitionTimeHandling = false,
    device = ColorTemperatureLightDevice,
) {
    MockTime.reset();

    const node = await MockServerNode.createOnline(undefined, { device: undefined });

    const endpoint = await node.add(device, {
        onOff: { onOff: true },
        levelControl: { currentLevel: 254, options, managedTransitionTimeHandling },
        colorControl: {
            colorTempPhysicalMinMireds: 153,
            colorTempPhysicalMaxMireds: 370,
            colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
            enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
            colorTemperatureMireds: 300,
            coupleColorTempToLevelMinMireds: 200,
            startUpColorTemperatureMireds: null,
            numberOfPrimaries: 0,
        },
    });

    return { node, endpoint };
}

/** Advance in small increments, so each transition step completes before the next one is due, as it does in real time. */
async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
        await MockTime.resolve(MockTime.advance(Math.min(10, ms - elapsed)), { macrotasks: true });
    }
}

const REQUEST = { level: 1, transitionTime: null, optionsMask: {}, optionsOverride: {} };

/** What the coupling produces at the minimum level, which is the physical maximum in mireds. */
const MIREDS_AT_MIN_LEVEL = 370;

/** What the color temperature reads before any coupling, which no coupled level produces. */
const MIREDS_UNCOUPLED = 300;

/** What the coupling produces at the maximum level: coupleColorTempToLevelMinMireds. */
const MIREDS_AT_MAX_LEVEL = 200;

describe("LevelControl color temperature coupling", () => {
    before(MockTime.enable);

    it("couples a WithOnOff level change when the Options attribute asks for it", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff(REQUEST);
        });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("scales the color temperature between the coupling minimum and the physical maximum", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({ ...REQUEST, level: 128 });
        });

        // 370 - floor((370 - 200) * 128 / 254): the interpolation from coupleColorTempToLevelMinMireds, which a
        // regression that ignored that attribute would not produce
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(285);

        await node.close();
    });

    it("couples a WithOnOff step when the Options attribute asks for it", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stepWithOnOff({
                stepMode: LevelControl.StepMode.Down,
                stepSize: 126,
                transitionTime: null,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.levelControl.currentLevel).equals(128);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(285);

        await node.close();
    });

    it("couples a WithOnOff move when the Options attribute asks for it", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 254,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("couples every step of a managed transition", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });

        await advance(1000);

        const midTransition = endpoint.state.colorControl.colorTemperatureMireds!;
        expect(midTransition).greaterThan(MIREDS_AT_MAX_LEVEL);
        expect(midTransition).lessThan(MIREDS_AT_MIN_LEVEL);

        await advance(3000);

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("reports the coupled color temperature at most once per second until the level transition ends", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);

        const reportTimes = new Array<number>();
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(() => void reportTimes.push(Time.nowMs));

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await advance(4000);

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        // The last report is the end of the movement, which the rate limit does not cover
        for (let i = 1; i < reportTimes.length - 1; i++) {
            expect(reportTimes[i] - reportTimes[i - 1]).greaterThanOrEqual(1000);
        }

        await node.close();
    });

    it("reports the coupled color temperature when the level transition ends", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);

        const levelReports = new Array<{ value: number | null; at: number }>();
        const miredsReports = new Array<{ value: number | null; at: number }>();
        endpoint.events.levelControl.currentLevel$Changed.online.on(
            value => void levelReports.push({ value, at: Time.nowMs }),
        );
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(
            value => void miredsReports.push({ value, at: Time.nowMs }),
        );

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await advance(4000);

        const levelEnd = levelReports[levelReports.length - 1];
        expect(levelEnd.value).equals(1);
        expect(miredsReports[miredsReports.length - 1]).deep.equals({ value: MIREDS_AT_MIN_LEVEL, at: levelEnd.at });

        await node.close();
    });

    it("couples hardware feedback and reports the color temperature and OnOff with the level that ends the transition", async () => {
        const { node, endpoint } = await coupledLight(
            { coupleColorTempToLevel: true },
            true,
            ColorTemperatureLightDevice.with(FeedbackLevelControlServer),
        );

        await node.online({ command: true }, async agent => {
            await endpoint
                .agentFor(agent.context)
                .levelControl.moveToLevelWithOnOff({ ...REQUEST, level: 1, transitionTime: 20 });
        });
        await advance(3000);
        expect(endpoint.state.levelControl.currentLevel).equals(254);

        await endpoint.set({ levelControl: { currentLevel: 128 } });
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(285);
        expect(endpoint.state.onOff.onOff).equals(true);

        const reports = new Array<string>();
        endpoint.events.levelControl.currentLevel$Changed.online.on(value => void reports.push(`level=${value}`));
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(
            value => void reports.push(`mireds=${value}`),
        );
        endpoint.events.onOff.onOff$Changed.online.on(value => void reports.push(`onOff=${value}`));

        await endpoint.set({ levelControl: { currentLevel: 1 } });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);
        expect(endpoint.state.onOff.onOff).equals(false);
        expect(reports).include.members(["level=1", `mireds=${MIREDS_AT_MIN_LEVEL}`, "onOff=false"]);

        await node.close();
    });

    it("reports the coupled color temperature when a stop ends the level transition", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await advance(1550);

        const miredsReports = new Array<number | null>();
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(value => void miredsReports.push(value));

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.stopWithOnOff({ optionsMask: {}, optionsOverride: {} });
        });

        expect(miredsReports).deep.equals([endpoint.state.colorControl.colorTemperatureMireds]);

        await node.close();
    });

    for (const stopsByName of [false, true]) {
        it(`reports the coupled color temperature once when a stop hook stops ${stopsByName ? "the level transition" : "all transitions"} itself`, async () => {
            SelfStoppingLevelControlServer.stopsByName = stopsByName;
            const { node, endpoint } = await coupledLight(
                { coupleColorTempToLevel: true },
                true,
                ColorTemperatureLightDevice.with(SelfStoppingLevelControlServer),
            );

            await node.online({ command: true }, async agent => {
                await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                    moveMode: LevelControl.MoveMode.Down,
                    rate: 100,
                    optionsMask: {},
                    optionsOverride: {},
                });
            });
            await advance(1550);

            const reportsAtEnd = countReportsNow(endpoint.behaviors.internalsOf(ColorControlServer).transitions);
            const miredsReports = new Array<number | null>();
            endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(
                value => void miredsReports.push(value),
            );

            await node.online({ command: true }, async agent => {
                await endpoint
                    .agentFor(agent.context)
                    .levelControl.stopWithOnOff({ optionsMask: {}, optionsOverride: {} });
            });

            expect(miredsReports).deep.equals([endpoint.state.colorControl.colorTemperatureMireds]);
            expect(reportsAtEnd()).equals(1);

            await node.close();
        });
    }

    it("reports a color temperature transition at most once per second where an uncoupled level transition ends", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);
        await endpoint.set({ colorControl: { managedTransitionTimeHandling: true } });

        await node.online({ command: true }, async agent => {
            await endpoint
                .agentFor(agent.context)
                .levelControl.moveToLevel({ ...REQUEST, level: 1, transitionTime: 50 });
        });
        await advance(1050);

        const reportTimes = new Array<number>();
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(() => void reportTimes.push(Time.nowMs));

        await node.online({ command: true }, async agent => {
            const target = endpoint.agentFor(agent.context);
            await target.colorControl.moveToColorTemperature({
                colorTemperatureMireds: MIREDS_AT_MIN_LEVEL,
                transitionTime: 30,
                optionsMask: {},
                optionsOverride: {},
            });
            await target.levelControl.moveToLevel({
                ...REQUEST,
                level: 128,
                transitionTime: 15,
                optionsMask: { coupleColorTempToLevel: true },
                optionsOverride: { coupleColorTempToLevel: false },
            });
        });
        await advance(4000);

        expect(endpoint.state.levelControl.currentLevel).equals(128);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);
        expect(reportTimes.length).greaterThan(2);
        for (let i = 1; i < reportTimes.length - 1; i++) {
            expect(reportTimes[i] - reportTimes[i - 1]).greaterThanOrEqual(1000);
        }

        await node.close();
    });

    it("reports the coupled color temperature where a command without transition replaces the level transition", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);

        await node.online({ command: true }, async agent => {
            await endpoint
                .agentFor(agent.context)
                .levelControl.moveToLevel({ ...REQUEST, level: 1, transitionTime: 50 });
        });
        await advance(1050);

        const miredsReports = new Array<number | null>();
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(value => void miredsReports.push(value));

        await node.online({ command: true }, async agent => {
            await endpoint
                .agentFor(agent.context)
                .levelControl.moveToLevel({ ...REQUEST, level: 254, transitionTime: 0 });
        });

        expect(miredsReports).deep.equals([MIREDS_AT_MAX_LEVEL]);

        await node.close();
    });

    it("reports the coupled color temperature at the level transition end with more color control features", async () => {
        MockTime.reset();

        const node = await MockServerNode.createOnline(undefined, { device: undefined });
        const endpoint = await node.add(ExtendedColorLightDevice, {
            onOff: { onOff: true },
            levelControl: {
                currentLevel: 254,
                options: { coupleColorTempToLevel: true },
                managedTransitionTimeHandling: true,
            },
            colorControl: {
                colorTempPhysicalMinMireds: 153,
                colorTempPhysicalMaxMireds: 370,
                colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                colorTemperatureMireds: 300,
                coupleColorTempToLevelMinMireds: 200,
                startUpColorTemperatureMireds: null,
                numberOfPrimaries: 0,
            },
        });

        const levelReports = new Array<{ value: number | null; at: number }>();
        const miredsReports = new Array<{ value: number | null; at: number }>();
        endpoint.events.levelControl.currentLevel$Changed.online.on(
            value => void levelReports.push({ value, at: Time.nowMs }),
        );
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(
            value => void miredsReports.push({ value, at: Time.nowMs }),
        );

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveWithOnOff({
                moveMode: LevelControl.MoveMode.Down,
                rate: 100,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await advance(4000);

        const levelEnd = levelReports[levelReports.length - 1];
        expect(levelEnd.value).equals(1);
        expect(miredsReports[miredsReports.length - 1]).deep.equals({ value: MIREDS_AT_MIN_LEVEL, at: levelEnd.at });

        await node.close();
    });

    it("reports the coupled color temperature at most once per second while coupled level transitions replace each other", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true }, true);

        const reportTimes = new Array<number>();
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(() => void reportTimes.push(Time.nowMs));

        // A slider sends a new target every 200 ms
        for (let level = 240; level > 100; level -= 20) {
            await node.online({ command: true }, async agent => {
                await endpoint
                    .agentFor(agent.context)
                    .levelControl.moveToLevel({ ...REQUEST, level, transitionTime: 10 });
            });
            await advance(200);
        }
        await advance(2000);

        expect(reportTimes.length).greaterThan(2);
        for (let i = 1; i < reportTimes.length - 1; i++) {
            expect(reportTimes[i] - reportTimes[i - 1]).greaterThanOrEqual(1000);
        }

        await node.close();
    });

    it("leaves the report of a running color temperature transition to its end where the level asks to report it now", async () => {
        const { node, endpoint } = await coupledLight({}, true);
        await endpoint.set({ colorControl: { managedTransitionTimeHandling: true } });

        const reportTimes = new Array<number>();
        endpoint.events.colorControl.colorTemperatureMireds$Changed.online.on(() => void reportTimes.push(Time.nowMs));

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).colorControl.moveToColorTemperature({
                colorTemperatureMireds: MIREDS_AT_MAX_LEVEL,
                transitionTime: 30,
                optionsMask: {},
                optionsOverride: {},
            });
        });
        await advance(1950);

        endpoint.behaviors.internalsOf(ColorControlServer).transitions?.reportNow("colorTemperatureMireds");
        await advance(3000);

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MAX_LEVEL);
        expect(reportTimes.length).greaterThan(2);
        for (let i = 1; i < reportTimes.length - 1; i++) {
            expect(reportTimes[i] - reportTimes[i - 1]).greaterThanOrEqual(1000);
        }

        await node.close();
    });

    it("couples two level changes that share one transaction", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        // One coupling serves the whole transaction, and the level it acts on is the one the transaction settled on
        await node.online({ command: true }, async agent => {
            const levelControl = endpoint.agentFor(agent.context).levelControl;
            await levelControl.moveToLevelWithOnOff({ ...REQUEST, level: 128 });
            await levelControl.moveToLevelWithOnOff(REQUEST);
        });

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("leaves the color temperature where a later command in the transaction overrides the coupling off", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            const levelControl = endpoint.agentFor(agent.context).levelControl;

            await levelControl.moveToLevelWithOnOff({ ...REQUEST, level: 128 });

            // The second command's override is what the transaction commits, so the coupling the first command asked
            // for must not follow the level this one arrives at
            await levelControl.moveToLevelWithOnOff({
                ...REQUEST,
                optionsMask: { coupleColorTempToLevel: true },
                optionsOverride: { coupleColorTempToLevel: false },
            });
        });

        expect(endpoint.state.levelControl.currentLevel).equals(1);
        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_UNCOUPLED);

        await node.close();
    });

    it("couples where a later command in the transaction overrides the coupling on", async () => {
        const { node, endpoint } = await coupledLight({});

        await node.online({ command: true }, async agent => {
            const levelControl = endpoint.agentFor(agent.context).levelControl;

            await levelControl.moveToLevelWithOnOff({ ...REQUEST, level: 128 });

            await levelControl.moveToLevelWithOnOff({
                ...REQUEST,
                optionsMask: { coupleColorTempToLevel: true },
                optionsOverride: { coupleColorTempToLevel: true },
            });
        });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("waits for a transaction that holds the color temperature", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        let locked!: () => void;
        const lockHeld = new Promise<void>(resolve => (locked = resolve));

        let release!: () => void;
        const releaseLock = new Promise<void>(resolve => (release = resolve));

        const holder = node.online({ command: true }, async agent => {
            const { transaction } = agent.context;
            await transaction.addResources(endpoint.agentFor(agent.context).colorControl);
            await transaction.begin();
            locked();
            await releaseLock;
        });

        await MockTime.resolve(lockHeld, { macrotasks: true });

        // The level change now needs a lock another transaction holds, which a synchronous acquisition cannot have
        const coupled = node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff(REQUEST);
        });

        await MockTime.yield();
        release();

        await holder;
        await MockTime.resolve(coupled, { macrotasks: true });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    // Characterization: the commands without On/Off couple on the same terms, which is the parity the WithOnOff
    // variants must hold to
    it("couples a level change when the Options attribute asks for it", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevel(REQUEST);
        });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("leaves the color temperature alone where the Options attribute does not ask", async () => {
        const { node, endpoint } = await coupledLight({});

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff(REQUEST);
        });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_UNCOUPLED);

        await node.close();
    });

    it("honors an override that sets the coupling for one command", async () => {
        const { node, endpoint } = await coupledLight({});

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                ...REQUEST,
                optionsMask: { coupleColorTempToLevel: true },
                optionsOverride: { coupleColorTempToLevel: true },
            });
        });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_AT_MIN_LEVEL);

        await node.close();
    });

    it("honors an override that clears the coupling for one command", async () => {
        const { node, endpoint } = await coupledLight({ coupleColorTempToLevel: true });

        await node.online({ command: true }, async agent => {
            await endpoint.agentFor(agent.context).levelControl.moveToLevelWithOnOff({
                ...REQUEST,
                optionsMask: { coupleColorTempToLevel: true },
                optionsOverride: { coupleColorTempToLevel: false },
            });
        });

        expect(endpoint.state.colorControl.colorTemperatureMireds).equals(MIREDS_UNCOUPLED);

        await node.close();
    });
});
