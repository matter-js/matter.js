/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { BooleanStateServer } from "#behaviors/boolean-state";
import { IdentifyServer } from "#behaviors/identify";
import { OnOffClient, OnOffServer } from "#behaviors/on-off";
import { PowerSourceBehavior } from "#behaviors/power-source";
import { OnOffLightDevice } from "#devices/on-off-light";
import type { Endpoint } from "#endpoint/Endpoint.js";
import { ProtocolService } from "#node/integration/ProtocolService.js";
import { createPromise, InternalError, Lifecycle, LogLevel, type MaybePromise, Observable } from "@matter/general";
import { captureLog, MockSite } from "@matter/node/testing";

describe("BehaviorBacking", () => {
    before(() => {
        MockTime.init();
    });

    describe("close", () => {
        /** A light whose behavior reacts to its own state, so closing has to wait for its reactors. */
        class ReactingOnOffServer extends OnOffServer {
            override async initialize() {
                await super.initialize();
                this.reactTo(this.events.onOff$Changed, this.react);
            }

            react(): void | Promise<void> {}
        }

        async function start(site: MockSite, ...types: Behavior.Type[]) {
            const device = { type: OnOffLightDevice.with(...types), id: "light" };
            const node = await MockTime.resolve(site.addNode(undefined, { id: "device", device }), {
                macrotasks: true,
            });
            const light = node.parts.get("light")!;
            return {
                light,
                backing: light.behaviors.backingFor(OnOffServer),
                stored(behavior: string) {
                    const storage = site.storageFor("device");
                    const key = Object.keys(storage).find(key => key.endsWith(`.light.${behavior}`));
                    return key === undefined ? undefined : storage[key];
                },
            };
        }

        it("stores and announces state written during disposal", async () => {
            class WritingServer extends ReactingOnOffServer {
                override async [Symbol.asyncDispose]() {
                    this.state.onOff = !this.state.onOff;
                    await super[Symbol.asyncDispose]();
                }
            }

            await using site = new MockSite();
            const { light, backing, stored } = await start(site, WritingServer);
            const announced = new Array<boolean>();
            light.eventsOf(OnOffServer).onOff$Changed.on(onOff => {
                announced.push(onOff);
            });
            using warnings = captureLog(LogLevel.WARN);

            await MockTime.resolve(light.close(), { macrotasks: true });

            expect(warnings.messages).deep.equals([]);
            expect(announced).deep.equals([true]);
            expect(stored("onOff")?.onOff).equals(true);
            expect(backing.maybeDatasource).equals(undefined);
        });

        it("rolls back the state of a disposal that fails", async () => {
            class FailingServer extends ReactingOnOffServer {
                override async [Symbol.asyncDispose]() {
                    this.state.onOff = true;
                    await super[Symbol.asyncDispose]();
                    throw new InternalError("disposal failed");
                }
            }

            await using site = new MockSite();
            const { light, backing, stored } = await start(site, FailingServer);
            using warnings = captureLog(LogLevel.WARN);

            await MockTime.resolve(light.close(), { macrotasks: true });

            expect(
                warnings.messages.filter(text => /Error disposing .*light\.onOff.*disposal failed/.test(text)),
            ).length(1);
            expect(stored("onOff")?.onOff).not.equals(true);
            expect(backing.status).equals(Lifecycle.Status.Destroyed);
            expect(backing.maybeDatasource).equals(undefined);
        });

        it("keeps the final state of one behavior when that of another is refused", async () => {
            class WritingServer extends ReactingOnOffServer {
                override async [Symbol.asyncDispose]() {
                    this.state.onOff = true;
                    await super[Symbol.asyncDispose]();
                }
            }
            class WritingIdentifyServer extends IdentifyServer {
                override async [Symbol.asyncDispose]() {
                    this.state.identifyTime = 7;
                    await super[Symbol.asyncDispose]();
                }
            }

            await using site = new MockSite();
            const { light, backing, stored } = await start(site, WritingServer, WritingIdentifyServer);
            light.eventsOf(OnOffServer).onOff$Changing.on(() => {
                throw new InternalError("write refused");
            });
            const backings = [...light.behaviors].map(type => light.behaviors.backingFor(type));
            using warnings = captureLog(LogLevel.WARN);

            await MockTime.resolve(light.close(), { macrotasks: true });

            expect(backings.map(({ status }) => status)).deep.equals(backings.map(() => Lifecycle.Status.Destroyed));
            expect(warnings.messages.filter(text => /Error disposing .*light\.onOff.*write refused/.test(text))).length(
                1,
            );
            expect(stored("onOff")?.onOff).not.equals(true);
            expect(stored("identify")?.identifyTime).equals(7);
            expect(backing.maybeDatasource).equals(undefined);
        });

        it("keeps state available to a reaction that is still running", async () => {
            let finish!: () => void;
            const finishing = new Promise<void>(resolve => (finish = resolve));
            await using site = new MockSite();
            const { light, backing } = await start(site, ReactingOnOffServer);
            const trigger = Observable<[], MaybePromise>();
            let seen: unknown;
            backing.reactTo(trigger, async () => {
                await finishing;
                seen = light.behaviors.maybeStateOf("onOff")?.onOff;
            });
            const reacted = trigger.emit();

            const closed = light.behaviors.close();
            await MockTime.macrotask;
            finish();
            await MockTime.resolve(Promise.all([reacted, closed]), { macrotasks: true });

            expect(seen).equals(false);
        });

        it("keeps state available to a running reaction of a behavior that failed to initialize", async () => {
            const trigger = Observable<[], MaybePromise>();
            const { promise: finishing, resolver: finish } = createPromise<void>();
            let seen: unknown;
            let disposed = false;
            class BrokenServer extends Behavior {
                static override readonly id = "broken";
                static override readonly early = true;

                override initialize() {
                    this.reactTo(trigger, this.#react);
                    throw new InternalError("initialization failed");
                }

                async #react() {
                    const { behaviors } = this.endpoint;
                    await finishing;
                    seen = behaviors.maybeStateOf("broken");
                }

                override [Symbol.asyncDispose]() {
                    disposed = true;
                }
            }

            await using site = new MockSite();
            const { light } = await start(site, ReactingOnOffServer);
            light.behaviors.inject(BrokenServer);
            const reacted = trigger.emit();

            const closed = light.behaviors.close();
            await MockTime.macrotask;
            finish();
            await MockTime.resolve(Promise.all([reacted, closed]), { macrotasks: true });

            expect(seen).not.equals(undefined);
            expect(disposed).equals(false);
        });

        it("disposes a behavior that finishes initialization during close", async () => {
            const { promise: initializing, resolver: initialized } = createPromise<void>();
            const log = new Array<string>();
            class SlowServer extends Behavior {
                static override readonly id = "slow";
                static override readonly early = true;

                override async initialize() {
                    await initializing;
                    log.push("initialized");
                }

                override [Symbol.asyncDispose]() {
                    log.push("disposed");
                }
            }

            await using site = new MockSite();
            const { light } = await start(site, ReactingOnOffServer);
            light.behaviors.inject(SlowServer);

            const closed = light.behaviors.close();
            await MockTime.macrotask;
            initialized();
            await MockTime.resolve(closed, { macrotasks: true });

            expect(log).deep.equals(["initialized", "disposed"]);
        });

        for (const [what, close] of [
            ["its behaviors close", (light: Endpoint) => light.behaviors.close()],
            ["the endpoint closes", (light: Endpoint) => light.close()],
        ] as const) {
            it(`removes a cluster that finishes initialization while ${what} from the protocol`, async () => {
                const { promise: initializing, resolver: initialized } = createPromise<void>();
                class SlowBooleanStateServer extends BooleanStateServer {
                    static override readonly early = true;

                    override async initialize() {
                        await initializing;
                    }
                }

                await using site = new MockSite();
                const { light } = await start(site, ReactingOnOffServer);
                const { protocol } = light.env.get(ProtocolService);
                const { number } = light;
                light.behaviors.inject(SlowBooleanStateServer);
                expect(protocol[number]).not.equals(undefined);

                const closed = close(light);
                await MockTime.macrotask;
                initialized();
                await MockTime.resolve(closed, { macrotasks: true });

                expect(protocol[number]).equals(undefined);
            });
        }

        it("keeps a cluster registered when a refused second behavior for it closes", async () => {
            class DuplicateOnOffServer extends OnOffServer {
                static override readonly early = true;
            }
            // The id type is the literal "onOff", so a second behavior for the cluster needs its id set at runtime
            Object.defineProperty(DuplicateOnOffServer, "id", { value: "duplicateOnOff" });

            await using site = new MockSite();
            const { light } = await start(site, ReactingOnOffServer);
            const { protocol } = light.env.get(ProtocolService);
            using errors = captureLog(LogLevel.ERROR);
            light.behaviors.inject(DuplicateOnOffServer);
            await MockTime.macrotask;
            expect(errors.messages.filter(text => text.includes("two behaviors for cluster")).length).above(0);

            await MockTime.resolve(Promise.resolve(light.behaviors.drop("duplicateOnOff")), { macrotasks: true });

            expect(protocol[light.number]?.[OnOffServer.cluster.id]).not.equals(undefined);
        });

        it("disposes a behavior whose state is invalid after initialization", async () => {
            let disposed = false;
            // Has no status, order or description, which are mandatory
            class InvalidPowerSourceServer extends PowerSourceBehavior {
                static override readonly early = true;

                override async [Symbol.asyncDispose]() {
                    disposed = true;
                }
            }

            await using site = new MockSite();
            const { light } = await start(site, ReactingOnOffServer);
            using errors = captureLog(LogLevel.ERROR);
            light.behaviors.inject(InvalidPowerSourceServer);
            await MockTime.macrotask;
            expect(errors.messages.length).above(0);

            await MockTime.resolve(light.behaviors.close(), { macrotasks: true });

            expect(disposed).equals(true);
        });

        it("does not reactivate a closed behavior when a second close starts", async () => {
            const { promise: finishing, resolver: finish } = createPromise<void>();
            let initialized = 0;
            class FirstServer extends Behavior {
                static override readonly id = "first";
                static override readonly early = true;

                override initialize() {
                    initialized++;
                }
            }
            class SecondServer extends Behavior {
                static override readonly id = "second";
                static override readonly early = true;

                override async [Symbol.asyncDispose]() {
                    await finishing;
                    this.agent.get(FirstServer);
                }
            }

            await using site = new MockSite();
            const { light } = await start(site, ReactingOnOffServer);
            light.behaviors.inject(FirstServer);
            light.behaviors.inject(SecondServer);
            using warnings = captureLog(LogLevel.WARN);

            const closes = [light.behaviors.close()];
            await MockTime.macrotask;
            closes.push(light.behaviors.close());
            await MockTime.macrotask;
            finish();
            await MockTime.resolve(Promise.all(closes), { macrotasks: true });

            expect(initialized).equals(1);
            expect(warnings.messages.filter(text => text.includes("already closed"))).length(1);
        });

        it("does not reactivate a closed behavior that another disposal accesses", async () => {
            const log = new Array<string>();
            class FirstServer extends Behavior {
                static override readonly id = "first";
                static override readonly early = true;

                override initialize() {
                    log.push("initialize first");
                }

                override [Symbol.asyncDispose]() {
                    log.push("dispose first");
                    this.agent.get(SecondServer);
                }
            }
            class SecondServer extends Behavior {
                static override readonly id = "second";
                static override readonly early = true;

                override initialize() {
                    log.push("initialize second");
                }

                override [Symbol.asyncDispose]() {
                    log.push("dispose second");
                    this.agent.get(FirstServer);
                }
            }

            await using site = new MockSite();
            const { light } = await start(site, ReactingOnOffServer);
            light.behaviors.inject(FirstServer);
            light.behaviors.inject(SecondServer);
            using warnings = captureLog(LogLevel.WARN);

            await MockTime.resolve(light.behaviors.close(), { macrotasks: true });

            expect(log).deep.equals(["initialize first", "initialize second", "dispose first", "dispose second"]);
            expect(warnings.messages.filter(text => /Error disposing .*second.*already closed/.test(text))).length(1);

            // The endpoint may use its behaviors again after a reset
            light.behaviors.backingFor(FirstServer);
            expect(log.at(-1)).equals("initialize first");
        });

        it("removes observers of the behavior's events", async () => {
            await using site = new MockSite();
            const { light, backing } = await start(site, ReactingOnOffServer);
            const { onOff$Changing } = light.eventsOf(OnOffServer);
            await light.act(agent => {
                agent.get(OnOffServer).events.onOff$Changing.on(() => {});
            });
            expect(onOff$Changing.isObserved).equals(true);

            await MockTime.resolve(Promise.resolve(backing.close()), { macrotasks: true });

            expect(onOff$Changing.isObserved).equals(false);
        });

        it("hands client values to the next backing of the same cluster", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const endpoint = controller.peers.get("peer1")!.parts.get("ep1")!;
            const type = endpoint.behaviors.supported.onOff;
            const backing = endpoint.behaviors.backingFor(type);
            const trigger = Observable<[], MaybePromise>();
            backing.reactTo(trigger, () => {});
            const attributesOf = () => [...endpoint.globalsOf(OnOffClient).attributeList];
            const reported = attributesOf();
            expect(reported).not.deep.equals([]);

            const dropped = endpoint.behaviors.drop(type.id);
            endpoint.behaviors.inject(type);

            expect(endpoint.behaviors.backingFor(type)).not.equals(backing);
            expect(attributesOf()).deep.equals(reported);
            await MockTime.resolve(Promise.resolve(dropped));
            expect(attributesOf()).deep.equals(reported);
        });

        it("does not present released client state as empty to a running reaction", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const endpoint = controller.peers.get("peer1")!.parts.get("ep1")!;
            const backing = endpoint.behaviors.backingFor(OnOffClient);
            const { promise: finishing, resolver: finish } = createPromise<void>();
            const trigger = Observable<[], MaybePromise>();
            let available: boolean | undefined;
            backing.reactTo(trigger, async () => {
                await finishing;
                available = backing.maybeDatasource !== undefined;
            });
            const reacted = trigger.emit();

            const dropped = endpoint.behaviors.drop(OnOffClient.id);
            finish();
            await MockTime.resolve(Promise.all([reacted, dropped]), { macrotasks: true });

            expect(available).equals(false);
        });
    });
});
