/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Behavior } from "#behavior/Behavior.js";
import { ClusterBehavior } from "#behavior/cluster/ClusterBehavior.js";
import type { ClusterEvents } from "#behavior/cluster/ClusterEvents.js";
import type { ActionContext } from "#behavior/context/ActionContext.js";
import type { OnlineEvent } from "#behavior/Events.js";
import type { BasicInformationBehavior, BasicInformationServer } from "#behaviors/basic-information";
import type { AsyncObservable, EventEmitter, MaybePromise, Observable } from "@matter/general";
import type { ClusterType } from "@matter/types";
import type { BasicInformation } from "@matter/types/clusters/basic-information";
import { MyCluster, type MyClusterTyping, MySchema } from "./cluster-behavior-test-util.js";

type MyClusterWithOptEvent = ClusterType.WithEnabledEvents<MyClusterTyping, "optEv">;
type BiWithStartup = ClusterType.WithEnabledEvents<BasicInformation, "startUp">;

const MyClusterBehavior = ClusterBehavior.for(MyCluster, MySchema);

describe("ClusterEvents", () => {
    describe("ClusterEvents type", () => {
        type Ep = ClusterEvents<MyClusterTyping, Behavior.Type>;

        it("extends EventEmitter", () => {
            ({}) as Ep satisfies EventEmitter;
        });

        it("extends EventEmitter within ClusterBehavior", () => {
            ({}) as InstanceType<typeof MyClusterBehavior.Events> satisfies EventEmitter;
        });

        it("extends EventEmitter with enabled", () => {
            type Ep2 = ClusterEvents<BiWithStartup, typeof BasicInformationBehavior>;
            ({}) as Ep2 satisfies EventEmitter;
        });

        it("includes required", () => {
            ({}) as Ep satisfies EventEmitter & {
                reqAttr$Changed: Observable<[value: string, oldValue: string, context: ActionContext], MaybePromise>;

                reqEv: AsyncObservable<[payload: string, context?: ActionContext]>;
            };
        });

        it("allows optional", () => {
            undefined satisfies Ep["optAttr$Changed"];
            void ({} as OnlineEvent<
                [boolean, boolean, context: ActionContext | undefined]
            > satisfies Ep["optAttr$Changed"]);
            undefined satisfies Ep["optEv"];
            void ({} as OnlineEvent<[string, context: ActionContext]> satisfies Ep["optEv"]);
        });
    });

    describe("EventsInstance", () => {
        type Ei = ClusterEvents<MyClusterTyping, Behavior.Type>;

        it("extends EventEmitter", () => {
            ({}) as Ei satisfies EventEmitter;
        });

        it("extends EventEmitter with swapped cluster", () => {
            ({}) as InstanceType<typeof MyClusterBehavior.Events> satisfies EventEmitter;

            ({}) as InstanceType<typeof MyClusterBehavior> satisfies { cluster: ClusterType.Concrete };

            type ToOmit = keyof ClusterEvents.Properties<MyClusterTyping>;

            type EquivalentToClusterEvents = Omit<InstanceType<typeof MyClusterBehavior.Events>, ToOmit> &
                keyof ClusterEvents.Properties<MyClusterTyping>;
            ({}) as EquivalentToClusterEvents satisfies EventEmitter;

            type Ei = ClusterEvents<MyClusterTyping, typeof MyClusterBehavior>;
            ({}) as Ei satisfies EventEmitter;
        });

        it("extends EventEmitter for real-world cluster with enabled events", () => {
            type Events = ClusterEvents<BiWithStartup, typeof BasicInformationBehavior>;
            ({}) as Events satisfies EventEmitter;
        });

        it("extends EventEmitter for real-world behavior", () => {
            type Events = ClusterEvents<BasicInformation, typeof BasicInformationBehavior>;
            ({}) as InstanceType<typeof BasicInformationBehavior.Events> satisfies EventEmitter;
            ({}) as Events satisfies EventEmitter;
        });

        it("extends EventEmitter for real-world server", () => {
            type Events = ClusterEvents<BasicInformation, typeof BasicInformationServer>;
            ({}) as InstanceType<typeof BasicInformationServer.Events> satisfies EventEmitter;
            ({}) as Events satisfies EventEmitter;
        });

        it("requires mandatory", () => {
            ({}) as Ei satisfies {
                reqAttr$Changed: Observable<[value: string, oldValue: string, context: ActionContext], MaybePromise>;

                reqEv: AsyncObservable<[payload: string, context: ActionContext]>;
            };
        });

        it("allows optional", () => {
            undefined satisfies Ei["optAttr$Changed"];
            void ({} as OnlineEvent<
                [boolean, boolean, context: ActionContext | undefined]
            > satisfies Ei["optAttr$Changed"]);
            undefined satisfies Ei["optEv"];
            void ({} as OnlineEvent<[string, context: ActionContext]> satisfies Ei["optEv"]);
        });
    });

    describe("Type", () => {
        it("extends EventEmitter on base behavior", () => {
            type Events = ClusterEvents.Type<MyClusterTyping, typeof ClusterBehavior>;
            ({} as InstanceType<Events>).addListener;
            ({}) as InstanceType<Events> satisfies EventEmitter;
        });

        it("extends EventEmitter on behavior with swapped cluster", () => {
            type Events = ClusterEvents.Type<MyClusterTyping, typeof MyClusterBehavior>;
            ({} as InstanceType<Events>).addListener;
            ({}) as InstanceType<Events> satisfies EventEmitter;
        });

        it("extends EventEmitter on behavior with swapped cluster having enabled events", () => {
            type Events = ClusterEvents.Type<MyClusterWithOptEvent, typeof MyClusterBehavior>;
            ({} as InstanceType<Events>).addListener;
            ({}) as InstanceType<Events> satisfies EventEmitter;
        });

        it("extends EventEmitter on real-world behavior", () => {
            type Events = ClusterEvents.Type<BasicInformation, typeof BasicInformationBehavior>;
            ({}) as InstanceType<Events> satisfies EventEmitter;
        });
    });

    describe("Properties", () => {
        it("specifies correct properties with enabled", () => {
            type Props = ClusterEvents.Properties<MyClusterWithOptEvent>;
            // Non-applicable component events (awesomeSauce, becameAwesome) are absent
            ({}) as keyof Props satisfies
                | "reqEv"
                | "optEv"
                | "reqAttr$Changing"
                | "reqAttr$Changed"
                | "optAttr$Changing"
                | "optAttr$Changed"
                | "condAttr$Changing"
                | "condAttr$Changed"
                | "condOptAttr1$Changing"
                | "condOptAttr1$Changed"
                | "condOptAttr2$Changing"
                | "condOptAttr2$Changed"
                | "optList$Changing"
                | "optList$Changed";
            "" as "reqEv" | "optEv" | "reqAttr$Changed" | "optAttr$Changed" satisfies keyof Props;
        });

        it("leaves behind EventEmitter when omitted from existing events", () => {
            type Props = ClusterEvents.Properties<MyClusterWithOptEvent>;

            type Events = Omit<InstanceType<typeof MyClusterBehavior.Events>, keyof Props>;
            ({}) as Events satisfies EventEmitter;
        });
    });
});
