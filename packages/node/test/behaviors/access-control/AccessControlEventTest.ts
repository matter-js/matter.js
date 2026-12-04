/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AccessControlServer } from "#behaviors/access-control";
import { ServerNode } from "#node/ServerNode.js";
import { MockSite } from "@matter/node/testing";
import { Write } from "@matter/protocol";
import { EndpointNumber, FabricIndex, NodeId } from "@matter/types";
import { AccessControl } from "@matter/types/clusters/access-control";

type Entry = AccessControl.AccessControlEntry;

const OTHER_FABRIC = FabricIndex(2);

function operateEntry(fabricIndex: FabricIndex, subject: number): Entry {
    return {
        privilege: AccessControl.AccessControlEntryPrivilege.Operate,
        authMode: AccessControl.AccessControlEntryAuthMode.Case,
        subjects: [NodeId(subject)],
        targets: null,
        fabricIndex,
    };
}

describe("AccessControlServer events", () => {
    before(() => {
        MockTime.init();
    });

    it("reports the removed entry of the writing fabric when other fabrics' entries come first", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({ device: { type: ServerNode.RootEndpoint } });
        const peer = controller.peers.get("peer1")!;

        const [admin] = device.stateOf(AccessControlServer).acl;
        const ownFabric = admin.fabricIndex;
        const removed = operateEntry(ownFabric, 0x10);
        await MockTime.resolve(
            device.setStateOf(AccessControlServer, {
                acl: [operateEntry(OTHER_FABRIC, 0x20), operateEntry(OTHER_FABRIC, 0x21), admin, removed],
            }),
        );

        const events = new Array<AccessControl.AccessControlEntryChangedEvent>();
        device.eventsOf(AccessControlServer).accessControlEntryChanged.on(event => {
            events.push(event);
        });

        await MockTime.resolve(
            peer.interaction.write(
                Write(
                    { chunkLists: false },
                    Write.Attribute({
                        endpoint: EndpointNumber(0),
                        cluster: AccessControl,
                        attributes: "acl",
                        value: [admin],
                    }),
                ),
            ),
        );

        const removals = events.filter(({ changeType }) => changeType === AccessControl.ChangeType.Removed);
        expect(removals.map(({ latestValue }) => latestValue)).deep.equals([removed]);
        expect(removals.map(({ fabricIndex }) => fabricIndex)).deep.equals([ownFabric]);
    });
});
