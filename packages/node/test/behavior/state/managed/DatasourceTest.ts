/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ActionContext } from "#behavior/context/ActionContext.js";
import { LocalActorContext } from "#behavior/context/server/LocalActorContext.js";
import { Datasource } from "#behavior/state/managed/Datasource.js";
import { Internal } from "#behavior/state/managed/Internal.js";
import { StateType } from "#behavior/state/StateType.js";
import { BehaviorSupervisor } from "#behavior/supervision/BehaviorSupervisor.js";
import { RootSupervisor } from "#behavior/supervision/RootSupervisor.js";
import { ValueSupervisor } from "#behavior/supervision/ValueSupervisor.js";
import { AccessControlServer } from "#behaviors/access-control";
import {
    AsyncObservable,
    ImplementationError,
    InternalError,
    isObject,
    LogLevel,
    MaybePromise,
    MockCrypto,
    Observable,
    StorageError,
    UnsettledStateError,
} from "@matter/general";
import {
    AttributeElement,
    ClusterModel,
    DataModelPath,
    DatatypeModel,
    FeatureSet,
    FieldElement,
    FieldModel,
} from "@matter/model";
import { captureLog } from "@matter/node/testing";
import { AccessControl, DatatypeError, Val } from "@matter/protocol";
import { BitmapEncodedValue, EndpointNumber, encodedBitmapValue, FabricIndex, NodeId } from "@matter/types";
import { AccessControl as AccessControlCluster } from "@matter/types/clusters/access-control";
import { captureWarningsOf } from "../../../endpoint/validation/validation-helpers.js";
import { rawValuesOf } from "./values/value-utils.js";

class MyState {
    foo = "bar";
}

const supervisor = BehaviorSupervisor({ id: "myState", State: MyState });
const persistentSupervisor = BehaviorSupervisor({
    id: "myState",
    State: MyState,

    schema: new DatatypeModel({
        name: "MyState",
        type: "struct",

        children: [FieldElement({ name: "foo", type: "string", quality: "N" })],
    }),
});

class FeaturedState {
    foo = "bar";
    volatile = "loud";
}

const featuredSupervisor = BehaviorSupervisor({
    id: "myState",
    State: FeaturedState,

    schema: new ClusterModel({
        id: 0xfff1_fc98,
        name: "MyState",
        supportedFeatures: new FeatureSet(["MyFeature"]),

        children: [
            AttributeElement({
                id: 0xfffc,
                name: "FeatureMap",
                type: "FeatureMap",
                children: [FieldElement({ name: "MyFeature", constraint: "0" })],
            }),
            FieldElement({ name: "foo", type: "string", quality: "N" }),
            FieldElement({ name: "volatile", type: "string" }),
        ],
    }),
});

function createStore(initialValues: Val.Struct = {}): Datasource.PersistentStore & { sets: Val.Struct[] } {
    return {
        initialValues: {
            ...initialValues,
        },

        async set(_transaction, values) {
            this.sets.push(values);
        },

        sets: [],
    };
}

/**
 * A store that writes in a participant's phase two, as the endpoint store does, and fails the first write there.
 */
function phaseTwoStore(initialValues: Val.Struct = {}) {
    const sets = new Array<Val.Struct>();
    let failNext = true;
    const store: Datasource.PersistentStore = {
        initialValues: { ...initialValues },

        async set(transaction, values) {
            transaction.addParticipants({
                toString: () => "phase-two-store",

                commit2() {
                    if (failNext) {
                        failNext = false;
                        throw new StorageError("Write failed");
                    }
                    sets.push(values);
                },
            });
        },
    };
    return { store, sets };
}

function createDatasource<const T extends StateType = typeof MyState>(
    options: Partial<Datasource.Options<T>> = {},
): Datasource<T> {
    return Datasource({
        entropy: MockCrypto(),
        location: {
            endpoint: EndpointNumber(1),
            path: new DataModelPath("TestDatasource"),
        },
        type: (options.type ?? MyState) as T,
        supervisor,
        ...options,
    });
}

async function withReference<R, const T extends StateType>(
    datasource: Datasource<T>,
    actor: (params: { context: ActionContext; state: InstanceType<T> }) => MaybePromise<R>,
) {
    return LocalActorContext.act("test-datasource", context =>
        actor({
            context,
            state: datasource.reference(context),
        }),
    );
}

async function withDatasourceAndReference<R, const T extends StateType = typeof MyState>(
    options: Partial<Datasource.Options<T>> = {},
    actor: (params: { context: ActionContext; state: InstanceType<T>; ds: Datasource<T> }) => MaybePromise<R>,
) {
    const ds = createDatasource(options);
    return await withReference(ds, ({ context, state }) => actor({ context, state, ds }));
}

describe("Datasource", () => {
    it("reference is a MyState", async () => {
        await withDatasourceAndReference({}, ({ state }) => {
            state satisfies MyState;
            expect(state.foo).equals("bar");
        });
    });

    it("caches state implementations", async () => {
        const constructor1 = await withDatasourceAndReference({}, ({ state }) => state.constructor);
        const constructor2 = await withDatasourceAndReference({}, ({ state }) => state.constructor);

        expect(constructor1).equals(constructor2);
    });

    it("sets and gets with proper isolation", async () => {
        await withDatasourceAndReference({}, async ({ ds, state, context }) => {
            state.foo = "BAR";
            expect(state.foo).equals("BAR");

            await withReference(ds, async ({ state: state2, context: context2 }) => {
                expect(state2.foo).equals("bar");

                await context.transaction.commit();

                expect(state2.foo).equals("BAR");
                await context2.transaction.rollback();
                expect(state2.foo).equals("BAR");

                await withReference(ds, async ({ state: state3 }) => {
                    expect(state3.foo).equals("BAR");
                });
            });
        });
    });

    describe("id-keyed containers", () => {
        class SeededState {
            foo? = "bar";
        }

        const idSupervisor = BehaviorSupervisor({
            id: "seededState",
            State: SeededState,

            schema: new DatatypeModel({
                name: "SeededState",
                type: "struct",

                children: [FieldElement({ name: "foo", id: 1, type: "string" })],
            }),
        });

        it("seeds state-class defaults into a name-keyed container", async () => {
            await withDatasourceAndReference({ type: SeededState, supervisor: idSupervisor }, ({ state }) => {
                expect("foo" in rawValuesOf(state)).true;
                expect(state.foo).equals("bar");
            });
        });

        it("does not seed state-class defaults into an id-keyed container", async () => {
            await withDatasourceAndReference(
                { type: SeededState, supervisor: idSupervisor, primaryKey: "id" },
                ({ state }) => {
                    expect("foo" in rawValuesOf(state)).false;
                    // "foo" has no explicit conformance (optional), so no default is synthesized
                    expect(state.foo).undefined;
                },
            );
        });

        it("drops name-keyed defaults but keeps id-keyed defaults when seeding an id-keyed container", async () => {
            await withDatasourceAndReference(
                {
                    type: SeededState,
                    supervisor: idSupervisor,
                    primaryKey: "id",
                    defaults: { foo: "nope", "0x1": "nope", " 1": "nope", 1: "hi" },
                },
                ({ state }) => {
                    const raw = rawValuesOf(state);
                    expect("foo" in raw).false;
                    expect("0x1" in raw).false;
                    expect(" 1" in raw).false;
                    expect(raw[1]).equals("hi");
                    expect(state.foo).equals("hi");
                },
            );
        });

        it("leaves no slot behind when a write to an unreported member is rejected", async () => {
            const constrainedSupervisor = BehaviorSupervisor({
                id: "seededState",
                State: SeededState,

                schema: new DatatypeModel({
                    name: "SeededState",
                    type: "struct",

                    children: [FieldElement({ name: "foo", id: 1, type: "string", constraint: "max 4" })],
                }),
            });

            await withDatasourceAndReference(
                { type: SeededState, supervisor: constrainedSupervisor, primaryKey: "id" },
                ({ state }) => {
                    expect(() => (state.foo = "too long")).throws();

                    const raw = rawValuesOf(state);
                    expect(1 in raw).false;
                    expect("foo" in raw).false;
                    expect(state.foo).undefined;
                },
            );
        });

        it("migrates a legacy name-keyed stored value to its id slot, keeping unknown keys verbatim", async () => {
            await withDatasourceAndReference(
                {
                    type: SeededState,
                    supervisor: idSupervisor,
                    primaryKey: "id",
                    store: createStore({ foo: "legacy", mystery: "residue" }),
                },
                ({ state }) => {
                    const raw = rawValuesOf(state);
                    expect("foo" in raw).false;
                    expect(raw[1]).equals("legacy");
                    expect(raw.mystery).equals("residue");
                    expect(state.foo).equals("legacy");
                },
            );
        });

        it("prefers an id-keyed stored value over a legacy name-keyed one", async () => {
            await withDatasourceAndReference(
                {
                    type: SeededState,
                    supervisor: idSupervisor,
                    primaryKey: "id",
                    store: createStore({ foo: "stale", 1: "live" }),
                },
                ({ state }) => {
                    expect("foo" in rawValuesOf(state)).false;
                    expect(state.foo).equals("live");
                },
            );
        });

        it("never hands a synthesized value to the store", async () => {
            const mandatorySupervisor = BehaviorSupervisor({
                id: "seededState",
                State: SeededState,

                schema: new DatatypeModel({
                    name: "SeededState",
                    type: "struct",

                    children: [
                        FieldElement({ name: "foo", id: 1, type: "string", quality: "N" }),
                        FieldElement({ name: "count", id: 2, type: "uint8", conformance: "M", quality: "N" }),
                    ],
                }),
            });

            const store = createStore();
            await withDatasourceAndReference(
                { type: SeededState, supervisor: mandatorySupervisor, primaryKey: "id", store },
                async ({ state, context }) => {
                    expect((state as Val.Struct).count).equals(0);

                    state.foo = "real";
                    await context.transaction.commit();
                },
            );

            expect(store.sets.length).equals(1);
            expect(Object.keys(store.sets[0])).not.includes("2");
            expect(store.sets[0][1]).equals("real");
        });

        it("keeps non-member helper fields while stripping seeded member defaults", async () => {
            class HelperBackedState {
                foo? = "bar";
                backing: Val.Struct = { extra: 1 };

                [Val.properties]() {
                    return this.backing;
                }
            }

            await withDatasourceAndReference(
                { type: HelperBackedState, supervisor: idSupervisor, primaryKey: "id" },
                ({ state }) => {
                    const raw = rawValuesOf(state);
                    expect("foo" in raw).false;
                    expect((raw.backing as Val.Struct).extra).equals(1);
                    expect(state.foo).undefined;
                },
            );
        });

        it("reads a struct member served by a dynamic provider on an id-keyed container", async () => {
            class ProviderState {
                sub?: Val.Struct;

                [Val.properties]() {
                    return { sub: { foo: "live" } };
                }
            }

            const providerSupervisor = BehaviorSupervisor({
                id: "providerState",
                State: ProviderState,

                schema: new DatatypeModel({
                    name: "ProviderState",
                    type: "struct",

                    children: [
                        FieldElement(
                            { name: "sub", id: 1, type: "struct" },
                            FieldElement({ name: "foo", id: 0, type: "string" }),
                        ),
                    ],
                }),
            });

            await withDatasourceAndReference(
                { type: ProviderState, supervisor: providerSupervisor, primaryKey: "id" },
                ({ state }) => {
                    expect(state.sub).deep.equals({ foo: "live" });
                },
            );
        });

        it("preserves private-field state while stripping seeded defaults", async () => {
            class PrivateDynamicState {
                foo? = "bar";
                #extra: Val.Struct = {};

                [Val.properties]() {
                    return this.#extra;
                }
            }

            await withDatasourceAndReference(
                { type: PrivateDynamicState, supervisor: idSupervisor, primaryKey: "id" },
                ({ state }) => {
                    expect("foo" in rawValuesOf(state)).false;
                    expect(state.foo).undefined;

                    state.foo = "new";
                    expect(state.foo).equals("new");
                },
            );
        });

        it("does not resurrect state-class defaults when cloning for a transaction", async () => {
            await withDatasourceAndReference(
                { type: SeededState, supervisor: idSupervisor, primaryKey: "id" },
                ({ state }) => {
                    state.foo = "new";

                    const raw = rawValuesOf(state);
                    expect("foo" in raw).false;
                    expect(raw[1]).equals("new");
                    expect(state.foo).equals("new");
                },
            );
        });
    });

    it("handles rejection well", async () => {
        class State {
            get foo() {
                return "foo";
            }

            set foo(value) {
                if (value === "foo") {
                    return;
                }
                throw new Error(`Bad value "${value}"`);
            }
        }

        const supervisor = BehaviorSupervisor({ id: "test", State });

        await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
            expect(() => (state.foo = "bar")).throws(`Bad value "bar"`);
            expect(state.foo).equals("foo");
        });
    });

    it("validates dynamic properties against the datasource's owner", async () => {
        const owner = { id: "owner" };
        let ownerSeen: unknown;

        class State {
            foo = "";

            [Val.properties](endpoint: unknown, _session: ValueSupervisor.Session) {
                ownerSeen = endpoint;
                return { foo: 42 };
            }
        }

        const supervisor = BehaviorSupervisor({
            id: "test",
            State,
            schema: new DatatypeModel({
                name: "MyState",
                type: "struct",
                children: [FieldElement({ name: "foo", type: "string" })],
            }),
        });
        const datasource = createDatasource({ type: State, supervisor, owner });

        expect(() => LocalActorContext.act("test-validate", context => datasource.validate(context))).throws(/foo/);

        expect(ownerSeen).equals(owner);
    });

    it("validates a dynamic struct inside a list against the datasource's owner", async () => {
        const owner = { id: "owner" };
        const ownersSeen = new Array<unknown>();

        class Entry {
            bar = "";

            [Val.properties](endpoint: unknown, _session: ValueSupervisor.Session) {
                ownersSeen.push(endpoint);
                return { bar: 42 };
            }
        }

        class State {
            entries = [new Entry()];
        }

        const supervisor = BehaviorSupervisor({
            id: "test",
            State,
            schema: new DatatypeModel({
                name: "MyState",
                type: "struct",
                children: [
                    FieldElement({
                        name: "entries",
                        type: "list",
                        children: [
                            FieldElement({
                                name: "entry",
                                type: "struct",
                                children: [FieldElement({ name: "bar", type: "string" })],
                            }),
                        ],
                    }),
                ],
            }),
        });
        const datasource = createDatasource({ type: State, supervisor, owner });

        expect(() => LocalActorContext.act("test-validate", context => datasource.validate(context))).throws(/bar/);

        expect(ownersSeen).deep.equals([owner]);
    });

    it("validates a dynamic struct assigned through managed state against the owner", async () => {
        const owner = { id: "owner" };
        const ownersSeen = new Array<unknown>();

        const dynamicStruct = {
            bar: "seen",

            [Val.properties](endpoint: unknown, _session: ValueSupervisor.Session) {
                ownersSeen.push(endpoint);
                return { bar: "seen" };
            },
        };

        class State {
            member?: { bar: string };
        }

        const supervisor = BehaviorSupervisor({
            id: "test",
            State,
            schema: new DatatypeModel({
                name: "MyState",
                type: "struct",
                children: [
                    FieldElement({
                        name: "member",
                        type: "struct",
                        children: [FieldElement({ name: "bar", type: "string" })],
                    }),
                ],
            }),
        });

        await withDatasourceAndReference({ type: State, supervisor, owner }, ({ state }) => {
            state.member = dynamicStruct;
        });

        expect(ownersSeen).deep.equals([owner]);
    });

    it("validates a dynamic list entry assigned through managed state against the owner", async () => {
        const owner = { id: "owner" };
        const ownersSeen = new Array<unknown>();

        const dynamicEntry = {
            bar: "seen",

            [Val.properties](endpoint: unknown, _session: ValueSupervisor.Session) {
                ownersSeen.push(endpoint);
                return { bar: "seen" };
            },
        };

        class State {
            entries = new Array<{ bar: string }>();
        }

        const supervisor = BehaviorSupervisor({
            id: "test",
            State,
            schema: new DatatypeModel({
                name: "MyState",
                type: "struct",
                children: [
                    FieldElement({
                        name: "entries",
                        type: "list",
                        children: [
                            FieldElement({
                                name: "entry",
                                type: "struct",
                                children: [FieldElement({ name: "bar", type: "string" })],
                            }),
                        ],
                    }),
                ],
            }),
        });

        await withDatasourceAndReference({ type: State, supervisor, owner }, ({ state }) => {
            state.entries[0] = dynamicEntry;
        });

        expect(ownersSeen).deep.equals([owner]);
    });

    it("handles dynamic properties", async () => {
        const dynamic = {
            foo: "hello",
        };
        class State {
            foo = "";

            [Val.properties](_endpoint: any, _session: ValueSupervisor.Session) {
                return dynamic;
            }
        }

        const supervisor = BehaviorSupervisor({ id: "test", State });

        await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
            expect(state.foo).equals("hello");
            state.foo = "goodbye";
            expect(state.foo).equals("goodbye");
            expect(dynamic.foo).equals("goodbye");
        });
    });

    it("handles dynamic properties with getter and setter", async () => {
        let readByHandler = 0;
        let writtenByHandler = 0;

        let value = "hello";
        const dynamic = {
            get foo() {
                readByHandler++;
                return value;
            },
            set foo(newValue: string) {
                writtenByHandler++;
                value = newValue;
            },
        };
        class State {
            foo = "";

            [Val.properties](_endpoint: any, _session: ValueSupervisor.Session) {
                return dynamic;
            }
        }

        const supervisor = BehaviorSupervisor({ id: "test", State });

        await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
            expect(state.foo).equals("hello");
            state.foo = "goodbye";
            expect(state.foo).equals("goodbye");
            expect(dynamic.foo).equals("goodbye");
            expect(readByHandler).equals(3);
            expect(writtenByHandler).equals(1);

            state.foo = "goodbye2";
            expect(state.foo).equals("goodbye2");
            expect(dynamic.foo).equals("goodbye2");
            expect(readByHandler).equals(5);
            expect(writtenByHandler).equals(2);

            value = "changed";
            expect(state.foo).equals("changed");
            expect(dynamic.foo).equals("changed");
            expect(readByHandler).equals(7);
            expect(writtenByHandler).equals(2);
        });

        await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
            expect(state.foo).equals("changed");
        });
    });

    it("passes a dynamic list to its setter after each nested change", async () => {
        const committed = [1];
        let stored = committed;
        const written = new Array<number[]>();
        const received = new Array<number[]>();
        const dynamic = {
            get list() {
                return stored;
            },
            set list(value: number[]) {
                written.push([...value]);
                received.push(value);
                stored = value;
            },
        };
        class State {
            list = new Array<number>();

            [Val.properties](_endpoint: any, _session: ValueSupervisor.Session) {
                return dynamic;
            }
        }

        const supervisor = BehaviorSupervisor({
            id: "test",
            State,
            schema: new DatatypeModel({
                name: "MyState",
                type: "struct",
                children: [
                    FieldElement({
                        name: "list",
                        type: "list",
                        children: [FieldElement({ name: "entry", type: "uint8" })],
                    }),
                ],
            }),
        });

        await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
            state.list.push(2);
            state.list[0] = 3;
        });

        expect(written).deep.equals([
            [1, 2],
            [3, 2],
        ]);

        expect(received[0]).not.equals(committed);
        expect(received[1]).not.equals(received[0]);
        expect(received[0]).deep.equals([1, 2]);
        expect(committed).deep.equals([1]);
    });

    describe("dynamic setter that rejects a change", () => {
        function rejectingProvider<T>(
            initial: T[],
            reject: (value: T[]) => boolean,
            entry: ReturnType<typeof FieldElement>,
        ) {
            const provider = {
                stored: initial,
                get list() {
                    return provider.stored;
                },
                set list(value: T[]) {
                    if (reject(value)) {
                        throw new ImplementationError("Rejected by provider");
                    }
                    provider.stored = value;
                },
            };
            class State {
                list = new Array<T>();

                [Val.properties](_endpoint: any, _session: ValueSupervisor.Session) {
                    return provider;
                }
            }
            const supervisor = BehaviorSupervisor({
                id: "test",
                State,
                schema: new DatatypeModel({
                    name: "MyState",
                    type: "struct",
                    children: [FieldElement({ name: "list", type: "list", children: [entry] })],
                }),
            });
            return { provider, State, supervisor };
        }

        it("keeps the accepted list when a later push is rejected", async () => {
            const { provider, State, supervisor } = rejectingProvider<number>(
                [1],
                value => value.length > 2,
                FieldElement({ name: "entry", type: "uint8" }),
            );

            await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
                state.list.push(2);
                expect(() => state.list.push(3)).throws("Rejected by provider");
            });

            expect(provider.stored).deep.equals([1, 2]);
        });

        it("keeps a list the provider serves from another member when its setter rejects a change", async () => {
            class State {
                backing = [1];
                list = new Array<number>();

                [Val.properties](_endpoint: any, _session: ValueSupervisor.Session) {
                    const state = this;
                    return {
                        get list() {
                            return state.backing;
                        },
                        set list(value: number[]) {
                            if (value.length > 2) {
                                throw new ImplementationError("Rejected by provider");
                            }
                            state.backing = value;
                        },
                    };
                }
            }
            const listOfNumbers = (name: string) =>
                FieldElement({ name, type: "list", children: [FieldElement({ name: "entry", type: "uint8" })] });
            const supervisor = BehaviorSupervisor({
                id: "test",
                State,
                schema: new DatatypeModel({
                    name: "MyState",
                    type: "struct",
                    children: [listOfNumbers("backing"), listOfNumbers("list")],
                }),
            });

            await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
                state.backing[0] = 5;
                expect(() => state.list.push(6, 7)).throws("Rejected by provider");
                expect(state.backing).deep.equals([5]);
            });
        });

        it("keeps the accepted entry when a later entry write is rejected", async () => {
            const { provider, State, supervisor } = rejectingProvider<{ value: number }>(
                [{ value: 1 }],
                value => value[0].value > 50,
                FieldElement({
                    name: "entry",
                    type: "struct",
                    children: [FieldElement({ name: "value", type: "uint8" })],
                }),
            );

            await withDatasourceAndReference({ type: State, supervisor }, ({ state }) => {
                state.list[0].value = 2;
                expect(() => (state.list[0].value = 99)).throws("Rejected by provider");
            });

            expect(provider.stored).deep.equals([{ value: 2 }]);
        });
    });

    it("persists the features key with the values it belongs to", async () => {
        const store = createStore();
        await withDatasourceAndReference({ store, supervisor: featuredSupervisor }, ({ state }) => (state.foo = "rab"));

        expect(store.sets.length).equals(1);
        expect("__features__" in store.sets[0]).true;
    });

    it("stages the features key again after a write the store refused", async () => {
        const sets = new Array<Val.Struct>();
        let refuse = true;
        const store: Datasource.PersistentStore = {
            initialValues: {},

            async set(_transaction, values) {
                if (refuse) {
                    throw new Error("store is down");
                }
                sets.push(values);
            },
        };

        const ds = createDatasource({ store, supervisor: featuredSupervisor });

        await expect(
            withReference(ds, async ({ state, context }) => {
                state.foo = "rab";
                await context.transaction.commit();
            }),
        ).rejected;

        refuse = false;

        // The refused write staged the key but nothing stored it, so this datasource must stage it again
        await withReference(ds, async ({ state, context }) => {
            state.foo = "woof";
            await context.transaction.commit();
        });

        expect(sets.length).equals(1);
        expect("__features__" in sets[0]).true;
    });

    it("stages the features key again after the store failed in phase two", async () => {
        const { store, sets } = phaseTwoStore();
        const ds = createDatasource({ store, supervisor: featuredSupervisor });

        await expect(withReference(ds, ({ state }) => (state.foo = "rab"))).rejected;
        await withReference(ds, ({ state }) => (state.foo = "woof"));

        expect(sets.length).equals(1);
        expect("__features__" in sets[0]).true;
    });

    it("does not claim the features key for a cycle that stored nothing", async () => {
        const sets = new Array<Val.Struct>();
        let refuse = true;
        const store: Datasource.PersistentStore = {
            initialValues: {},

            async set(_transaction, values) {
                if (refuse) {
                    throw new Error("store is down");
                }
                sets.push(values);
            },
        };

        const ds = createDatasource({ type: FeaturedState, store, supervisor: featuredSupervisor });

        // One reference across every cycle: the staging record lives on the reference, not the datasource
        await withReference(ds, async ({ state, context }) => {
            state.foo = "rab";
            await expect(context.transaction.commit()).rejected;

            refuse = false;

            // Stores nothing, so it cannot have stored the key either
            state.volatile = "quiet";
            await context.transaction.commit();

            state.foo = "woof";
            await context.transaction.commit();
        });

        expect(sets.length).equals(1);
        expect("__features__" in sets[0]).true;
    });

    describe("persisted values after a feature change", () => {
        class GatedState {
            plain?: number = undefined;
            gated?: number = undefined;
            dependent?: number = undefined;
            limited?: number = undefined;
        }

        function gatedSupervisor(...features: string[]) {
            const schema = new ClusterModel({
                id: 0xfff1_fc97,
                name: "GatedState",

                children: [
                    AttributeElement({
                        id: 0xfffc,
                        name: "FeatureMap",
                        type: "FeatureMap",
                        children: [
                            FieldElement({ name: "GATE", constraint: "0" }),
                            FieldElement({ name: "EXTRA", constraint: "1" }),
                        ],
                    }),
                    AttributeElement({ id: 1, name: "Plain", type: "uint8", quality: "N" }),
                    AttributeElement({ id: 2, name: "Gated", type: "uint8", quality: "N", conformance: "GATE" }),
                    AttributeElement({
                        id: 3,
                        name: "Dependent",
                        type: "uint8",
                        quality: "N",
                        conformance: "Gated",
                    }),
                    AttributeElement({ id: 4, name: "Limited", type: "uint8", quality: "N", constraint: "max 10" }),
                ],
            });
            schema.supportedFeatures = new FeatureSet(features);
            return BehaviorSupervisor({ id: "gatedState", State: GatedState, schema });
        }

        function featuresKeyOf(supervisor: RootSupervisor) {
            return [...supervisor.supportedFeatures].join(",");
        }

        function createGated(supervisor: RootSupervisor, initialValues: Val.Struct) {
            const store = createStore(initialValues);
            const ds = createDatasource({ type: GatedState, supervisor, store });
            return { ds, store };
        }

        it("keeps every persisted value when a feature is added", async () => {
            const { ds } = createGated(gatedSupervisor("GATE", "EXTRA"), {
                plain: 1,
                gated: 2,
                dependent: 3,
                __features__: featuresKeyOf(gatedSupervisor("GATE")),
            });

            expect(ds.view.plain).equals(1);
            expect(ds.view.gated).equals(2);
            expect(ds.view.dependent).equals(3);
        });

        it("drops only values the removed feature disallows", async () => {
            const { ds } = createGated(gatedSupervisor("EXTRA"), {
                plain: 1,
                gated: 2,
                __features__: featuresKeyOf(gatedSupervisor("GATE", "EXTRA")),
            });

            expect(ds.view.plain).equals(1);
            expect(ds.view.gated).undefined;
        });

        it("rechecks after a drop so values depending on a dropped value go too", async () => {
            // "dependent" validates first and only fails once "gated" is gone
            const { ds } = createGated(gatedSupervisor(), {
                dependent: 3,
                plain: 1,
                gated: 2,
                __features__: featuresKeyOf(gatedSupervisor("GATE")),
            });

            expect(ds.view.plain).equals(1);
            expect(ds.view.gated).undefined;
            expect(ds.view.dependent).undefined;
        });

        it("drops persisted keys that are not persistent members", async () => {
            const { ds, store } = createGated(gatedSupervisor("GATE"), {
                plain: 1,
                vanished: 4,
                __features__: featuresKeyOf(gatedSupervisor()),
            });

            expect(ds.view.plain).equals(1);
            expect("vanished" in ds.view).false;

            await withReference(ds, ({ state }) => (state.plain = 5));

            expect(store.sets).deep.equals([
                { plain: 5, __features__: featuresKeyOf(gatedSupervisor("GATE")), vanished: undefined },
            ]);
        });

        it("deletes dropped values together with the new features key", async () => {
            const supervisor = gatedSupervisor();
            const { ds, store } = createGated(supervisor, {
                dependent: 3,
                plain: 1,
                gated: 2,
                __features__: featuresKeyOf(gatedSupervisor("GATE")),
            });

            await withReference(ds, ({ state }) => (state.plain = 5));
            await withReference(ds, ({ state }) => (state.plain = 6));

            expect(store.sets).deep.equals([
                { plain: 5, __features__: featuresKeyOf(supervisor), dependent: undefined, gated: undefined },
                { plain: 6 },
            ]);
        });

        it("keeps a dropped value that is written again in the commit that deletes it", async () => {
            const supervisor = gatedSupervisor("GATE");
            const { ds, store } = createGated(supervisor, {
                plain: 1,
                limited: 20,
                __features__: featuresKeyOf(gatedSupervisor()),
            });

            expect(ds.view.limited).undefined;

            await withReference(ds, ({ state }) => (state.limited = 5));

            expect(store.sets).deep.equals([{ limited: 5, __features__: featuresKeyOf(supervisor) }]);
        });

        it("writes no deletions when features are unchanged", async () => {
            const supervisor = gatedSupervisor("GATE");
            const { ds, store } = createGated(supervisor, {
                plain: 1,
                gated: 2,
                __features__: featuresKeyOf(supervisor),
            });

            await withReference(ds, ({ state }) => (state.plain = 5));

            expect(ds.view.gated).equals(2);
            expect(store.sets).deep.equals([{ plain: 5 }]);
        });

        it("ignores every persisted value of a mirror", async () => {
            const store: Datasource.ExternallyMutableStore = {
                // Legacy name-keyed slot: still a valid persisted value, so only the mirror rule removes it
                initialValues: { plain: 1, __features__: featuresKeyOf(gatedSupervisor()) },
                version: 1,
                prepare: () => async () => {},
                assertWritable: () => {},
                async externalSet() {
                    return {};
                },
                async forgetVersion() {},
            };
            createDatasource({ type: GatedState, supervisor: gatedSupervisor("GATE"), primaryKey: "id", store });

            expect(store.consumer?.snapshot()).deep.equals({});
        });

        it("keeps the access control list when the Auxiliary feature is added", async () => {
            const before = AccessControlServer.with("Extension");
            const after = AccessControlServer.with("Extension", "Auxiliary");
            const acl = [
                {
                    privilege: AccessControlCluster.AccessControlEntryPrivilege.Administer,
                    authMode: AccessControlCluster.AccessControlEntryAuthMode.Case,
                    subjects: [NodeId(0x1234)],
                    targets: null,
                    fabricIndex: FabricIndex(1),
                },
            ];

            const ds = createDatasource({
                type: after.State,
                supervisor: after.supervisor,
                store: createStore({ acl, extension: [], __features__: featuresKeyOf(before.supervisor) }),
            });

            expect(featuresKeyOf(before.supervisor)).not.equals(featuresKeyOf(after.supervisor));
            expect(ds.view.acl.map(entry => ({ ...entry }))).deep.equals(
                acl.map(entry => ({ ...entry, auxiliaryType: undefined })),
            );
        });
    });

    it("auto-commits changes after initial load", async () => {
        const store = createStore();
        await withDatasourceAndReference(
            {
                store,
                supervisor: persistentSupervisor,
            },

            // Just set foo, rely on auto-commit when we leave transaction context
            ({ state }) => (state.foo = "rab"),
        );

        expect(store.sets).deep.equals([
            {
                foo: "rab",
            },
        ]);
    });

    it("commits persistent changes subsequent to initialization", async () => {
        const store = createStore();
        const ds = createDatasource({
            store: store,
            supervisor: persistentSupervisor,
        });

        await withReference(ds, async ({ state, context }) => {
            await context.transaction.commit();
            expect(store.sets.length).equals(0);

            state.foo = "rab";
            await context.transaction.commit();

            expect(store.sets.length).equals(1);
            expect(store.sets[0]).deep.equals({ foo: "rab" });
        });

        await withReference(ds, async ({ state }) => {
            state.foo = "woof";

            // Auto-commit
        });

        expect(store.sets.length).equals(2);
        expect(store.sets[1]).deep.equals({ foo: "woof" });
    });

    describe("migration", () => {
        class MigratedState {
            foo = "bar";
            other = 0;
            volatile = "loud";
        }

        const migratedSupervisor = BehaviorSupervisor({
            id: "myState",
            State: MigratedState,

            schema: new DatatypeModel({
                name: "MyState",
                type: "struct",

                children: [
                    FieldElement({ name: "foo", type: "string", quality: "N" }),
                    FieldElement({ name: "other", type: "uint32", quality: "N" }),
                    FieldElement({ name: "volatile", type: "string" }),
                ],
            }),
        });

        function moveLegacy(values: Val.Struct) {
            if (values.legacy !== undefined) {
                values.foo = values.legacy;
                delete values.legacy;
            }
        }

        function createMigrated(store: Datasource.PersistentStore, migrate: (values: Val.Struct) => void = moveLegacy) {
            return createDatasource({ type: MigratedState, supervisor: migratedSupervisor, store, migrate });
        }

        it("persists the migrated values with the next write", async () => {
            const store = createStore({ legacy: "old" });
            const ds = createMigrated(store);
            expect(ds.view.foo).equals("old");

            await withReference(ds, ({ state }) => (state.other = 1));
            await withReference(ds, ({ state }) => (state.other = 2));

            expect(store.sets).deep.equals([{ other: 1, foo: "old", legacy: undefined }, { other: 2 }]);
        });

        it("does not overwrite a key the write sets itself", async () => {
            const store = createStore({ legacy: "old" });
            const ds = createMigrated(store);

            await withReference(ds, ({ state }) => (state.foo = "new"));

            expect(store.sets).deep.equals([{ foo: "new", legacy: undefined }]);
        });

        it("stages the migrated values again after the store rejected a write", async () => {
            const sets = new Array<Val.Struct>();
            let refuse = true;
            const ds = createMigrated({
                initialValues: { legacy: "old" },

                async set(_transaction, values) {
                    if (refuse) {
                        throw new StorageError("Store is down");
                    }
                    sets.push(values);
                },
            });

            await expect(withReference(ds, ({ state }) => (state.other = 1))).rejected;
            refuse = false;
            await withReference(ds, ({ state }) => (state.other = 2));

            expect(sets).deep.equals([{ other: 2, foo: "old", legacy: undefined }]);
        });

        it("stages the migrated values again after the store failed in phase two", async () => {
            const { store, sets } = phaseTwoStore({ legacy: "old" });
            const ds = createMigrated(store);

            await expect(withReference(ds, ({ state }) => (state.other = 1))).rejected;
            await withReference(ds, ({ state }) => (state.other = 2));

            expect(sets).deep.equals([{ other: 2, foo: "old", legacy: undefined }]);
        });

        it("ignores an asynchronous migration and logs its rejection", async () => {
            using log = captureLog(LogLevel.WARN);
            const store = createStore({ legacy: "old", foo: "stored" });
            const ds = createMigrated(store, async values => {
                moveLegacy(values);
                throw new StorageError("Broken migration");
            });

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(ds.view.foo).equals("stored");
            expect(store.sets).deep.equals([{ other: 1 }]);
            expect(log.messages.some(message => message.includes("Asynchronous migration"))).true;
        });

        it("does not claim the migrated values for a cycle that stored nothing", async () => {
            const sets = new Array<Val.Struct>();
            let refuse = true;
            const ds = createMigrated({
                initialValues: { legacy: "old" },

                async set(_transaction, values) {
                    if (refuse) {
                        throw new StorageError("Store is down");
                    }
                    sets.push(values);
                },
            });

            await withReference(ds, async ({ state, context }) => {
                state.other = 1;
                await expect(context.transaction.commit()).rejected;
                refuse = false;

                state.volatile = "quiet";
                await context.transaction.commit();

                state.other = 2;
                await context.transaction.commit();
            });

            expect(sets).deep.equals([{ other: 2, foo: "old", legacy: undefined }]);
        });

        it("persists a nested value the migration changed in place", async () => {
            const store = createStore({ blob: { version: 1 } });
            const ds = createMigrated(store, ({ blob }) => {
                if (isObject(blob)) {
                    blob.version = 2;
                }
            });

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(store.sets).deep.equals([{ other: 1, blob: { version: 2 } }]);
        });

        it("hides store metadata from the migration", async () => {
            const featuresKey = [...featuredSupervisor.supportedFeatures].join(",");
            const store = createStore({ foo: "old", __features__: featuresKey });
            const seen = new Array<string>();
            const ds = createDatasource({
                type: FeaturedState,
                supervisor: featuredSupervisor,
                store,
                migrate: values => {
                    seen.push(...Object.keys(values));
                    for (const key in values) {
                        delete values[key];
                    }
                },
            });

            await withReference(ds, ({ state }) => (state.foo = "new"));

            expect(seen).deep.equals(["foo"]);
            expect(store.sets).deep.equals([{ foo: "new" }]);
        });

        it("keeps the stored values when the migration fails", async () => {
            const store = createStore({ legacy: "old", foo: "stored" });
            const ds = createMigrated(store, () => {
                throw new StorageError("Broken migration");
            });

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(ds.view.foo).equals("stored");
            expect(store.sets).deep.equals([{ other: 1 }]);
        });

        it("does not migrate the values of a mirror", async () => {
            let migrated = false;
            const store: Datasource.ExternallyMutableStore = {
                initialValues: { legacy: "old" },
                version: 1,
                prepare: () => async () => {},
                assertWritable: () => {},
                async externalSet() {
                    return {};
                },
                async forgetVersion() {},
            };
            createDatasource({
                type: MigratedState,
                supervisor: migratedSupervisor,
                primaryKey: "id",
                store,
                migrate: () => (migrated = true),
            });

            expect(migrated).false;
        });
    });

    describe("stored strings over their byte limit", () => {
        class LabeledState {
            label: string | null = "";
            free = "";
            tags = new Array<string>();
            codes = new Array<string>();
            pins = new Array<string>();
            secrets = new Array<string>();
            entries: Array<{ name?: string; value: number } | null> | null = [];
            other = 0;
        }

        const labeledSupervisor = BehaviorSupervisor({
            id: "labeled",
            State: LabeledState,

            schema: new DatatypeModel({
                name: "Labeled",
                type: "struct",

                children: [
                    FieldElement({ name: "label", type: "string", constraint: "max 4", quality: "X N" }),
                    FieldElement({ name: "free", type: "string", quality: "N" }),
                    FieldElement({
                        name: "tags",
                        type: "list",
                        constraint: "max 2[max 4]",
                        quality: "N",
                        children: [FieldElement({ name: "entry", type: "string" })],
                    }),
                    FieldElement({
                        name: "codes",
                        type: "list",
                        constraint: "max 2[max 4]",
                        quality: "N",
                        children: [FieldElement({ name: "entry", type: "string", constraint: "max 2" })],
                    }),
                    FieldElement({
                        name: "pins",
                        type: "list",
                        constraint: "max 2[max 2]",
                        quality: "N",
                        children: [FieldElement({ name: "entry", type: "string", constraint: "max 8" })],
                    }),
                    FieldElement({
                        name: "secrets",
                        type: "list",
                        quality: "N",
                        isSecret: true,
                        children: [FieldElement({ name: "entry", type: "string", constraint: "max 4" })],
                    }),
                    FieldElement({
                        name: "entries",
                        type: "list",
                        quality: "X N",
                        children: [
                            FieldElement({
                                name: "entry",
                                type: "struct",
                                children: [
                                    FieldElement({ name: "name", type: "string", constraint: "max 4" }),
                                    FieldElement({ name: "value", type: "uint8" }),
                                ],
                            }),
                        ],
                    }),
                    FieldElement({ name: "other", type: "uint32", quality: "N" }),
                ],
            }),
        });

        function createLabeled(store: Datasource.PersistentStore, migrate?: (values: Val.Struct) => void) {
            return createDatasource({ type: LabeledState, supervisor: labeledSupervisor, store, migrate });
        }

        it("shortens a stored string by UTF-8 bytes and persists it with the next write", async () => {
            using log = captureLog(LogLevel.WARN);
            const store = createStore({ label: "ééé" });
            const ds = createLabeled(store);
            expect(ds.view.label).equals("éé");
            expect(log.messages.some(message => /ééé.*is now.*éé/.test(message))).true;

            await withReference(ds, ({ state }) => (state.other = 1));
            await withReference(ds, ({ state }) => (state.other = 2));

            expect(store.sets).deep.equals([{ other: 1, label: "éé" }, { other: 2 }]);
        });

        it("shortens a stored string inside a list entry and keeps the other entries", async () => {
            const kept = { name: "ab", value: 1 };
            const store = createStore({ entries: [kept, { name: "日日", value: 2 }] });
            const ds = createLabeled(store);

            expect(rawValuesOf(ds.view.entries!)).deep.equals([kept, { name: "日", value: 2 }]);

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(store.sets).deep.equals([{ other: 1, entries: [kept, { name: "日", value: 2 }] }]);
        });

        it("keeps stored strings within their byte limit", async () => {
            using log = captureLog(LogLevel.WARN);
            const store = createStore({ label: "éé", entries: [{ name: "日", value: 1 }] });
            const ds = createLabeled(store);

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(store.sets).deep.equals([{ other: 1 }]);
            expect(log.messages).deep.equals([]);
        });

        it("shortens stored strings of a list whose constraint states the entry limit", async () => {
            const store = createStore({ tags: ["ab", "ééé"] });
            const ds = createLabeled(store);

            expect([...ds.view.tags]).deep.equals(["ab", "éé"]);
        });

        it("shortens a stored list entry to the smaller of the list's and the entry type's limits", async () => {
            const store = createStore({ codes: ["éé"], pins: ["éé"] });
            const ds = createLabeled(store);

            expect([...ds.view.codes]).deep.equals(["é"]);
            expect([...ds.view.pins]).deep.equals(["é"]);
        });

        it("redacts a shortened string inside a secret list in the warning", async () => {
            using log = captureLog(LogLevel.WARN);
            const store = createStore({ secrets: ["ééé"] });
            const ds = createLabeled(store);

            expect([...ds.view.secrets]).deep.equals(["éé"]);
            expect(log.messages.some(message => message.includes("(redacted) is now (redacted)"))).true;
            expect(log.messages.some(message => message.includes("é"))).false;
        });

        it("keeps stored null values and list entries without the string", async () => {
            using log = captureLog(LogLevel.WARN);
            const store = createStore({ label: null, entries: [null, { value: 3 }] });
            const ds = createLabeled(store);

            expect(ds.view.label).equals(null);
            expect(rawValuesOf(ds.view.entries!)).deep.equals([null, { value: 3 }]);

            await withReference(ds, ({ state }) => (state.entries = null));
            await withReference(ds, ({ state }) => (state.other = 1));

            expect(store.sets).deep.equals([{ entries: null }, { other: 1 }]);
            expect(log.messages).deep.equals([]);
        });

        it("keeps a stored string whose length has no numeric maximum", async () => {
            const long = "日".repeat(100);
            const store = createStore({ free: long });
            const ds = createLabeled(store);

            expect(ds.view.free).equals(long);

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(store.sets).deep.equals([{ other: 1 }]);
        });

        it("shortens a string the migration moved", async () => {
            const store = createStore({ legacyLabel: "ééé" });
            const ds = createLabeled(store, values => {
                values.label = values.legacyLabel;
                delete values.legacyLabel;
            });

            expect(ds.view.label).equals("éé");

            await withReference(ds, ({ state }) => (state.other = 1));

            expect(store.sets).deep.equals([{ other: 1, label: "éé", legacyLabel: undefined }]);
        });

        it("does not shorten the stored strings of a mirror", async () => {
            const store: Datasource.ExternallyMutableStore = {
                initialValues: { label: "ééé" },
                version: 1,
                prepare: () => async () => {},
                assertWritable: () => {},
                async externalSet() {
                    return {};
                },
                async forgetVersion() {},
            };
            const ds = createDatasource({
                type: LabeledState,
                supervisor: labeledSupervisor,
                primaryKey: "id",
                store,
            });

            expect(ds.view.label).equals("ééé");
        });
    });

    describe("store metadata", () => {
        class MirrorState {
            foo? = "bar";
        }

        const mirrorSupervisor = BehaviorSupervisor({
            id: "mirrorState",
            State: MirrorState,

            schema: new DatatypeModel({
                name: "MirrorState",
                type: "struct",

                children: [FieldElement({ name: "foo", id: 1, type: "string" })],
            }),
        });

        class MirrorStore implements Datasource.ExternallyMutableStore {
            initialValues: Val.Struct;
            version: number;
            consumer?: Datasource.ExternallyMutableStore.Consumer;

            constructor(initialValues: Val.Struct = {}, version = 1) {
                this.initialValues = initialValues;
                this.version = version;
            }

            assertWritable() {}

            prepare() {
                return async () => {};
            }

            async forgetVersion() {}

            async externalSet(values: Val.StructMap) {
                const version = values.get("__version__");
                if (typeof version === "number") {
                    this.version = version;
                }
                await this.consumer?.integrate(values)?.();
                return {};
            }
        }

        function report(values: Record<string, Val>): Val.StructMap {
            return new Map(Object.entries(values));
        }

        function createMirror(store: MirrorStore, onChange?: (props: string[]) => void) {
            return createDatasource({
                type: MirrorState,
                supervisor: mirrorSupervisor,
                primaryKey: "id",
                store,
                onChange,
            });
        }

        it("does not seed metadata as state", async () => {
            const store = new MirrorStore({ 1: "hi", __version__: 5, __features__: "FOO" }, 5);

            await withReference(createMirror(store), ({ state }) => {
                const raw = rawValuesOf(state);
                expect("__version__" in raw).false;
                expect("__features__" in raw).false;
                expect(state.foo).equals("hi");
            });
        });

        it("omits the version from reported changes", async () => {
            const changes = new Array<string[]>();
            const store = new MirrorStore({ 1: "hi" }, 5);
            const ds = createMirror(store, props => {
                changes.push(props);
            });

            await store.externalSet(report({ 1: "yo", __version__: 6 }));

            expect(changes).deep.equals([["1"]]);
            expect(ds.version).equals(6);
            await withReference(ds, ({ state }) => {
                expect("__version__" in rawValuesOf(state)).false;
                expect(state.foo).equals("yo");
            });
        });

        describe("decoded bitmap values", () => {
            const bitmap = (encoded?: number) => {
                const value: Val.Struct = {};
                if (encoded !== undefined) {
                    Object.defineProperty(value, BitmapEncodedValue, { value: encoded });
                }
                return value;
            };

            async function mirrorWith(initial: Val.Struct) {
                const changes = new Array<string[]>();
                const store = new MirrorStore(initial, 5);
                const ds = createMirror(store, props => {
                    changes.push(props);
                });
                const held = () => withReference(ds, ({ state }) => encodedBitmapValue(rawValuesOf(state)[1]));
                return { changes, store, held };
            }

            it("reports a change when only bits no field names change", async () => {
                const { changes, store, held } = await mirrorWith({});

                await store.externalSet(report({ 1: bitmap(0b01) }));
                await store.externalSet(report({ 1: bitmap(0b11) }));
                await store.externalSet(report({ 1: bitmap(0b11) }));

                expect(changes).deep.equals([["1"], ["1"]]);
                expect(await held()).equals(0b11);
            });

            it("takes the encoded value of a report with equal fields without reporting a change", async () => {
                const { changes, store, held } = await mirrorWith({ 1: bitmap() });

                await store.externalSet(report({ 1: bitmap(0b11) }));

                expect(changes).deep.equals([]);
                expect(await held()).equals(0b11);
            });

            it("keeps the encoded value when a report with equal fields has none", async () => {
                const { changes, store, held } = await mirrorWith({});

                await store.externalSet(report({ 1: bitmap(0b11) }));
                await store.externalSet(report({ 1: bitmap() }));

                expect(changes).deep.equals([["1"]]);
                expect(await held()).equals(0b11);
            });
        });

        it("reports no change when only the version changes", async () => {
            const changes = new Array<string[]>();
            const store = new MirrorStore({ 1: "hi" }, 5);
            const ds = createMirror(store, props => {
                changes.push(props);
            });

            await store.externalSet(report({ __version__: 6 }));

            expect(changes).deep.equals([]);
            expect(ds.version).equals(6);
        });

        it("reports no change when a peer repeats a value with a new version", async () => {
            const changes = new Array<string[]>();
            const store = new MirrorStore({ 1: "hi" }, 5);
            const ds = createMirror(store, props => {
                changes.push(props);
            });

            await store.externalSet(report({ 1: "hi", __version__: 6 }));

            expect(changes).deep.equals([]);
            expect(ds.version).equals(6);
        });
    });

    describe("mirror writes", () => {
        class WriteState {
            foo? = "bar";
            other? = "baz";
            scratch? = "local";
        }

        const writeSupervisor = BehaviorSupervisor({
            id: "writeState",
            State: WriteState,

            schema: new ClusterModel({
                id: 0xfff1_fc97,
                name: "WriteState",

                children: [
                    AttributeElement({ id: 1, name: "Foo", type: "string" }),
                    AttributeElement({ id: 2, name: "Other", type: "string" }),
                    FieldElement({ id: 3, name: "Scratch", type: "string" }),
                ],
            }),
        });

        class RecordingMirrorStore implements Datasource.ExternallyMutableStore {
            initialValues: Val.Struct;
            version = 1;
            consumer?: Datasource.ExternallyMutableStore.Consumer;
            sets = new Array<Val.Struct>();

            constructor(initialValues: Val.Struct) {
                this.initialValues = initialValues;
            }

            assertWritable() {}

            prepare(values: Val.Struct, _path?: DataModelPath) {
                return () => this.send(values);
            }

            send(values: Val.Struct) {
                this.sets.push({ ...values });
            }

            async forgetVersion() {}

            async externalSet() {
                return {};
            }
        }

        it("sends an unchanged assignment without a change, a version step or stateChanged", async () => {
            const store = new RecordingMirrorStore({ 1: "bar", 2: "baz" });
            const stateChanged = Observable<[context?: ValueSupervisor.Session]>();
            let stateChanges = 0;
            stateChanged.on(() => {
                stateChanges++;
            });
            const changes = new Array<string[]>();
            const ds = createDatasource({
                type: WriteState,
                supervisor: writeSupervisor,
                primaryKey: "id",
                store,
                events: { stateChanged },
                onChange: props => {
                    changes.push(props);
                },
            });
            const version = ds.version;

            await withReference(ds, ({ state }) => {
                state.foo = "bar";
            });

            expect(store.sets).deep.equals([{ 1: "bar" }]);
            expect(stateChanges).equals(0);
            expect(changes).deep.equals([]);
            expect(ds.version).equals(version);
        });

        it("refuses a change through the root reference while the store refuses every change", async () => {
            const refusal = new ImplementationError("the remote node takes no writes");
            class RefusingStore extends RecordingMirrorStore {
                override assertWritable() {
                    throw refusal;
                }
            }
            const store = new RefusingStore({ 1: "bar" });
            const ds = createDatasource({ type: WriteState, supervisor: writeSupervisor, primaryKey: "id", store });

            await withReference(ds, ({ state }) => {
                const root = Internal.referenceOf(state);
                if (root === undefined) {
                    expect.fail("the state has no reference");
                }

                let changed = false;
                expect(() =>
                    root.change(() => {
                        changed = true;
                    }, "foo"),
                ).throws(refusal);
                expect(changed).false;
            });

            expect(store.sets).deep.equals([]);
        });

        it("sends every assigned member and changes nothing locally", async () => {
            const store = new RecordingMirrorStore({ 1: "bar", 2: "baz", 3: "local" });
            const changes = new Array<string[]>();
            const ds = createDatasource({
                type: WriteState,
                supervisor: writeSupervisor,
                primaryKey: "id",
                store,
                onChange: props => {
                    changes.push(props);
                },
            });

            await withReference(ds, ({ state }) => {
                state.foo = "new";
                state.scratch = "changed";
            });

            expect(store.sets).deep.equals([{ 1: "new", 3: "changed" }]);
            expect(ds.view.foo).equals("bar");
            expect(ds.view.scratch).equals("local");
            expect(changes).deep.equals([]);
        });

        it("logs a failing change broadcast and observer and still announces the rest", async () => {
            const store = new RecordingMirrorStore({ 1: "bar", 2: "baz" });
            const foo$Changed = Observable<[value: string, oldValue: string, context?: ValueSupervisor.Session]>();
            foo$Changed.on(() => {
                throw new Error("observer failure");
            });
            const other$Changed = Observable<[value: string, oldValue: string, context?: ValueSupervisor.Session]>();
            const others = new Array<string>();
            other$Changed.on(value => {
                others.push(value);
            });
            createDatasource({
                type: WriteState,
                supervisor: writeSupervisor,
                primaryKey: "id",
                store,
                events: { foo$Changed, other$Changed },
                onChange: () => {
                    throw new Error("broadcast failure");
                },
            });
            const { consumer } = store;
            if (consumer === undefined) {
                expect.fail("the datasource did not bind to its store");
            }

            const announce = consumer.integrate(
                new Map([
                    ["1", "new"],
                    ["2", "qux"],
                ]),
            );
            const warnings = await captureWarningsOf(async () => {
                await announce?.();
            });

            expect(others).deep.equals(["qux"]);
            const logged = warnings.map(({ text }) => text).join("\n");
            expect(logged).contains("broadcast failure");
            expect(logged).contains("observer failure");
        });

        describe("nested writes", () => {
            class NestedState {
                compound: { subfield: number } = { subfield: 0 };
                bits: { flag: boolean } = { flag: false };
                items: number[] = [];
            }

            const nestedSupervisor = BehaviorSupervisor({
                id: "nestedState",
                State: NestedState,

                schema: new ClusterModel({
                    id: 0xfff1_fc98,
                    name: "NestedState",

                    children: [
                        AttributeElement({
                            id: 4,
                            name: "Compound",
                            type: "struct",
                            children: [FieldElement({ id: 0, name: "Subfield", type: "int8" })],
                        }),
                        AttributeElement({
                            id: 5,
                            name: "Bits",
                            type: "map8",
                            children: [FieldElement({ name: "Flag", constraint: "0" })],
                        }),
                        AttributeElement({
                            id: 6,
                            name: "Items",
                            type: "list",
                            children: [FieldElement({ name: "entry", type: "uint8" })],
                        }),
                    ],
                }),
            });

            async function sentBy(mutate: (state: NestedState) => void) {
                const store = new RecordingMirrorStore({ 4: { subfield: 0 }, 5: { flag: false }, 6: [1, 2] });
                const ds = createDatasource({
                    type: NestedState,
                    supervisor: nestedSupervisor,
                    primaryKey: "id",
                    store,
                });
                await withReference(ds, ({ state }) => mutate(state));
                return store.sets.map(set => Object.keys(set));
            }

            it("sends a struct field's write as its attribute", async () => {
                expect(
                    await sentBy(state => {
                        state.compound.subfield = 7;
                    }),
                ).deep.equals([["4"]]);
            });

            it("sends a bitmap bit's write as its attribute", async () => {
                expect(
                    await sentBy(state => {
                        state.bits.flag = true;
                    }),
                ).deep.equals([["5"]]);
            });

            it("sends a list entry's write as its attribute", async () => {
                expect(
                    await sentBy(state => {
                        state.items[1] = 9;
                    }),
                ).deep.equals([["6"]]);
            });
        });

        it("does not make a sent attribute the store does not hold local", async () => {
            const store = new RecordingMirrorStore({ 2: "baz" });
            const ds = createDatasource({ type: WriteState, supervisor: writeSupervisor, primaryKey: "id", store });

            await withReference(ds, ({ state }) => {
                state.foo = "new";
            });

            expect(store.sets).deep.equals([{ 1: "new" }]);
            expect(ds.view.foo).undefined;
        });

        it("does not resend an unchanged assignment after a commit within the same act", async () => {
            const store = new RecordingMirrorStore({ 1: "bar", 2: "baz" });
            const ds = createDatasource({ type: WriteState, supervisor: writeSupervisor, primaryKey: "id", store });

            await withReference(ds, async ({ context, state }) => {
                state.foo = "bar";
                await context.transaction.commit();
                ds.reference(context).other = "qux";
            });

            expect(store.sets).deep.equals([{ 1: "bar" }, { 2: "qux" }]);
        });

        describe("preparation before commit", () => {
            class PreparingMirrorStore extends RecordingMirrorStore {
                events = new Array<string>();
                refusal?: Error;

                override prepare(values: Val.Struct, path: DataModelPath) {
                    this.events.push(`prepare ${Object.keys(values).join(",")} at ${path}`);
                    if (this.refusal !== undefined) {
                        throw this.refusal;
                    }
                    return super.prepare({ ...values, prepared: true });
                }

                override send(values: Val.Struct) {
                    this.events.push("send");
                    super.send(values);
                }
            }

            function mirrorOf(store: RecordingMirrorStore, name = "Mirror") {
                return createDatasource({
                    type: WriteState,
                    supervisor: writeSupervisor,
                    primaryKey: "id",
                    store,
                    location: { endpoint: EndpointNumber(1), path: new DataModelPath(name) },
                });
            }

            it("sends what the store prepared, after preparing", async () => {
                const store = new PreparingMirrorStore({ 1: "bar" });
                const ds = mirrorOf(store);

                await withReference(ds, ({ state }) => {
                    state.foo = "new";
                });

                expect(store.events).deep.equals(["prepare 1 at Mirror", "send"]);
                expect(store.sets).deep.equals([{ 1: "new", prepared: true }]);
            });

            it("prepares nothing when the only assignment failed", async () => {
                const store = new PreparingMirrorStore({ 1: "bar" });
                const ds = mirrorOf(store);
                // A number for a string attribute fails locally, as the TLV encoder cannot write it
                const notAString = JSON.parse("5");

                await withReference(ds, ({ state }) => {
                    expect(() => (state.foo = notAString)).throws(DatatypeError);
                });

                expect(store.events).deep.equals([]);
            });

            it("rolls back without sending when the store refuses", async () => {
                const store = new PreparingMirrorStore({ 1: "bar" });
                store.refusal = new ImplementationError("refused by the store");
                const ds = mirrorOf(store);

                let caught: unknown;
                await withReference(ds, ({ state }) => {
                    state.foo = "new";
                }).catch(e => {
                    caught = e;
                });

                expect(caught).equals(store.refusal);
                expect(store.events).deep.equals(["prepare 1 at Mirror"]);
                expect(store.sets).deep.equals([]);
                expect(ds.view.foo).equals("bar");
            });

            it("refuses before any participant of the transaction commits", async () => {
                const first = new PreparingMirrorStore({ 1: "bar" });
                const second = new PreparingMirrorStore({ 1: "bar" });
                second.refusal = new ImplementationError("refused by the second store");
                const firstDs = mirrorOf(first, "First");
                const secondDs = mirrorOf(second, "Second");

                let caught: unknown;
                try {
                    await LocalActorContext.act("two mirrors", context => {
                        firstDs.reference(context).foo = "first";
                        secondDs.reference(context).foo = "second";
                    });
                } catch (e) {
                    caught = e;
                }

                expect(caught).equals(second.refusal);
                expect(first.events).deep.equals(["prepare 1 at First"]);
                expect(first.sets).deep.equals([]);
            });

            it("refuses to drop assigned values that the remote store did not prepare", async () => {
                const store = new PreparingMirrorStore({ 1: "bar" });
                const ds = mirrorOf(store);

                await LocalActorContext.act("commit without settling", context => {
                    ds.reference(context).foo = "new";
                    const reference = [...context.transaction.participants].find(
                        ({ settled }) => settled !== undefined,
                    );
                    expect(() => reference?.commit1?.()).throws(InternalError, "did not prepare");
                });
            });

            it("adds no settled hook to a reference that does not mirror a remote node", async () => {
                const ds = createDatasource();

                await LocalActorContext.act("local write", context => {
                    ds.reference(context).foo = "new";
                    expect(context.transaction.participants.size).greaterThan(0);
                    for (const participant of context.transaction.participants) {
                        expect(participant.settled, participant.toString()).undefined;
                    }
                });
            });
        });

        it("does not send a fabric-scoped list whose assignment failed and was caught, also with a later assignment", async () => {
            const entry = {
                privilege: AccessControlCluster.AccessControlEntryPrivilege.Administer,
                authMode: AccessControlCluster.AccessControlEntryAuthMode.Case,
                subjects: [NodeId(0x1234)],
                targets: null,
                fabricIndex: FabricIndex(1),
            };
            const store = new RecordingMirrorStore({ 0: [entry] });
            const ds = createDatasource({
                type: AccessControlServer.State,
                supervisor: AccessControlServer.supervisor,
                primaryKey: "id",
                store,
            });

            // Not a number, so the mirror refuses it locally rather than forwarding it to the device
            const invalidPrivilege: number = Number.NaN;
            let refusal: unknown;
            await withReference(ds, ({ state }) => {
                try {
                    // The first entry is assigned before the second fails validation
                    state.acl = [entry, { ...entry, privilege: invalidPrivilege }];
                } catch (e) {
                    refusal = e;
                }
                state.extension = [];
            });

            expect(refusal).not.undefined;
            expect(store.sets.map(set => Object.keys(set))).deep.equals([["1"]]);
        });
    });

    describe("$Changing events", () => {
        it("trigger before transaction commit", async () => {
            const events = {
                foo$Changing: AsyncObservable<any>(),
            };

            let observed = false;

            const ds = createDatasource({ events });

            events.foo$Changing.on(async (newValue, oldValue) => {
                observed = true;

                expect(newValue).equals("!bar");
                expect(oldValue).equals("bar");

                // Ensure canonical value has not yet changed
                expect(ds.view.foo).equals("bar");
            });

            await withReference(ds, async ({ state }) => {
                state.foo = "!bar";
            });

            expect(ds.view.foo).equals("!bar");
            expect(observed).true;
        });

        it("announce again after the write they refused was rolled back", async () => {
            const events = { foo$Changing: Observable<any>() };
            const ds = createDatasource({ events });

            const announced = new Array<unknown>();
            events.foo$Changing.on(newValue => {
                announced.push(newValue);
                throw new ImplementationError("refused");
            });

            await LocalActorContext.act("test-datasource", async context => {
                const state = ds.reference(context);

                // The second write must reach validation even though it repeats the value the first was refused for
                for (let attempt = 0; attempt < 2; attempt++) {
                    try {
                        state.foo = "!bar";
                        await context.transaction.commit();
                    } catch (error) {
                        expect(error instanceof Error ? error.message : String(error)).contains("refused");
                    }
                }
            });

            expect(announced).deep.equals(["!bar", "!bar"]);
            expect(ds.view.foo).equals("bar");
        });

        it("announce the stored value as old after another transaction committed in between", async () => {
            const events = { foo$Changing: Observable<any>() };
            const ds = createDatasource({ events });

            const oldValues = new Array<unknown>();
            events.foo$Changing.on((_newValue, oldValue) => void oldValues.push(oldValue));

            await LocalActorContext.act("test-datasource", async context => {
                const state = ds.reference(context);

                state.foo = "a";
                await context.transaction.commit();

                await withReference(ds, ({ state }) => (state.foo = "b"));

                state.foo = "c";
                await context.transaction.commit();
            });

            expect(oldValues).deep.equals(["bar", "a", "b"]);
            expect(ds.view.foo).equals("c");
        });

        it("handles mixed sync/async observers sequentially", async () => {
            const event = AsyncObservable<any>();

            const ds = createDatasource({ events: { foo$Changing: event } });

            const observations = Array<number>();

            event.on((_oldValue, _newValue, context) => {
                ds.reference(context).foo = "y";
                observations.push(1);
            });
            event.on(async () => {
                observations.push(2);
            });
            event.on(() => {
                observations.push(3);
            });
            event.on(async (_oldValue, _newValue, context) => {
                ds.reference(context).foo = "z";
                observations.push(4);
            });

            await withReference(ds, async ({ state }) => (state.foo = "x"));

            expect(ds.view.foo).equals("z");
            expect(observations).deep.equals([1, 2, 3, 4, 1, 2, 3, 4]);
        });

        it("allows 4 cascading mutation", async () => {
            const events = { foo$Changing: AsyncObservable<any>() };

            const ds = createDatasource({ events });

            events.foo$Changing.on((newValue, _oldValue, context) => {
                if (newValue.length < 4) {
                    ds.reference(context).foo = `${newValue}x`;
                }
            });

            await withReference(ds, async ({ state }) => (state.foo = "x"));

            expect(ds.view.foo).equals("xxxx");
        });

        async function assertRejects(
            type: new () => Error,
            message: string,
            observer: (ds: Datasource<typeof MyState>, ...args: any[]) => MaybePromise,
        ) {
            const events = { foo$Changing: AsyncObservable<any>() };

            const ds = createDatasource({ events });

            events.foo$Changing.on((...args: any[]) => observer(ds, ...args));

            await expect(withReference(ds, async ({ state }) => (state.foo = "x"))).eventually.rejectedWith(
                type,
                message,
            );

            expect(ds.view.foo).equals("bar");
        }

        it("disallows infinite cascading mutations", async () => {
            await assertRejects(
                UnsettledStateError,
                "State has not settled after 5 pre-commit cycles which likely indicates an infinite loop",
                async (ds, newValue, _oldValue, context) => {
                    ds.reference(context).foo = `${newValue}x`;
                },
            );
        });

        it("aborts on sync listener error", async () => {
            await assertRejects(Error, "oops", () => {
                throw new Error("oops");
            });
        });

        it("aborts on async listener error", async () => {
            await assertRejects(Error, "oops", async () => {
                throw new Error("oops");
            });
        });
    });

    describe("$Changed events", () => {
        it("trigger after transaction commit", async () => {
            const events = {
                foo$Changed: Observable<any>(),
            };

            let changed = false;
            const result = new Promise(resolve =>
                events.foo$Changed.on((...args: any[]) => {
                    changed = true;
                    resolve(args);
                }),
            );

            let actualContext: ActionContext | undefined;

            await withDatasourceAndReference({ events }, async ({ context, state }) => {
                actualContext = context;

                await context.transaction.commit();

                expect(changed).false;

                state.foo = "BAR";

                expect(changed).false;

                // Auto-commit
            });

            expect(changed).true;

            await expect(result).eventually.deep.equal(["BAR", "bar", actualContext]);
        });
    });

    describe("subfield events", () => {
        const Schema = new DatatypeModel({
            name: "StateWithSubfields",
            type: "struct",
            children: [
                new FieldModel({
                    name: "compound",
                    type: "struct",
                    children: [
                        new FieldModel({
                            name: "subfield",
                            type: "int8",
                        }),
                        new FieldModel({
                            name: "subfield2",
                            type: "bool",
                            conformance: "O",
                        }),
                    ],
                }),

                new FieldModel({
                    name: "name",
                    type: "string",
                }),
            ],
        });

        class Compound {
            subfield: number = 0;
            subfield2?: boolean;
        }

        class State {
            compound = new Compound();
            name = "Anonymous";
        }

        class Events {
            compound$Changing = Observable<[Compound, Compound], MaybePromise>();
            compound$Changed = Observable<[Compound, Compound], MaybePromise>();
            name$Changing = Observable<[string, string], MaybePromise>();
            name$Changed = Observable<[string, string], MaybePromise>();
        }

        type Result = { type: "changed" | "changing"; oldValue: Compound | string; newValue: Compound | string }[];

        async function test({
            setup,
            start,
            expected,
        }: {
            setup?: (events: Events, state: State) => void;
            start?: (state: State) => void;
            expected: Result;
        }) {
            const events = new Events();

            const output = [] as Result;

            if (!start) {
                start = state => {
                    state.compound.subfield = 1;
                };
            }

            await withDatasourceAndReference(
                {
                    type: State,
                    supervisor: RootSupervisor.for(Schema),
                    events: events as unknown as Datasource.Events,
                },

                ({ state }) => {
                    events.compound$Changing.on((newValue, oldValue) => {
                        output.push({ type: "changing", newValue: { ...newValue }, oldValue: { ...oldValue } });
                    });

                    events.compound$Changed.on((newValue, oldValue) => {
                        output.push({ type: "changed", newValue: { ...newValue }, oldValue: { ...oldValue } });
                    });

                    events.name$Changing.on((newValue, oldValue) => {
                        output.push({ type: "changing", newValue, oldValue });
                    });

                    events.name$Changed.on((newValue, oldValue) => {
                        output.push({ type: "changed", newValue, oldValue });
                    });

                    setup?.(events, state);
                    start(state);
                },
            );

            expect(output).deep.equals(expected);
        }

        it("trigger", async () => {
            await test({
                expected: [
                    {
                        type: "changing",
                        newValue: { subfield: 1, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                    {
                        type: "changed",
                        newValue: { subfield: 1, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                ],
            });
        });

        it("trigger as secondary change from different field", async () => {
            await test({
                setup(events, state) {
                    events.name$Changing.on(() => {
                        state.compound.subfield = 1;
                    });
                },

                start(state) {
                    state.name = "Fred";
                },

                expected: [
                    {
                        type: "changing",
                        newValue: "Fred",
                        oldValue: "Anonymous",
                    },
                    {
                        type: "changing",
                        newValue: { subfield: 1, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                    {
                        type: "changed",
                        newValue: { subfield: 1, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                    {
                        type: "changed",
                        newValue: "Fred",
                        oldValue: "Anonymous",
                    },
                ],
            });
        });

        it("trigger from second change to same subfield", async () => {
            await test({
                setup(events, state) {
                    events.compound$Changing.on(() => {
                        state.compound.subfield = 2;
                    });
                },

                expected: [
                    {
                        type: "changing",
                        newValue: { subfield: 1, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                    {
                        type: "changing",
                        newValue: { subfield: 2, subfield2: undefined },
                        oldValue: { subfield: 1, subfield2: undefined },
                    },
                    {
                        type: "changed",
                        newValue: { subfield: 2, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                ],
            });
        });

        it("trigger from second change on different subfield", async () => {
            await test({
                setup(events, state) {
                    events.compound$Changing.on(() => {
                        state.compound.subfield2 = true;
                    });
                },

                expected: [
                    {
                        type: "changing",
                        newValue: { subfield: 1, subfield2: undefined },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                    {
                        type: "changing",
                        newValue: { subfield: 1, subfield2: true },
                        oldValue: { subfield: 1, subfield2: undefined },
                    },
                    {
                        type: "changed",
                        newValue: { subfield: 1, subfield2: true },
                        oldValue: { subfield: 0, subfield2: undefined },
                    },
                ],
            });
        });
    });

    describe("bitfield events", () => {
        const Schema = new DatatypeModel({
            name: "StateWithBitmap",
            type: "struct",
            children: [
                new FieldModel({
                    name: "bits",
                    type: "map8",
                    children: [
                        new FieldModel({
                            name: "flag",
                            constraint: "0",
                        }),
                        new FieldModel({
                            name: "field",
                            constraint: "1 to 3",
                        }),
                    ],
                }),
            ],
        });

        interface Bits {
            flag: boolean;
            field?: number;
        }

        class State {
            bits: Bits = {
                flag: false,
            };
        }

        class Events {
            bits$Changing = Observable<[Bits, Bits], MaybePromise>();
            bits$Changed = Observable<[Bits, Bits], MaybePromise>();
        }

        type Result = { type: "changed" | "changing"; oldValue: Bits; newValue: Bits }[];

        async function test({
            setup,
            start,
            expected,
        }: {
            setup?: (events: Events, state: State) => void;
            start?: (state: State) => void;
            expected: Result;
        }) {
            const events = new Events();

            const output = [] as Result;

            if (!start) {
                start = state => {
                    state.bits.flag = true;
                };
            }

            await withDatasourceAndReference(
                {
                    type: State,
                    supervisor: RootSupervisor.for(Schema),
                    events: events as unknown as Datasource.Events,
                },

                ({ state }) => {
                    events.bits$Changing.on((newValue, oldValue) => {
                        output.push({ type: "changing", newValue: { ...newValue }, oldValue: { ...oldValue } });
                    });

                    events.bits$Changed.on((newValue, oldValue) => {
                        output.push({ type: "changed", newValue: { ...newValue }, oldValue: { ...oldValue } });
                    });

                    setup?.(events, state);
                    start(state);
                },
            );

            expect(output).deep.equals(expected);
        }

        it("trigger on flag", async () => {
            await test({
                expected: [
                    {
                        type: "changing",
                        newValue: { flag: true, field: undefined },
                        oldValue: { flag: false },
                    },
                    {
                        type: "changed",
                        newValue: { flag: true },
                        oldValue: { flag: false },
                    },
                ],
            });
        });

        it("trigger on bitfield", async () => {
            await test({
                start(state) {
                    state.bits.field = 1;
                },

                expected: [
                    {
                        type: "changing",
                        newValue: { flag: false, field: 1 },
                        oldValue: { flag: false },
                    },
                    {
                        type: "changed",
                        newValue: { flag: false, field: 1 },
                        oldValue: { flag: false },
                    },
                ],
            });
        });

        it("trigger on bitfield in response to flag events", async () => {
            await test({
                setup(events, state) {
                    events.bits$Changing.on(() => {
                        switch (state.bits.field) {
                            case undefined:
                                state.bits.field = 1;
                                break;

                            case 2:
                                state.bits.field = 3;
                                break;
                        }
                    });

                    events.bits$Changed.on(() => {
                        if (state.bits.field === 1) {
                            state.bits.field = 2;
                        }
                    });
                },

                expected: [
                    {
                        type: "changing",
                        newValue: { flag: true, field: undefined },
                        oldValue: { flag: false },
                    },
                    {
                        type: "changing",
                        newValue: { flag: true, field: 1 },
                        oldValue: { flag: true },
                    },
                    {
                        type: "changed",
                        newValue: { flag: true, field: 1 },
                        oldValue: { flag: false },
                    },
                    {
                        type: "changing",
                        newValue: { flag: true, field: 2 },
                        oldValue: { flag: true, field: 1 },
                    },
                    {
                        type: "changing",
                        newValue: { flag: true, field: 3 },
                        oldValue: { flag: true, field: 2 },
                    },
                    {
                        type: "changed",
                        newValue: { flag: true, field: 3 },
                        oldValue: { flag: true, field: 1 },
                    },
                ],
            });
        });
    });

    describe("interactionComplete observer lifecycle (local session)", () => {
        function createLocalSession(
            context: ValueSupervisor.Session,
            interactionComplete: AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>,
        ): ValueSupervisor.LocalActorSession {
            return {
                ...context,
                authorityAt: () => AccessControl.Authority.Granted,
                interactionComplete,
            } as unknown as ValueSupervisor.LocalActorSession;
        }

        it("registers observer on interactionComplete when write occurs with local session", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            const ds = createDatasource();

            await LocalActorContext.act("test", async context => {
                const session = createLocalSession(context, interactionComplete);
                const state = ds.reference(session) as MyState;
                state.foo = "changed";
                expect(interactionComplete.isObserved).equals(true);
            });

            ds.close();
        });

        it("removes observer from interactionComplete when datasource is closed", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            const ds = createDatasource();

            await LocalActorContext.act("test", async context => {
                const session = createLocalSession(context, interactionComplete);
                const state = ds.reference(session) as MyState;
                state.foo = "changed";
            });

            expect(interactionComplete.isObserved).equals(true);

            ds.close();

            expect(interactionComplete.isObserved).equals(false);
        });

        it("fires interactionEnd event and deregisters when interactionComplete emits with session", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            let interactionEndFired = false;
            const events = {
                interactionEnd: AsyncObservable<[session?: ValueSupervisor.Session]>(),
            };
            events.interactionEnd.on(() => {
                interactionEndFired = true;
            });

            const ds = createDatasource({ events });

            let capturedSession: ValueSupervisor.LocalActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createLocalSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "changed";
            });

            await interactionComplete.emit(capturedSession);

            expect(interactionEndFired).equals(true);
            expect(interactionComplete.isObserved).equals(false);

            ds.close();
        });

        it("observer removes itself from interactionComplete when it fires", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            const ds = createDatasource();

            let capturedSession: ValueSupervisor.LocalActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createLocalSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "changed";
            });

            expect(interactionComplete.isObserved).equals(true);

            await interactionComplete.emit(capturedSession);

            expect(interactionComplete.isObserved).equals(false);

            // close() must be safe after the observer has already deregistered itself
            ds.close();
        });

        it("fires interactionBegin event on first write with local session", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            let interactionBeginCount = 0;
            let interactionBeginSession: ValueSupervisor.Session | undefined;
            const events = {
                interactionBegin: Observable<[session?: ValueSupervisor.Session]>(),
            };
            events.interactionBegin.on(s => {
                interactionBeginCount++;
                interactionBeginSession = s;
            });

            const ds = createDatasource({ events });

            let capturedSession: ValueSupervisor.LocalActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createLocalSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "changed";
            });

            expect(interactionBeginCount).equals(1);
            expect(interactionBeginSession).equals(capturedSession);

            ds.close();
        });

        it("does not re-fire interactionBegin on subsequent writes within the same local session", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            let interactionBeginCount = 0;
            const events = {
                interactionBegin: Observable<[session?: ValueSupervisor.Session]>(),
            };
            events.interactionBegin.on(() => {
                interactionBeginCount++;
            });

            const ds = createDatasource({ events });

            await LocalActorContext.act("test", async context => {
                const capturedSession = createLocalSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "first";
                // Second write in the same session — interactionBegin must not re-fire
                state.foo = "second";
            });

            expect(interactionBeginCount).equals(1);

            ds.close();
        });

        it("fires interactionBegin only once across multiple datasources in a single local act()", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            let beginCount = 0;
            const mkEvents = () => {
                const events = { interactionBegin: Observable<[session?: ValueSupervisor.Session]>() };
                events.interactionBegin.on(() => {
                    beginCount++;
                });
                return events;
            };

            const ds1 = Datasource({
                entropy: MockCrypto(),
                location: { endpoint: EndpointNumber(1), path: new DataModelPath("DS1") },
                type: MyState,
                supervisor,
                events: mkEvents(),
            });
            const ds2 = Datasource({
                entropy: MockCrypto(),
                location: { endpoint: EndpointNumber(1), path: new DataModelPath("DS2") },
                type: MyState,
                supervisor,
                events: mkEvents(),
            });

            await LocalActorContext.act("test", async context => {
                const session = createLocalSession(context, interactionComplete);
                (ds1.reference(session) as MyState).foo = "ds1";
                (ds2.reference(session) as MyState).foo = "ds2";
            });

            // interactionBegin should fire exactly once for the session, not once per datasource
            expect(beginCount).equals(1);

            ds1.close();
            ds2.close();
        });

        it("re-registers observer and re-fires interactionBegin when local session is reused for another interaction", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.LocalActorSession]>();
            let interactionBeginCount = 0;
            const events = {
                interactionBegin: Observable<[session?: ValueSupervisor.Session]>(),
            };
            events.interactionBegin.on(() => {
                interactionBeginCount++;
            });

            const ds = createDatasource({ events });

            let capturedSession: ValueSupervisor.LocalActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createLocalSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "first";
            });

            expect(interactionBeginCount).equals(1);
            expect(interactionComplete.isObserved).equals(true);

            // Natural completion of first interaction
            await interactionComplete.emit(capturedSession);

            expect(interactionComplete.isObserved).equals(false);

            // Second interaction on the same session must re-register the observer and re-fire interactionBegin
            await LocalActorContext.act("test", async context => {
                capturedSession!.transaction = context.transaction;
                const state = ds.reference(capturedSession!) as MyState;
                state.foo = "second";
            });

            expect(interactionBeginCount).equals(2);
            expect(interactionComplete.isObserved).equals(true);

            ds.close();
        });
    });

    describe("interactionComplete observer lifecycle", () => {
        function createRemoteSession(
            context: ValueSupervisor.Session,
            interactionComplete: AsyncObservable<[session?: ValueSupervisor.RemoteActorSession]>,
        ): ValueSupervisor.RemoteActorSession {
            return {
                ...context,
                subject: { kind: "node", id: NodeId(1n) },
                authorityAt: () => AccessControl.Authority.Granted,
                interactionComplete,
                interactionStarted: undefined,
            } as unknown as ValueSupervisor.RemoteActorSession;
        }

        it("registers observer on interactionComplete when write occurs with remote session", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.RemoteActorSession]>();
            const ds = createDatasource();

            await LocalActorContext.act("test", async context => {
                const session = createRemoteSession(context, interactionComplete);
                const state = ds.reference(session) as MyState;
                state.foo = "changed";
                expect(interactionComplete.isObserved).equals(true);
            });

            ds.close();
        });

        it("removes observer from interactionComplete when datasource is closed", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.RemoteActorSession]>();
            const ds = createDatasource();

            await LocalActorContext.act("test", async context => {
                const session = createRemoteSession(context, interactionComplete);
                const state = ds.reference(session) as MyState;
                state.foo = "changed";
            });

            expect(interactionComplete.isObserved).equals(true);

            ds.close();

            expect(interactionComplete.isObserved).equals(false);
        });

        it("fires interactionEnd event and deregisters when interactionComplete emits with session", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.RemoteActorSession]>();
            let interactionEndFired = false;
            const events = {
                interactionEnd: AsyncObservable<[session?: ValueSupervisor.Session]>(),
            };
            events.interactionEnd.on(() => {
                interactionEndFired = true;
            });

            const ds = createDatasource({ events });

            let capturedSession: ValueSupervisor.RemoteActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createRemoteSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "changed";
            });

            await interactionComplete.emit(capturedSession);

            expect(interactionEndFired).equals(true);
            expect(interactionComplete.isObserved).equals(false);

            ds.close();
        });

        it("observer removes itself from interactionComplete when it fires", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.RemoteActorSession]>();
            const ds = createDatasource();

            let capturedSession: ValueSupervisor.RemoteActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createRemoteSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "changed";
            });

            expect(interactionComplete.isObserved).equals(true);

            await interactionComplete.emit(capturedSession);

            expect(interactionComplete.isObserved).equals(false);

            // close() must be safe after the observer has already deregistered itself
            ds.close();
        });

        it("re-registers observer when session is reused for another interaction", async () => {
            const interactionComplete = AsyncObservable<[session?: ValueSupervisor.RemoteActorSession]>();
            let interactionBeginCount = 0;
            const events = {
                interactionBegin: Observable<[session?: ValueSupervisor.Session]>(),
            };
            events.interactionBegin.on(() => {
                interactionBeginCount++;
            });

            const ds = createDatasource({ events });

            let capturedSession: ValueSupervisor.RemoteActorSession | undefined;
            await LocalActorContext.act("test", async context => {
                capturedSession = createRemoteSession(context, interactionComplete);
                const state = ds.reference(capturedSession) as MyState;
                state.foo = "first";
            });

            expect(interactionBeginCount).equals(1);
            expect(interactionComplete.isObserved).equals(true);

            // Natural completion of first interaction
            await interactionComplete.emit(capturedSession);

            expect(interactionComplete.isObserved).equals(false);
            expect(capturedSession!.interactionStarted).equals(false);

            // Second interaction on the same session must re-register the observer
            await LocalActorContext.act("test", async context => {
                capturedSession!.transaction = context.transaction;
                const state = ds.reference(capturedSession!) as MyState;
                state.foo = "second";
            });

            expect(interactionBeginCount).equals(2);
            expect(interactionComplete.isObserved).equals(true);

            ds.close();
        });
    });
});
