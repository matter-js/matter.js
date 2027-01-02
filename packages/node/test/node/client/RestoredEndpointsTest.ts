/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { OnOffLightDevice } from "#devices/on-off-light";
import { AggregatorEndpoint } from "#endpoints/aggregator";
import type { ClientNode } from "#node/ClientNode.js";
import { ServerNode } from "#node/ServerNode.js";
import { MockSite } from "@matter/node/testing";

const AGGREGATOR = 1;
const LIGHTS = [2, 3, 4];

/**
 * Commission a bridge with {@link LIGHTS} and close the controller.
 */
async function commissionBridge(site: MockSite) {
    const { controller, device } = await site.addCommissionedPair({
        device: {
            type: ServerNode.RootEndpoint,
            device: undefined,
            parts: [
                {
                    id: "aggregator",
                    number: AGGREGATOR,
                    type: AggregatorEndpoint,
                    parts: LIGHTS.map(number => ({ id: `light${number}`, number, type: OnOffLightDevice })),
                },
            ],
        },
    });
    const { id } = controller;
    expect(ownersOf(controller.peers.get("peer1")!)).deep.equals({ 1: 0, 2: 1, 3: 1, 4: 1 });
    await MockTime.resolve(controller.close());

    return { id, device };
}

/**
 * Remove everything stored for an endpoint of the peer, while the stored `PartsList` values still name the endpoint.
 */
function dropStoredEndpoint(site: MockSite, id: string, number: number) {
    const storage = site.storageFor(id);
    const keys = Object.keys(storage).filter(key => key.startsWith(`nodes.peer1.endpoints.${number}.`));
    expect(keys.length).greaterThan(0);
    for (const key of keys) {
        delete storage[key];
    }
}

/**
 * The number of the owner of each endpoint below the root, by endpoint number.
 */
function ownersOf(peer: ClientNode) {
    return Object.fromEntries(
        [...peer.endpoints]
            .filter(endpoint => endpoint.number !== 0)
            .map(endpoint => [endpoint.number, endpoint.owner?.number]),
    );
}

describe("endpoints of a peer restored from storage", () => {
    before(() => {
        MockTime.init();
    });

    it("are present although the stored parts lists name an endpoint without stored data", async () => {
        await using site = new MockSite();
        const { id, device } = await commissionBridge(site);
        await MockTime.resolve(device.close());
        dropStoredEndpoint(site, id, 4);

        const controller = await site.addController({ id });

        expect(ownersOf(controller.peers.get("peer1")!)).deep.equals({ 1: 0, 2: 1, 3: 1 });
    });

    it("include an endpoint without stored data once the peer reports it", async () => {
        await using site = new MockSite();
        const { id } = await commissionBridge(site);
        dropStoredEndpoint(site, id, 4);

        const controller = await site.addController({ id });
        const aggregator = [...controller.peers.get("peer1")!.endpoints].find(({ number }) => number === AGGREGATOR)!;
        const added = Promise.resolve(aggregator.parts.added);
        await MockTime.resolve(controller.start());
        await MockTime.resolve(added);

        expect(ownersOf(controller.peers.get("peer1")!)).deep.equals({ 1: 0, 2: 1, 3: 1, 4: 1 });
    });
});
