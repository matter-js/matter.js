/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Behavior } from "#behavior/Behavior.js";
import { IdentifyServer } from "#behaviors/identify";
import { OnOffClient, OnOffServer } from "#behaviors/on-off";
import { OnOffLightDevice } from "#devices/on-off-light";
import { InternalError, Lifecycle, LogLevel, MaybePromise, Observable } from "@matter/general";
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

        it("releases the datasource when disposal fails", async () => {
            class FailingServer extends ReactingOnOffServer {
                override async [Symbol.asyncDispose]() {
                    await super[Symbol.asyncDispose]();
                    throw new InternalError("disposal failed");
                }
            }

            await using site = new MockSite();
            const { light, backing } = await start(site, FailingServer);
            using warnings = captureLog(LogLevel.WARN);

            await MockTime.resolve(light.close(), { macrotasks: true });

            expect(warnings.messages).length(1);
            expect(warnings.messages[0]).match(/Destroying .*light\.onOff.*disposal failed/);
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
            expect(
                warnings.messages.filter(text =>
                    /WARN .*Committing final state of .*light\.onOff.*write refused/.test(text),
                ),
            ).length(1);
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
            await MockTime.macrotasks;
            finish();
            await MockTime.resolve(Promise.all([reacted, closed]), { macrotasks: true });

            expect(seen).equals(false);
        });

        it("makes client state unavailable as soon as the store reclaims the values", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const endpoint = controller.peers.get("peer1")!.parts.get("ep1")!;
            const backing = endpoint.behaviors.backingFor(OnOffClient);
            backing.reactTo(endpoint.eventsOf(OnOffClient).onOff$Changed, () => {});
            expect(backing.maybeDatasource).not.equals(undefined);

            const dropped = endpoint.behaviors.drop(OnOffClient.id);

            expect(backing.maybeDatasource).equals(undefined);
            await MockTime.resolve(Promise.resolve(dropped));
        });
    });
});
