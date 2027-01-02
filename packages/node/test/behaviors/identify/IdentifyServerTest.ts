/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { IdentifyServer } from "#behaviors/identify";
import { ContactSensorDevice } from "#devices/contact-sensor";
import { OnOffLightDevice } from "#devices/on-off-light";
import { Endpoint } from "#endpoint/Endpoint.js";
import { createPromise, LogLevel } from "@matter/general";
import { captureLog, interaction, MockServerNode, MockSite } from "@matter/node/testing";
import {
    ClusterId,
    CommandId,
    EndpointNumber,
    Status,
    TlvEnum,
    TlvField,
    type TlvInvokeResponseData,
    TlvObject,
    type TypeFromSchema,
} from "@matter/types";
import { Identify } from "@matter/types/clusters/identify";

const TlvTriggerEffectRequest = TlvObject({
    effectIdentifier: TlvField(0, TlvEnum<Identify.EffectIdentifier>()),
    effectVariant: TlvField(1, TlvEnum<Identify.EffectVariant>()),
});

const EFFECT = {
    effectIdentifier: Identify.EffectIdentifier.Blink,
    effectVariant: Identify.EffectVariant.Default,
};

describe("IdentifyServer", () => {
    describe("triggerEffect", () => {
        it("is unsupported on a device type that does not require it", async () => {
            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(ContactSensorDevice);

            expect(acceptedCommands(endpoint)).not.includes(Identify.commands.triggerEffect.id);

            const fabric = await node.addFabric();
            expect(await invokeStatus(node, fabric)).equals(Status.UnsupportedCommand);

            await node.close();
        });

        it("is supported on a device type that requires it", async () => {
            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(OnOffLightDevice);

            expect(acceptedCommands(endpoint)).includes(Identify.commands.triggerEffect.id);

            const effects = new Array<Identify.TriggerEffectRequest>();
            endpoint.eventsOf(IdentifyServer).effectTriggered.on(effect => {
                effects.push(effect);
            });

            const fabric = await node.addFabric();
            expect(await invokeStatus(node, fabric)).equals(Status.Success);
            expect(effects).deep.equals([EFFECT]);

            await node.close();
        });

        it("is supported when a device type requirement is applied manually", async () => {
            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(
                ContactSensorDevice.with(IdentifyServer.alter({ commands: { triggerEffect: { optional: false } } })),
            );

            expect(acceptedCommands(endpoint)).includes(Identify.commands.triggerEffect.id);

            await node.close();
        });

        it("remains locally invocable when withdrawn", async () => {
            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(ContactSensorDevice);

            expect(acceptedCommands(endpoint)).not.includes(Identify.commands.triggerEffect.id);

            const effects = new Array<Identify.TriggerEffectRequest>();
            endpoint.eventsOf(IdentifyServer).effectTriggered.on(effect => {
                effects.push(effect);
            });

            await endpoint.act(agent => agent.get(IdentifyServer).triggerEffect(EFFECT));

            expect(effects).deep.equals([EFFECT]);

            await node.close();
        });

        it("is supported when explicitly implemented", async () => {
            const effects = new Array<Identify.TriggerEffectRequest>();

            class MyIdentifyServer extends IdentifyServer {
                override triggerEffect(effect: Identify.TriggerEffectRequest) {
                    effects.push(effect);
                }
            }

            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(ContactSensorDevice.with(MyIdentifyServer));

            expect(acceptedCommands(endpoint)).includes(Identify.commands.triggerEffect.id);

            const fabric = await node.addFabric();
            expect(await invokeStatus(node, fabric)).equals(Status.Success);
            expect(effects).deep.equals([EFFECT]);

            await node.close();
        });

        it("remains supported when an implementation replaces the requirement-derived behavior", async () => {
            // A device type that requires the command installs a specialized IdentifyServer.  Replacing it with an
            // implementation of the base behavior discards that specialization, so the implementation itself must
            // preserve support
            class MyIdentifyServer extends IdentifyServer {
                override triggerEffect() {}
            }

            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(OnOffLightDevice.with(MyIdentifyServer));

            expect(acceptedCommands(endpoint)).includes(Identify.commands.triggerEffect.id);

            const fabric = await node.addFabric();
            expect(await invokeStatus(node, fabric)).equals(Status.Success);

            await node.close();
        });

        it("is supported when enabled", async () => {
            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(
                ContactSensorDevice.with(IdentifyServer.enable({ commands: { triggerEffect: true } })),
            );

            expect(acceptedCommands(endpoint)).includes(Identify.commands.triggerEffect.id);

            const fabric = await node.addFabric();
            expect(await invokeStatus(node, fabric)).equals(Status.Success);

            await node.close();
        });

        it("is supported when suppression is overridden", async () => {
            class MyIdentifyServer extends IdentifyServer {
                protected override suppressTriggerEffect() {}
            }

            const node = await MockServerNode.createOnline(undefined, { device: undefined });
            const endpoint = await node.add(ContactSensorDevice.with(MyIdentifyServer));

            expect(acceptedCommands(endpoint)).includes(Identify.commands.triggerEffect.id);

            await node.close();
        });
    });
});

describe("IdentifyServer countdown", () => {
    let node: MockServerNode;
    let endpoint: Endpoint;
    let log: string[];

    beforeEach(async () => {
        node = await MockServerNode.createOnline(undefined, { device: undefined });
        endpoint = await node.add(OnOffLightDevice);
        log = [];
        const events = endpoint.eventsOf(IdentifyServer);
        events.startIdentifying.on(() => {
            log.push("start");
        });
        events.stopIdentifying.on(() => {
            log.push("stop");
        });
        events.effectTriggered.on(({ effectIdentifier }) => {
            log.push(`effect ${Identify.EffectIdentifier[effectIdentifier]}`);
        });
        events.identifyTime$Changed.quiet.on(identifyTime => {
            log.push(`report ${identifyTime}`);
        });
    });

    afterEach(async () => {
        await node.close();
    });

    function identify(identifyTime: number) {
        return endpoint.act(agent => agent.get(IdentifyServer).identify({ identifyTime }));
    }

    function triggerEffect(effectIdentifier: Identify.EffectIdentifier) {
        return endpoint.act(agent =>
            agent
                .get(IdentifyServer)
                .triggerEffect({ effectIdentifier, effectVariant: Identify.EffectVariant.Default }),
        );
    }

    /** Lets `count` countdown steps happen; each one commits in its own transaction. */
    async function seconds(count: number) {
        for (let i = 0; i < count; i++) {
            const changed = new Promise(resolve =>
                endpoint.eventsOf(IdentifyServer).identifyTime$Changed.once(resolve),
            );
            await MockTime.advance(1000);
            await MockTime.resolve(changed);
        }
    }

    function stateOf() {
        const { identifyTime, isIdentifying } = endpoint.stateOf(IdentifyServer);
        return { identifyTime, isIdentifying };
    }

    it("counts down once a second and stops at 0", async () => {
        await identify(3);
        expect(stateOf()).deep.equals({ identifyTime: 3, isIdentifying: true });

        await seconds(2);
        expect(stateOf()).deep.equals({ identifyTime: 1, isIdentifying: true });

        await seconds(1);
        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });

        await MockTime.advance(2000);
        await MockTime.macrotasks;
        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["report 3", "start", "report 0", "stop"]);
    });

    it("continues the countdown from a new time without starting again", async () => {
        await identify(5);
        await seconds(1);
        await identify(10);
        await seconds(1);

        expect(stateOf()).deep.equals({ identifyTime: 9, isIdentifying: true });
        expect(log).deep.equals(["report 5", "start", "report 10"]);
    });

    it("stops at once on Identify with 0", async () => {
        await identify(5);
        await identify(0);

        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["report 5", "start", "report 0", "stop"]);
    });

    it("reports a new time written during the countdown at once", async () => {
        await identify(5);
        await seconds(1);
        await endpoint.setStateOf(IdentifyServer, { identifyTime: 30 });

        expect(stateOf()).deep.equals({ identifyTime: 30, isIdentifying: true });
        expect(log).deep.equals(["report 5", "start", "report 30"]);
    });

    it("finishes at the next countdown step on FinishEffect while identifying", async () => {
        await identify(10);
        await triggerEffect(Identify.EffectIdentifier.FinishEffect);
        expect(stateOf()).deep.equals({ identifyTime: 1, isIdentifying: true });

        await seconds(1);
        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["report 10", "start", "report 1", "report 0", "stop"]);
    });

    it("stops on StopEffect while identifying", async () => {
        await identify(10);
        await triggerEffect(Identify.EffectIdentifier.StopEffect);

        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["report 10", "start", "report 0", "stop"]);
    });

    it("stops identifying before it triggers another effect", async () => {
        await identify(10);
        await triggerEffect(Identify.EffectIdentifier.Blink);

        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["report 10", "start", "stop", "effect Blink", "report 0"]);
    });

    it("triggers effects in order when one ends the countdown in the same transaction", async () => {
        await identify(10);
        await endpoint.act(agent => {
            const identify = agent.get(IdentifyServer);
            identify.triggerEffect({ effectIdentifier: Identify.EffectIdentifier.Blink, effectVariant: 0 });
            identify.triggerEffect({ effectIdentifier: Identify.EffectIdentifier.Breathe, effectVariant: 0 });
        });

        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["report 10", "start", "stop", "effect Blink", "effect Breathe", "report 0"]);
    });

    it("stops identifying when the endpoint closes", async () => {
        await identify(10);
        using warnings = captureLog(LogLevel.WARN);

        await MockTime.resolve(endpoint.close());

        expect(log).deep.equals(["report 10", "start", "stop"]);
        expect(warnings.messages).deep.equals([]);
    });

    it("stops identifying at close without waiting for a transaction that holds the lock", async () => {
        await identify(10);
        const { promise: finishing, resolver: finish } = createPromise<void>();
        const holding = endpoint.act(async agent => {
            await agent.context.transaction.lock(agent.get(IdentifyServer));
            await finishing;
        });
        using warnings = captureLog(LogLevel.WARN);

        await MockTime.resolve(endpoint.behaviors.close());
        expect(log).deep.equals(["report 10", "start", "stop"]);
        expect(warnings.messages).deep.equals([]);

        finish();
        await expect(MockTime.resolve(holding)).rejectedWith("Datasource not yet initialized");
    });

    it("stops identifying at close when the start has not finished its commit", async () => {
        const { promise: finishing, resolver: finish } = createPromise<void>();
        endpoint.eventsOf(IdentifyServer).identifyTime$Changed.on(() => finishing);
        const identified = identify(10);
        await MockTime.macrotask;
        expect(log).deep.equals(["report 10", "start"]);

        const closed = endpoint.behaviors.close();
        await MockTime.macrotask;
        finish();
        await MockTime.resolve(Promise.all([identified, closed]));

        expect(log).deep.equals(["report 10", "start", "stop"]);
    });

    it("stops identifying when the endpoint is erased", async () => {
        await identify(10);

        await MockTime.resolve(endpoint.erase());

        expect(log).deep.equals(["report 10", "start", "stop"]);
    });

    it("closes without a stop event when not identifying", async () => {
        using warnings = captureLog(LogLevel.WARN);

        await MockTime.resolve(endpoint.close());

        expect(log).deep.equals([]);
        expect(warnings.messages).deep.equals([]);
    });

    it("triggers an effect that ends a countdown started in the same transaction", async () => {
        await endpoint.act(agent => {
            const identify = agent.get(IdentifyServer);
            identify.identify({ identifyTime: 10 });
            identify.triggerEffect({ effectIdentifier: Identify.EffectIdentifier.Blink, effectVariant: 0 });
        });

        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["effect Blink"]);
    });

    it("keeps counting down when the transaction of an effect rolls back", async () => {
        await identify(10);
        await expect(
            endpoint.act(async agent => {
                await agent.get(IdentifyServer).triggerEffect({
                    effectIdentifier: Identify.EffectIdentifier.Blink,
                    effectVariant: Identify.EffectVariant.Default,
                });
                throw new Error("rolled back");
            }),
        ).rejectedWith("rolled back");
        await seconds(1);

        expect(stateOf()).deep.equals({ identifyTime: 9, isIdentifying: true });
        expect(log).deep.equals(["report 10", "start", "stop", "effect Blink"]);
    });

    it("reports a new time after a countdown step was refused", async () => {
        await identify(10);
        let refuse = true;
        endpoint.eventsOf(IdentifyServer).identifyTime$Changing.on(() => {
            if (refuse) {
                refuse = false;
                throw new Error("refused");
            }
        });
        await MockTime.advance(1000);
        await MockTime.resolve(endpoint.setStateOf(IdentifyServer, { identifyTime: 20 }));

        expect(stateOf()).deep.equals({ identifyTime: 20, isIdentifying: true });
        expect(log).deep.equals(["report 10", "start", "report 20"]);
    });

    it("triggers FinishEffect and StopEffect when not identifying", async () => {
        await triggerEffect(Identify.EffectIdentifier.FinishEffect);
        await triggerEffect(Identify.EffectIdentifier.StopEffect);

        expect(stateOf()).deep.equals({ identifyTime: 0, isIdentifying: false });
        expect(log).deep.equals(["effect FinishEffect", "effect StopEffect"]);
    });
});

describe("IdentifyServer startup", () => {
    const light = (identifyTime?: number) =>
        new Endpoint(OnOffLightDevice, {
            id: "light",
            number: 1,
            ...(identifyTime === undefined ? {} : { identify: { identifyTime } }),
        });

    async function start(site: MockSite, identifyTime?: number) {
        const node = await MockTime.resolve(site.addNode(undefined, { id: "device", device: light(identifyTime) }), {
            macrotasks: true,
        });
        const endpoint = node.parts.get("light")!;
        const log = new Array<string>();
        const events = endpoint.eventsOf(IdentifyServer);
        events.startIdentifying.on(() => {
            log.push("start");
        });
        events.stopIdentifying.on(() => {
            log.push("stop");
        });
        events.identifyTime$Changed.on(identifyTime => {
            log.push(`change ${identifyTime}`);
        });

        return {
            node,
            endpoint,
            log,
            async idle() {
                await MockTime.advance(2000);
                await MockTime.macrotasks;
                return endpoint.stateOf(IdentifyServer).identifyTime;
            },
        };
    }

    it("resets a stored IdentifyTime to 0 on restart", async () => {
        await using site = new MockSite();
        const stored = () => {
            const storage = site.storageFor("device");
            const key = Object.keys(storage).find(key => key.endsWith(".light.identify"));
            return key === undefined ? undefined : storage[key].identifyTime;
        };

        const first = await start(site);
        await MockTime.resolve(first.endpoint.act(agent => agent.get(IdentifyServer).identify({ identifyTime: 30 })));
        await MockTime.resolve(first.node.close(), { macrotasks: true });
        expect(stored()).equals(30);

        const second = await start(site);
        expect(await second.idle()).equals(0);
        expect(second.endpoint.stateOf(IdentifyServer).isIdentifying).equals(false);
        expect(second.log).deep.equals([]);
        expect(stored()).equals(0);
    });

    it("resets an IdentifyTime given at construction to 0", async () => {
        await using site = new MockSite();

        const { log, idle } = await start(site, 5);
        expect(await idle()).equals(0);
        expect(log).deep.equals([]);
    });
});

function acceptedCommands(endpoint: Endpoint) {
    return endpoint.globalsOf(IdentifyServer).acceptedCommandList;
}

async function invokeStatus(node: MockServerNode, fabric: Awaited<ReturnType<MockServerNode["addFabric"]>>) {
    let sent: undefined | TypeFromSchema<typeof TlvInvokeResponseData>;
    await interaction.invoke(
        node,
        fabric,
        {
            commandPath: {
                endpointId: EndpointNumber(1),
                clusterId: ClusterId(Identify.id),
                commandId: CommandId(Identify.commands.triggerEffect.id),
            },
            commandFields: TlvTriggerEffectRequest.encodeTlv(EFFECT),
        },
        response => {
            sent = response;
        },
    );
    return sent?.status?.status?.status;
}
