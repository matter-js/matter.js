/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AccessControlServer } from "#behaviors/access-control";
import { ClientStructure } from "#node/client/ClientStructure.js";
import type { ServerNode } from "#node/ServerNode.js";
import { attribute, AttributeElement, FieldElement, Matter, uint8 } from "@matter/model";
import { MockServerNode, MockSite, subscribedPeer } from "@matter/node/testing";
import { Read } from "@matter/protocol";
import { AccessControl } from "@matter/types/clusters/access-control";
import { OnOff } from "@matter/types/clusters/on-off";

const FLAGS_ID = 0xfff4_0000;

class FlagsAccessControlServer extends AccessControlServer {
    declare state: FlagsAccessControlServer.State;
}

namespace FlagsAccessControlServer {
    export class State extends AccessControlServer.State {
        @attribute(FLAGS_ID, uint8)
        flags: number = 0;
    }
}

// The default root runs Groupcast, whose Listener needs the Auxiliary ACL feature
const FlagsServer = FlagsAccessControlServer.with("Extension", "Auxiliary");
const FlagsRoot = MockServerNode.RootEndpoint.with(FlagsServer);

// A bitmap and an unsigned integer have the same encoding, so the device sends what this model names as a bitmap
const controllerModel = Matter.withClusters(
    Matter.clusters(AccessControl.id)!.extend(
        {},
        AttributeElement(
            { id: FLAGS_ID, name: "Flags", type: "map8", conformance: "O", access: "R V" },
            FieldElement({ name: "First", constraint: "0" }),
            FieldElement({ name: "Second", constraint: "1" }),
        ),
    ),
);

// MockSite types controller config as Configuration<any>, which rejects behavior-state keys
const controllerOptions = { controller: { matter: controllerModel } } as any;

async function flagsPair(site: MockSite) {
    const { controller, device } = await site.addCommissionedPair({
        controller: controllerOptions,
        device: { type: FlagsRoot, accessControl: { flags: 1 } },
    });
    return { controller, device };
}

/**
 * The clusters of the peer a wildcard read skips as long as their data version is unchanged.
 */
function versionFilteredClusters(controller: ServerNode) {
    const structure = controller.peers.get("peer1")!.env.get(ClientStructure);
    const { dataVersionFilters } = structure.injectVersionFilters(
        Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered }),
    );
    return new Set<number>(dataVersionFilters?.map(({ path }) => path.clusterId));
}

describe("Peer data decode with the model of the node", () => {
    before(() => {
        MockTime.init();
    });

    it("decodes the values of a read", async () => {
        await using site = new MockSite();
        const { controller } = await flagsPair(site);

        const { flags } = await controller.peers.get("peer1")!.getStateOf("accessControl", ["flags"]);

        expect(flags).deep.equal({ first: true, second: false });
    });

    it("decodes a report of an established subscription", async () => {
        await using site = new MockSite();
        const { controller, device } = await flagsPair(site);
        const peer = await subscribedPeer(controller, "peer1");
        const flagsOf = () => Reflect.get(peer.stateOf("accessControl"), "flags");

        expect(flagsOf()).deep.equal({ first: true, second: false });

        const changed = Reflect.get(peer.eventsOf("accessControl"), "flags$Changed");
        if (changed === undefined) {
            expect.fail("No change event for the flags attribute");
        }
        const reported = new Promise<void>(resolve => {
            changed.on(() => resolve());
        });
        await device.setStateOf(FlagsServer, { flags: 2 });
        await MockTime.resolve(reported);

        expect(flagsOf()).deep.equal({ first: false, second: true });
    });

    it("keeps the model of the controller after a restart", async () => {
        await using site = new MockSite();
        const { controller, device } = await flagsPair(site);
        await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.close());
        await device.setStateOf(FlagsServer, { flags: 3 });

        const restarted = await site.addNode(undefined, { id: controller.id, index: 1, ...controllerOptions });
        const peer = await subscribedPeer(restarted, "peer1");

        expect(Reflect.get(peer.stateOf("accessControl"), "flags")).deep.equal({ first: true, second: true });
    });

    it("keeps the data versions of cached clusters when the model is unchanged", async () => {
        await using site = new MockSite();
        const { controller } = await flagsPair(site);
        await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.close());

        const restarted = await site.addNode(undefined, {
            id: controller.id,
            index: 1,
            online: false,
            ...controllerOptions,
        });

        const filtered = versionFilteredClusters(restarted);
        expect(filtered.has(AccessControl.id)).true;
        expect(filtered.has(OnOff.id)).true;
    });

    it("reads an unchanged cluster again when the model defines it differently than the cache", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair({
            device: { type: FlagsRoot, accessControl: { flags: 1 } },
        });
        await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.close());

        const restarted = await site.addNode(undefined, {
            id: controller.id,
            index: 1,
            online: false,
            ...controllerOptions,
        });
        const filtered = versionFilteredClusters(restarted);
        expect(filtered.has(AccessControl.id)).false;
        expect(filtered.has(OnOff.id)).true;

        await MockTime.resolve(restarted.start());
        const peer = await subscribedPeer(restarted, "peer1");

        expect(Reflect.get(peer.stateOf("accessControl"), "flags")).deep.equal({ first: true, second: false });
        expect(versionFilteredClusters(restarted).has(AccessControl.id)).true;
    });
});
