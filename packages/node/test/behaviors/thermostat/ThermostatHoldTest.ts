/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Behavior } from "#behavior/Behavior.js";
import { ThermostatServer } from "#behaviors/thermostat";
import { ThermostatDevice } from "#devices/thermostat";
import { Endpoint } from "#endpoint/index.js";
import { Environment, Minutes, MockStorageService, Seconds, StorageService, Time, Timestamp } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { Write } from "@matter/protocol";
import { EndpointNumber, Status } from "@matter/types";
import { Thermostat } from "@matter/types/clusters/thermostat";
import { onlyStatus, writeAsController } from "../localization-write.js";

const HeatingServer = ThermostatServer.with("Heating");
const { SetpointHoldOn, SetpointHoldOff } = Thermostat.TemperatureSetpointHold;

class UnsynchronizedServer extends HeatingServer {
    override hasSynchronizedTime() {
        return false;
    }
}

/** Nodes created with the same environment share their storage, so the second one is a restart of the first */
async function online(
    thermostat: Record<string, unknown> = {},
    server: Behavior.Type = HeatingServer,
    environment?: Environment,
) {
    const device = new Endpoint(ThermostatDevice.with(server), {
        id: "thermostat",
        number: 1,
        thermostat: {
            controlSequenceOfOperation: Thermostat.ControlSequenceOfOperation.HeatingOnly,
            systemMode: Thermostat.SystemMode.Heat,
            temperatureSetpointHold: SetpointHoldOff,
            temperatureSetpointHoldDuration: null,
            setpointHoldExpiryTimestamp: null,
            ...thermostat,
        },
    });
    const restartable = environment === undefined ? {} : { id: "hold-node", environment };
    const node = await MockServerNode.createOnline(undefined, { device, ...restartable });

    return {
        node,
        set: (values: Record<string, unknown>) =>
            MockTime.resolve(device.setStateOf(HeatingServer, values), { macrotasks: true }),
        expiry: () => device.stateOf(HeatingServer).setpointHoldExpiryTimestamp,
        [Symbol.asyncDispose]: () => node.close(),
    };
}

function inMinutes(minutes: number) {
    return Timestamp.toSeconds(Time.nowMs) + Seconds.of(Minutes(minutes));
}

describe("Thermostat setpoint hold", () => {
    before(() => {
        MockTime.init();
    });

    it("sets the expiry when a hold with a duration starts", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 });
        expect(ctx.expiry()).equals(null);

        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });

        expect(ctx.expiry()).equals(inMinutes(30));
    });

    it("sets the expiry when one transaction changes the hold and the duration", async () => {
        await using ctx = await online();

        await ctx.set({ temperatureSetpointHold: SetpointHoldOn, temperatureSetpointHoldDuration: 30 });

        expect(ctx.expiry()).equals(inMinutes(30));
    });

    it("computes the expiry from the current time when the duration changes during a hold", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 });
        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });
        await MockTime.advance(Minutes(10));

        await ctx.set({ temperatureSetpointHoldDuration: 60 });

        expect(ctx.expiry()).equals(inMinutes(60));
    });

    it("keeps the expiry when the current values are written again", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 });
        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });
        const expiry = ctx.expiry();
        await MockTime.advance(Minutes(10));

        await ctx.set({ temperatureSetpointHold: SetpointHoldOn, temperatureSetpointHoldDuration: 30 });

        expect(ctx.expiry()).equals(expiry);
    });

    it("clears the expiry when the duration becomes null during a hold", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 });
        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });

        await ctx.set({ temperatureSetpointHoldDuration: null });

        expect(ctx.expiry()).equals(null);
    });

    it("clears the expiry when the hold ends", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 });
        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });

        await ctx.set({ temperatureSetpointHold: SetpointHoldOff });

        expect(ctx.expiry()).equals(null);
    });

    it("clears an earlier expiry when a hold without a duration starts", async () => {
        await using ctx = await online();
        await ctx.set({ setpointHoldExpiryTimestamp: inMinutes(5) });

        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });

        expect(ctx.expiry()).equals(null);
    });

    it("keeps the expiry null when the duration changes without a hold", async () => {
        await using ctx = await online();

        await ctx.set({ temperatureSetpointHoldDuration: 30 });

        expect(ctx.expiry()).equals(null);
    });

    it("keeps the expiry null without synchronized time", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 }, UnsynchronizedServer);

        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });

        expect(ctx.expiry()).equals(null);
    });

    it("sets the expiry when a controller writes the hold", async () => {
        await using ctx = await online({ temperatureSetpointHoldDuration: 30 });

        const result = await writeAsController(
            ctx.node,
            Write(
                Write.Attribute({
                    endpoint: EndpointNumber(1),
                    cluster: Thermostat,
                    attributes: "temperatureSetpointHold",
                    value: SetpointHoldOn,
                }),
            ),
        );

        expect(onlyStatus(result)).equals(Status.Success);
        expect(ctx.expiry()).equals(inMinutes(30));
    });

    it("does not add the attribute when the application did not enable it", async () => {
        await using ctx = await online({ setpointHoldExpiryTimestamp: undefined, temperatureSetpointHoldDuration: 30 });

        await ctx.set({ temperatureSetpointHold: SetpointHoldOn });

        expect(ctx.expiry()).equals(undefined);
    });

    describe("at startup", () => {
        it("sets the expiry of a timed hold that has none", async () => {
            await using ctx = await online({
                temperatureSetpointHold: SetpointHoldOn,
                temperatureSetpointHoldDuration: 60,
            });

            expect(ctx.expiry()).equals(inMinutes(60));
        });

        it("keeps the expiry of a timed hold null without synchronized time", async () => {
            await using ctx = await online(
                { temperatureSetpointHold: SetpointHoldOn, temperatureSetpointHoldDuration: 60 },
                UnsynchronizedServer,
            );

            expect(ctx.expiry()).equals(null);
        });

        it("clears the expiry when the hold is off", async () => {
            await using ctx = await online({
                temperatureSetpointHoldDuration: 60,
                setpointHoldExpiryTimestamp: inMinutes(5),
            });

            expect(ctx.expiry()).equals(null);
        });

        it("clears the expiry of a hold without a duration", async () => {
            await using ctx = await online({
                temperatureSetpointHold: SetpointHoldOn,
                setpointHoldExpiryTimestamp: inMinutes(5),
            });

            expect(ctx.expiry()).equals(null);
        });

        for (const [name, offline, server] of [
            ["a running hold", 10, HeatingServer],
            ["a hold that ended while the node was offline", 45, HeatingServer],
            ["a running hold without synchronized time", 10, UnsynchronizedServer],
        ] as const) {
            it(`keeps the stored expiry of ${name}`, async () => {
                const environment = new Environment("test");
                environment.set(StorageService, new MockStorageService(environment));
                let expiry;
                {
                    await using ctx = await online({}, HeatingServer, environment);
                    await ctx.set({ temperatureSetpointHold: SetpointHoldOn, temperatureSetpointHoldDuration: 30 });
                    expiry = ctx.expiry();
                    expect(expiry).equals(inMinutes(30));
                }
                await MockTime.advance(Minutes(offline));

                await using restarted = await online({}, server, environment);

                expect(restarted.expiry()).equals(expiry);
            });
        }
    });
});
