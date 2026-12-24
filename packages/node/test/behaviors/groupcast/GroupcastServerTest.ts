/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AccessControlServer } from "#behaviors/access-control";
import { GroupKeyManagementClient, GroupKeyManagementServer } from "#behaviors/group-key-management";
import { GroupcastClient, GroupcastServer } from "#behaviors/groupcast";
import { GroupsClient } from "#behaviors/groups";
import { ServerNode } from "#node/ServerNode.js";
import {
    Bytes,
    deepCopy,
    type Diagnostic,
    Environment,
    ipv6ToBytes,
    LogDestination,
    Logger,
    LogLevel,
    type MockNetwork,
    Network,
    NetworkError,
} from "@matter/general";
import { AccessLevel } from "@matter/model";
import { captureLog, MockExchange, MockServerNode, MockSite } from "@matter/node/testing";
import {
    Fabric,
    FabricManager,
    GroupSession,
    IANA_GROUPCAST_MULTICAST_ADDRESS,
    MessageCodec,
    MessageCounter,
    SessionManager,
    SessionType,
} from "@matter/protocol";
import { EndpointNumber, FabricIndex, GroupId, MATTER_EPOCH_OFFSET_US, NodeId } from "@matter/types";
import { Groupcast } from "@matter/types/clusters/groupcast";
import { recordMembershipChanges } from "./multicast-helpers.js";

/** Root endpoint type with GroupcastServer (Listener+Sender+PerGroup), GKM (GCAST feature) and auxiliary ACLs. */
const GroupcastRootEndpoint = MockServerNode.RootEndpoint.with(
    GroupcastServer.with("Listener", "Sender", "PerGroup"),
    GroupKeyManagementServer,
    AccessControlServer.with("Extension", "Auxiliary"),
);

/** Root endpoint without the Sender feature: a group that loses its last endpoint is removed. */
const ListenerOnlyGroupcastServer = GroupcastServer.with("Listener");
const ListenerOnlyRootEndpoint = MockServerNode.RootEndpoint.with(
    ListenerOnlyGroupcastServer,
    GroupKeyManagementServer,
    AccessControlServer.with("Extension", "Auxiliary"),
);

/** Root endpoint without the PerGroupAddr feature: every group defaults to the shared IanaAddr policy. */
const IanaOnlyRootEndpoint = MockServerNode.RootEndpoint.with(
    GroupcastServer.with("Listener", "Sender"),
    GroupKeyManagementServer,
    AccessControlServer.with("Extension", "Auxiliary"),
);

/** 16-byte test key for creating key sets via JoinGroup/UpdateGroupKey. */
const TEST_KEY = new Uint8Array(16);

async function createGroupcastNode() {
    return MockServerNode.createOnline(GroupcastRootEndpoint, { device: undefined });
}

function fabricExchange(fabricIndex: FabricIndex, accessLevel = AccessLevel.Administer) {
    return new MockExchange({ fabricIndex, nodeId: NodeId(0n) }, { accessLevel });
}

describe("GroupcastServer", () => {
    before(() => {
        MockTime.init();
    });

    describe("joinGroup", () => {
        it("adds a membership entry", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi), command: true }, async agent => {
                await agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                });
            });

            const membership = node.stateOf(GroupcastServer).membership;
            expect(membership).to.have.length(1);
            expect(membership[0].groupId).equal(0x0001);
            expect(membership[0].fabricIndex).equal(fi);
            expect(membership[0].keySetId).equal(1);
            expect(membership[0].mcastAddrPolicy).equal(Groupcast.MulticastAddrPolicy.IanaAddr);

            // FabricGroups updated with group→keySet mapping
            const realFabric = node.env.get(FabricManager).for(fi);
            expect(realFabric.groups.groupKeyIdMap.get(GroupId(0x0001))).equal(1);

            // IANA multicast policy applied
            expect(realFabric.groups.multicastAddressFor(GroupId(0x0001))).equal("ff05::fa");
        });

        it("records groupProperties flags", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0102),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const entry = node.stateOf(GroupcastServer).groupProperties.find(p => p.groupId === 0x0102);
            expect(entry).not.equals(undefined);
            expect(entry!.fabricIndex).equals(fi);
            expect(entry!.mcastAddrPolicy).equals(Groupcast.MulticastAddrPolicy.IanaAddr);
            expect(entry!.hasAuxiliaryAcl).equals(false);
        });

        it("does not overwrite hasAuxiliaryAcl on a plain re-join", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0102),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // Re-join without useAuxiliaryAcl must not reset the flag to its default
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0102),
                    endpoints: [EndpointNumber(2)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const entry = node.stateOf(GroupcastServer).groupProperties.find(p => p.groupId === 0x0102);
            expect(entry!.hasAuxiliaryAcl).equals(true);
        });

        it("rejects groups with invalid IDs (0 and > 0xFFF7)", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            const call = (groupId: number) =>
                Promise.resolve().then(() =>
                    node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(groupId),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 1,
                            key: TEST_KEY,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                );

            await expect(call(0)).rejectedWith("Invalid group ID");
            await expect(call(0xfff8)).rejectedWith("Invalid group ID");
        });

        // KeySetID 0 rejection is enforced by model constraint "min 1" at the interaction layer

        it("rejects groups when KeySetId does not exist", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(0x0001),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 99, // does not exist and no key provided
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                ),
            ).rejectedWith("not found");
        });

        it("requires Admin when key is provided", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange: fabricExchange(fi, AccessLevel.Manage), command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(0x0001),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 1,
                            key: TEST_KEY,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                ),
            ).rejectedWith("Admin privilege");
        });

        it("merges endpoints when group already exists", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(2)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const membership = node.stateOf(GroupcastServer).membership;
            expect(membership).to.have.length(1); // still one entry
            expect([...(membership[0].endpoints ?? [])].sort()).deep.equal([1, 2]);
        });

        it("replaces endpoints when replaceEndpoints=true", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1), EndpointNumber(2)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(3)],
                    keySetId: 1,
                    replaceEndpoints: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const membership = node.stateOf(GroupcastServer).membership;
            expect(membership[0].endpoints).deep.equal([3]);
        });

        it("uses PerGroup multicast policy when specified", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0002),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.PerGroup,
                }),
            );

            const realFabric = node.env.get(FabricManager).for(fi);
            const addr = realFabric.groups.multicastAddressFor(GroupId(0x0002));
            expect(addr).not.equal("ff05::fa");
            expect(addr).to.match(/^ff35:/i);
        });
    });

    describe("leaveGroup", () => {
        it("removes a membership entry and returns removed endpoints", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1), EndpointNumber(2)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const response = await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0001) }),
            );

            expect(response.groupId).equal(0x0001);
            // Response contains the REMOVED endpoints (the ones that were in the group)
            expect([...(response.endpoints ?? [])].sort()).deep.equal([1, 2]);
            expect(node.stateOf(GroupcastServer).membership).to.have.length(0);
        });

        it("applies the endpoints of a wildcard request to every group of the fabric", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const exchange = fabricExchange(fabric.fabricIndex);

            for (const [groupId, key] of [
                [GroupId(0x0001), TEST_KEY],
                [GroupId(0x0002), undefined],
            ] as const) {
                await node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId,
                        endpoints: [EndpointNumber(1), EndpointNumber(2)],
                        keySetId: 1,
                        key,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            }

            const response = await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0), endpoints: [EndpointNumber(1)] }),
            );

            expect(response).deep.equal({ groupId: 0, endpoints: [] });
            expect(
                node.stateOf(GroupcastServer).membership.map(({ groupId, endpoints }) => ({ groupId, endpoints })),
            ).deep.equal([
                { groupId: 0x0001, endpoints: [2] },
                { groupId: 0x0002, endpoints: [2] },
            ]);
        });

        for (const { name, root, groupcast, emptiedGroup } of [
            {
                name: "keeps a group a wildcard request empties as sender-only",
                root: GroupcastRootEndpoint,
                groupcast: GroupcastServer,
                emptiedGroup: [],
            },
            {
                name: "removes a group a wildcard request empties without the Sender feature",
                root: ListenerOnlyRootEndpoint,
                groupcast: ListenerOnlyGroupcastServer,
                emptiedGroup: undefined,
            },
        ]) {
            it(name, async () => {
                await using node = await MockServerNode.createOnline(root, { device: undefined });
                const fabric = await node.addFabric();
                const exchange = fabricExchange(fabric.fabricIndex);

                for (const [groupId, endpoints, key] of [
                    [GroupId(0x0001), [EndpointNumber(1)], TEST_KEY],
                    [GroupId(0x0002), [EndpointNumber(1), EndpointNumber(2)], undefined],
                ] as const) {
                    await node.online({ exchange, command: true }, agent =>
                        agent.get(groupcast).joinGroup({
                            groupId,
                            endpoints: [...endpoints],
                            keySetId: 1,
                            key,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    );
                }

                await node.online({ exchange, command: true }, agent =>
                    agent.get(groupcast).leaveGroup({ groupId: GroupId(0), endpoints: [EndpointNumber(1)] }),
                );
                await MockTime.yield3();

                const membership = node.stateOf(groupcast).membership;
                expect(membership.find(m => m.groupId === 0x0001)?.endpoints).deep.equal(emptiedGroup);
                expect(membership.find(m => m.groupId === 0x0002)?.endpoints).deep.equal([2]);
                expect(
                    node.stateOf(GroupKeyManagementServer).groupKeyMap.some(entry => entry.groupId === 0x0001),
                ).equal(emptiedGroup !== undefined);
            });
        }

        it("removes groupProperties entry", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0102),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0102) }),
            );

            expect(node.stateOf(GroupcastServer).groupProperties.some(p => p.groupId === 0x0102)).equals(false);
        });

        it("leaves all groups of the fabric with the wildcard group id", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);
            const realFabric = node.env.get(FabricManager).for(fi);

            const join = (groupId: number, key?: Uint8Array) =>
                node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(groupId),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        key,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            await join(0x0001, TEST_KEY);
            await join(0x0002);

            const response = await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId.NO_GROUP_ID }),
            );

            expect(response.groupId).equal(GroupId.NO_GROUP_ID);
            expect(node.stateOf(GroupcastServer).membership).to.have.length(0);
            expect(node.stateOf(GroupcastServer).groupProperties).to.have.length(0);
            expect(realFabric.groups.groupKeyIdMap.size).equal(0);
            expect(realFabric.groups.endpoints.size).equal(0);
        });

        it("removes only specified endpoints, keeps others", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1), EndpointNumber(2), EndpointNumber(3)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const response = await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                }),
            );

            expect(response.endpoints).deep.equal([1]);
            const membership = node.stateOf(GroupcastServer).membership;
            expect(membership).to.have.length(1);
            expect([...(membership[0].endpoints ?? [])].sort()).deep.equal([2, 3]);
        });

        it("throws NotFound for an unknown group", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                        agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0099) }),
                    ),
                ),
            ).rejectedWith("not found");
        });
    });

    describe("updateGroupKey", () => {
        it("updates keySetId for an existing group", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).updateGroupKey({
                    groupId: GroupId(0x0001),
                    keySetId: 2,
                    key: TEST_KEY,
                }),
            );

            expect(node.stateOf(GroupcastServer).membership[0].keySetId).equal(2);
        });

        it("throws NotFound for an unknown group", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                        agent.get(GroupcastServer).updateGroupKey({
                            groupId: GroupId(0x0099),
                            keySetId: 1,
                        }),
                    ),
                ),
            ).rejectedWith("not found");
        });
    });

    describe("configureAuxiliaryAcl", () => {
        it("sets hasAuxiliaryAcl on a membership entry", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).configureAuxiliaryAcl({ groupId: GroupId(0x0001), useAuxiliaryAcl: true }),
            );

            const membership = node.stateOf(GroupcastServer).membership;
            expect(membership[0].hasAuxiliaryAcl).true;

            const props = node.stateOf(GroupcastServer).groupProperties.find(p => p.groupId === 0x0001);
            expect(props!.hasAuxiliaryAcl).true;

            const auxiliaryAcl = node.stateOf(AccessControlServer).auxiliaryAcl;
            expect(auxiliaryAcl?.filter(e => e.fabricIndex === fi)).to.have.length(1);
        });

        it("keeps the feature-aware mcastAddrPolicy default on a legacy-only group", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            // Legacy configuration (Groups cluster / direct GKM writes), never joined via Groupcast, so it has no
            // groupProperties entry yet.
            await node.online({ exchange, command: true }, async agent => {
                const gkm = agent.get(GroupKeyManagementServer);
                gkm.state.groupTable = [
                    {
                        groupId: GroupId(0x0400),
                        endpoints: [EndpointNumber(1)],
                        groupName: "Legacy",
                        fabricIndex: fi,
                    },
                ];
            });
            await MockTime.yield3();
            expect(node.stateOf(GroupcastServer).groupProperties.find(p => p.groupId === 0x0400)).equal(undefined);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).configureAuxiliaryAcl({ groupId: GroupId(0x0400), useAuxiliaryAcl: true }),
            );

            // The newly created groupProperties entry must match the PerGroup-capable derive default, not IanaAddr
            const membership = node.stateOf(GroupcastServer).membership.find(m => m.groupId === 0x0400);
            expect(membership?.mcastAddrPolicy).equal(Groupcast.MulticastAddrPolicy.PerGroup);

            const props = node.stateOf(GroupcastServer).groupProperties.find(p => p.groupId === 0x0400);
            expect(props?.mcastAddrPolicy).equal(Groupcast.MulticastAddrPolicy.PerGroup);
        });

        it("rejects the Listener feature when AccessControl lacks the Auxiliary feature", async () => {
            const endpointType = MockServerNode.RootEndpoint.with(
                AccessControlServer.with("Extension"),
                GroupcastServer.with("Listener", "Sender", "PerGroup"),
                GroupKeyManagementServer,
            );
            await expect(MockServerNode.createOnline(endpointType, { device: undefined })).rejectedWith(
                "requires the AccessControl Auxiliary feature",
            );
        });
    });

    describe("GKM mirror", () => {
        it("propagates Membership keySetId mappings to GKM groupKeyMap", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const gkmMap = node.stateOf(GroupKeyManagementServer).groupKeyMap;
            expect(gkmMap.filter(e => e.fabricIndex === fi)).deep.equal([
                { groupId: 0x0001, groupKeySetId: 1, fabricIndex: fi },
            ]);

            // Auto-created key set has EpochStartTime0=1 per core§11.27.7.1.4 (internal times are unix-epoch based)
            const keySet = node
                .stateOf(GroupKeyManagementServer)
                .groupKeySets.find(ks => ks.fabricIndex === fi && ks.groupKeySetId === 1);
            expect(keySet?.epochStartTime0).equal(MATTER_EPOCH_OFFSET_US + BigInt(1));
        });

        it("preserves legacy group configuration not owned by Groupcast", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);
            const realFabric = node.env.get(FabricManager).for(fi);

            // Legacy configuration (Groups cluster / direct GKM writes), never joined via Groupcast
            await node.online({ exchange, command: true }, async agent => {
                const gkm = agent.get(GroupKeyManagementServer);
                gkm.state.groupKeyMap = [{ groupId: GroupId(0x0300), groupKeySetId: 5, fabricIndex: fi }];
                gkm.state.groupTable = [
                    { groupId: GroupId(0x0300), endpoints: [EndpointNumber(1)], groupName: "Legacy", fabricIndex: fi },
                ];
            });
            await MockTime.yield3();

            // A Groupcast join of an unrelated group must not clobber the legacy configuration
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            await MockTime.yield3();

            const gkmState = node.stateOf(GroupKeyManagementServer);
            expect(gkmState.groupKeyMap.find(e => e.groupId === 0x0300)?.groupKeySetId).equal(5);
            expect(gkmState.groupKeyMap.find(e => e.groupId === 0x0001)?.groupKeySetId).equal(1);
            expect(gkmState.groupTable.find(e => e.groupId === 0x0300)?.groupName).equal("Legacy");

            // Joining the legacy group via Groupcast takes ownership but keeps its name
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0300),
                    endpoints: [EndpointNumber(2)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            await MockTime.yield3();
            expect(node.stateOf(GroupKeyManagementServer).groupTable.find(e => e.groupId === 0x0300)?.groupName).equal(
                "Legacy",
            );
            expect(realFabric.groups.endpoints.has(GroupId(0x0300))).equal(true);

            // Replacing every endpoint removes and recreates the entry, which must still keep the name
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0300),
                    endpoints: [EndpointNumber(3)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    replaceEndpoints: true,
                }),
            );
            await MockTime.yield3();
            const replaced = node.stateOf(GroupKeyManagementServer).groupTable.find(e => e.groupId === 0x0300);
            expect(replaced?.endpoints).deep.equal([3]);
            expect(replaced?.groupName).equal("Legacy");
        });

        it("shrinks Membership and auxiliary ACLs when groups are removed via the GKM group table", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            expect(node.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi)).to.have.length(1);

            // Legacy Groups commands operate on the GKM group table; emptying a group's endpoints there fully
            // deletes it from Membership (CHIP kDeleteGroupIfEmpty for the legacy/external path) and drops its
            // auxiliary ACLs. Sender-only survival is reserved for groupcast leaveGroup, not external removal.
            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupKeyManagementServer).state.groupTable = [];
            });
            await MockTime.yield3();
            await MockTime.yield3();

            const remaining = node.stateOf(GroupcastServer).membership.filter(m => m.fabricIndex === fi);
            expect(remaining).to.have.length(0);
            expect(node.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi)).to.have.length(0);
        });

        it("removes auxiliary ACLs of a membership change whose storage commit fails", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            expect(node.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi)).to.have.length(1);

            await expect(
                node.online({ exchange, command: true }, async agent => {
                    agent.context.transaction.addParticipants({
                        toString: () => "failing storage",
                        commit2: () => {
                            throw new Error("Storage write failed");
                        },
                    });
                    await agent.get(GroupcastServer).configureAuxiliaryAcl({
                        groupId: GroupId(0x0001),
                        useAuxiliaryAcl: false,
                    });
                }),
            ).rejected;
            await MockTime.yield3();

            expect(node.stateOf(GroupcastServer).membership[0].hasAuxiliaryAcl).equals(false);
            expect(node.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi)).to.have.length(0);
        });

        it("membership KeySetId follows the GroupKeyMap link", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // Clearing GroupKeyMap severs the link: membership reports the unmapped sentinel
            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupKeyManagementServer).state.groupKeyMap = [];
            });
            await MockTime.yield3();
            expect(node.stateOf(GroupcastServer).membership[0].keySetId).equal(0xffff);

            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupKeyManagementServer).state.groupKeyMap = [
                    { groupId: GroupId(0x0001), groupKeySetId: 1, fabricIndex: fi },
                ];
            });
            await MockTime.yield3();
            expect(node.stateOf(GroupcastServer).membership[0].keySetId).equal(1);
        });

        it("keeps unmapped groups out of the operational group key map", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);
            const realFabric = node.env.get(FabricManager).for(fi);

            const join = (groupId: number, endpoints: number[], key?: Uint8Array) =>
                node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(groupId),
                        endpoints: endpoints.map(ep => EndpointNumber(ep)),
                        keySetId: 1,
                        key,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            await join(0x0001, [1], TEST_KEY);
            await join(0x0002, [1]);

            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupKeyManagementServer).state.groupKeyMap = [
                    { groupId: GroupId(0x0001), groupKeySetId: 1, fabricIndex: fi },
                ];
            });
            await MockTime.yield3();
            expect(node.stateOf(GroupcastServer).membership.find(m => m.groupId === 0x0002)?.keySetId).equal(0xffff);

            // An unrelated membership change re-syncs the fabric: the unmapped group must not reappear in the
            // operational key map pointing at the sentinel
            await join(0x0001, [1, 2]);
            await MockTime.yield3();
            expect(realFabric.groups.groupKeyIdMap.has(GroupId(0x0001))).equal(true);
            expect(realFabric.groups.groupKeyIdMap.has(GroupId(0x0002))).equal(false);

            // The group itself still exists, so it keeps receiving multicast (endpoints drive the membership)
            expect(realFabric.groups.endpoints.has(GroupId(0x0002))).equal(true);
        });

        it("Groupcast per-fabric cap aligns with GKM maxGroupsPerFabric", async () => {
            await using node = await createGroupcastNode();
            const gkmCap = node.stateOf(GroupKeyManagementServer).maxGroupsPerFabric;
            const gcMax = node.stateOf(GroupcastServer).maxMembershipCount;
            // The per-fabric Groupcast quota must equal GKM's per-fabric cap, or a join accepted here is rejected by GKM
            expect(Math.floor(gcMax / 2)).equal(gkmCap);
        });

        it("mirror fills GKM up to maxGroupsPerFabric without tripping the validator", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            const gkmCap = node.stateOf(GroupKeyManagementServer).maxGroupsPerFabric;

            // First join creates the key set; subsequent joins reuse it
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(1),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            for (let i = 2; i <= gkmCap; i++) {
                await node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(i),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            }

            expect(node.stateOf(GroupcastServer).membership.filter(m => m.fabricIndex === fi)).to.have.length(gkmCap);
            expect(node.stateOf(GroupKeyManagementServer).groupKeyMap.filter(e => e.fabricIndex === fi)).to.have.length(
                gkmCap,
            );

            // One more on this fabric trips Groupcast's per-fabric cap
            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange, command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(gkmCap + 1),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 1,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                ),
            ).rejectedWith("Per-fabric membership limit reached");
        });

        it("direct GKM attribute write still enforces maxGroupsPerFabric", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            const gkmCap = node.stateOf(GroupKeyManagementServer).maxGroupsPerFabric;
            const tooMany = Array.from({ length: gkmCap + 1 }, (_, i) => ({
                groupId: GroupId(i + 1),
                groupKeySetId: 1,
                fabricIndex: fi,
            }));

            await expect(
                node.online({ exchange: fabricExchange(fi), command: true }, async agent => {
                    agent.get(GroupKeyManagementServer).state.groupKeyMap = tooMany;
                }),
            ).rejectedWith("Too many groups per fabric");
        });
    });

    describe("endpoint mirror", () => {
        it("propagates Membership endpoints to GKM groupTable and FabricGroups.endpoints", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0103),
                    endpoints: [EndpointNumber(1), EndpointNumber(2)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const groupTable = node.stateOf(GroupKeyManagementServer).groupTable.filter(e => e.fabricIndex === fi);
            expect(groupTable).to.have.length(1);
            expect(groupTable[0].groupId).equal(0x0103);
            expect([...groupTable[0].endpoints].sort()).deep.equal([1, 2]);

            const realFabric = node.env.get(FabricManager).for(fi);
            expect(realFabric.groups.endpoints.get(GroupId(0x0103))).deep.equal([1, 2]);
        });

        it("creates the GKM groupTable entry without a GroupName", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0103),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const entry = node.stateOf(GroupKeyManagementServer).groupTable.find(e => e.groupId === 0x0103);
            expect(entry?.endpoints).deep.equal([1]);
            expect(entry?.groupName).equal(undefined);
        });

        it("removes endpoints from GKM groupTable and FabricGroups when group is left", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0103),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0103) }),
            );

            expect(node.stateOf(GroupKeyManagementServer).groupTable.filter(e => e.fabricIndex === fi)).to.have.length(
                0,
            );
            const realFabric = node.env.get(FabricManager).for(fi);
            expect(realFabric.groups.endpoints.has(GroupId(0x0103))).equal(false);
        });
    });

    describe("legacy removal prune", () => {
        it("legacy RemoveAllGroups fully removes a groupcast listener group", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);
            const realFabric = node.env.get(FabricManager).for(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0103),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            expect(node.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi)).to.have.length(1);

            // Groups.RemoveAllGroups on endpoint 1 removes it from every group via gkm.removeEndpoint.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupKeyManagementServer).removeEndpoint(realFabric, EndpointNumber(1)),
            );
            await MockTime.yield3();
            await MockTime.yield3();
            await MockTime.yield3();

            const gc = node.stateOf(GroupcastServer);
            expect(gc.membership.some(m => m.groupId === 0x0103)).equals(false);
            expect(gc.groupProperties.some(p => p.groupId === 0x0103)).equals(false);
            expect(
                node.stateOf(AccessControlServer).auxiliaryAcl?.some(e => e.subjects?.includes(NodeId(BigInt(0x0103)))),
            ).equals(false);
        });

        it("LeaveGroup of all endpoints keeps a group created through the Groups cluster as sender-only", async () => {
            const GroupcastRoot = ServerNode.RootEndpoint.with(
                GroupcastServer.with("Listener", "Sender", "PerGroup"),
                GroupKeyManagementServer,
                AccessControlServer.with("Extension", "Auxiliary"),
            );
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({ device: { type: GroupcastRoot } });
            const peer = controller.peers.get("peer1")!;
            const [fabric] = [...device.env.get(FabricManager)];
            const groupId = GroupId(0x0105);

            await MockTime.resolve(
                peer.commandsOf(GroupKeyManagementClient).keySetWrite({
                    groupKeySet: {
                        groupKeySetId: 1,
                        groupKeySecurityPolicy: 0,
                        epochKey0: TEST_KEY,
                        epochStartTime0: 18446744073709551612n,
                        epochKey1: null,
                        epochStartTime1: null,
                        epochKey2: null,
                        epochStartTime2: null,
                    },
                }),
            );
            await MockTime.resolve(
                peer.setStateOf(GroupKeyManagementClient, {
                    groupKeyMap: [{ groupId, groupKeySetId: 1, fabricIndex: fabric.fabricIndex }],
                }),
            );
            await MockTime.resolve(peer.endpoints.for(1).commandsOf(GroupsClient).addGroup({ groupId, groupName: "" }));
            expect(device.stateOf(GroupcastServer).groupProperties.some(p => p.groupId === groupId)).equals(false);

            const response = await MockTime.resolve(
                peer.commandsOf(GroupcastClient).leaveGroup({ groupId, endpoints: [EndpointNumber(1)] }),
            );

            expect(response.endpoints).deep.equal([EndpointNumber(1)]);
            // The groupTable$Changed prune runs offline after the command; the group must survive it
            await MockTime.advance(1000);
            const member = device.stateOf(GroupcastServer).membership.find(m => m.groupId === groupId);
            expect(member?.endpoints).deep.equal([]);
        });

        it("legacy RemoveAllGroups does not touch a sender-only group", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);
            const realFabric = node.env.get(FabricManager).for(fi);

            // Sender-only join: empty endpoints (allowed with the Sender feature); never enters the GKM group table
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0104),
                    endpoints: [],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0103),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupKeyManagementServer).removeEndpoint(realFabric, EndpointNumber(1)),
            );
            await MockTime.yield3();

            const gc = node.stateOf(GroupcastServer);
            expect(gc.membership.some(m => m.groupId === 0x0104)).equals(true);
            expect(gc.membership.some(m => m.groupId === 0x0103)).equals(false);
        });

        it("leaveGroup keeps a Sender-feature group as sender-only after emptying its endpoints", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0106),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // Explicit leave of the only endpoint: with the Sender feature the entry is meant to survive sender-only.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0106), endpoints: [EndpointNumber(1)] }),
            );
            await MockTime.yield3();

            const gc = node.stateOf(GroupcastServer);
            expect(gc.membership.some(m => m.groupId === 0x0106)).equals(true);
        });

        it("a no-op leaveGroup on an already sender-only group does not leak a stale retained mark", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            // A genuine sender-only group
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0107),
                    endpoints: [],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // No-op removal: the group already has no endpoints, so this must not plant a retained-sender-only
            // mark (the group table never changes and the offline prune never runs to consume it).
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0107), endpoints: [EndpointNumber(9)] }),
            );

            // Turn it into a real listener.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0107),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // External/legacy removal (direct GKM group table write) must fully delete the group. A leaked mark
            // from the earlier no-op would be wrongly consumed here and keep it alive as a phantom.
            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupKeyManagementServer).state.groupTable = [];
            });
            await MockTime.yield3();

            const gc = node.stateOf(GroupcastServer);
            expect(gc.membership.some(m => m.groupId === 0x0107 && m.fabricIndex === fi)).equals(false);
            expect(gc.groupProperties.some(p => p.groupId === 0x0107 && p.fabricIndex === fi)).equals(false);
        });

        it("removes groupProperties when the owning fabric departs", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0105),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            expect(node.stateOf(GroupcastServer).groupProperties.some(p => p.fabricIndex === fi)).equals(true);

            await fabric.delete();
            await MockTime.yield3();

            expect(node.stateOf(GroupcastServer).groupProperties.some(p => p.fabricIndex === fi)).equals(false);
        });

        it("removes a fabric with joined groups without a transaction conflict", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            // A surviving second fabric keeps the fabric-scoped data sanitizer active: removing the last fabric skips
            // the purge entirely, so the conflicting groupTable+groupKeyMap cascade only fires with a survivor present.
            await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            // A listener group populates both GKM groupTable (endpoints) and groupKeyMap (keySetId), so removing the
            // fabric clears both in one cascade and fans out to every membership-derivation trigger at once.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0108),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            expect(node.stateOf(GroupcastServer).membership.some(m => m.fabricIndex === fi)).equals(true);

            // Reactor errors are only logged (never thrown to the caller), so capture them to make the conflict fail.
            const conflicts = new Array<string>();
            Logger.destinations.capture = LogDestination({
                add(message: Diagnostic.Message) {
                    if (message.level >= LogLevel.ERROR) {
                        const text = String(message.values.join(" "));
                        if (text.includes("synchronously") || text.includes("SynchronousTransactionConflict")) {
                            conflicts.push(text);
                        }
                    }
                },
            });

            try {
                await fabric.delete();
                await MockTime.yield3();
            } finally {
                delete Logger.destinations.capture;
            }

            expect(conflicts, `unexpected transaction conflict: ${conflicts[0]}`).to.have.length(0);
            expect(node.stateOf(GroupcastServer).membership.some(m => m.fabricIndex === fi)).equals(false);
            expect(node.stateOf(GroupcastServer).groupProperties.some(p => p.fabricIndex === fi)).equals(false);
        });
    });

    describe("per-fabric quota", () => {
        it("rejects exceeding quota when another fabric is below quota", async () => {
            await using node = await createGroupcastNode();
            const f1 = await node.addFabric();
            // Add a second fabric so the spillover rule has another commissioned fabric to consider.
            await node.addFabric();

            const fi1 = f1.fabricIndex;
            const exchange = fabricExchange(fi1);
            const quota = Math.floor(node.stateOf(GroupcastServer).maxMembershipCount / 2);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(1),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            for (let i = 2; i <= quota; i++) {
                await node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(i),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            }

            // F1 at quota, F2 at 0 → F1 cannot exceed (F2 might still claim its quota).
            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange, command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(quota + 1),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 1,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                ),
            ).rejectedWith("Per-fabric membership limit reached");
        });

        it("rejects a join beyond the total membership limit", async () => {
            await using node = await createGroupcastNode();
            const fabrics = [await node.addFabric(), await node.addFabric(), await node.addFabric()];
            const quota = Math.floor(node.stateOf(GroupcastServer).maxMembershipCount / 2);

            const join = (fabricIndex: FabricIndex, groupId: number, first: boolean) =>
                node.online({ exchange: fabricExchange(fabricIndex), command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(groupId),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        key: first ? TEST_KEY : undefined,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );

            for (const fabric of fabrics.slice(0, 2)) {
                for (let i = 1; i <= quota; i++) {
                    await join(fabric.fabricIndex, i, i === 1);
                }
            }

            await expect(Promise.resolve().then(() => join(fabrics[2].fabricIndex, 1, true))).rejectedWith(
                "Total membership limit reached",
            );
        });

        it("installs no key when the membership limit rejects the join", async () => {
            await using node = await createGroupcastNode();
            const f1 = await node.addFabric();
            await node.addFabric();

            const fi1 = f1.fabricIndex;
            const exchange = fabricExchange(fi1);
            const quota = Math.floor(node.stateOf(GroupcastServer).maxMembershipCount / 2);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(1),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            for (let i = 2; i <= quota; i++) {
                await node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(i),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            }

            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange, command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(quota + 1),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 7,
                            key: TEST_KEY,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                ),
            ).rejectedWith("Per-fabric membership limit reached");

            expect(
                node
                    .stateOf(GroupKeyManagementServer)
                    .groupKeySets.some(({ fabricIndex, groupKeySetId }) => fabricIndex === fi1 && groupKeySetId === 7),
            ).equal(false);
            expect(node.env.get(FabricManager).for(fi1).groups.keySets.forId(7)).undefined;
        });

        it("two fabrics each fill to quota using full M_max (even alignment, no spillover)", async () => {
            await using node = await createGroupcastNode();
            const f1 = await node.addFabric();
            const f2 = await node.addFabric();
            const ex1 = fabricExchange(f1.fabricIndex);
            const ex2 = fabricExchange(f2.fabricIndex);
            const max = node.stateOf(GroupcastServer).maxMembershipCount;
            const quota = Math.floor(max / 2);
            // Even alignment (M_max = 2*quota) avoids spillover semantics entirely.
            expect(2 * quota).equal(max);

            const fillFabric = async (exchange: ReturnType<typeof fabricExchange>, startId: number, count: number) => {
                for (let i = 0; i < count; i++) {
                    await node.online({ exchange, command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(startId + i),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 1,
                            ...(i === 0 ? { key: TEST_KEY } : {}),
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    );
                }
            };

            await fillFabric(ex1, 1, quota);
            await fillFabric(ex2, quota + 1, quota);

            expect(node.stateOf(GroupcastServer).membership).to.have.length(max);

            // F1 already at quota → next on F1 trips per-fabric cap (without consulting other fabrics).
            await expect(
                Promise.resolve().then(() =>
                    node.online({ exchange: ex1, command: true }, agent =>
                        agent.get(GroupcastServer).joinGroup({
                            groupId: GroupId(2 * quota + 1),
                            endpoints: [EndpointNumber(1)],
                            keySetId: 1,
                            mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        }),
                    ),
                ),
            ).rejectedWith("Per-fabric membership limit reached");
        });
    });

    describe("multicast policy ordering", () => {
        it("sets policy before groupKeyIdMap.added fires (listeners see correct address immediately)", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const realFabric = node.env.get(FabricManager).for(fi);

            let observedAddress: string | undefined;
            realFabric.groups.groupKeyIdMap.added.on(groupId => {
                observedAddress = realFabric.groups.multicastAddressFor(groupId);
            });

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            expect(observedAddress).equal(IANA_GROUPCAST_MULTICAST_ADDRESS);
        });

        it("keeps multicast policy and membership when a fabric is replaced", async () => {
            await using node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, { device: undefined });
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const fabrics = node.env.get(FabricManager);

            await node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            await MockTime.yield3();
            const { network, changes } = recordMembershipChanges(node);
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);

            const replacement = new Fabric(fabrics.crypto, fabrics.for(fi).config);
            await fabrics.replaceFabric(replacement);

            expect(replacement.groups.multicastAddressFor(GroupId(0x0001))).equal(IANA_GROUPCAST_MULTICAST_ADDRESS);
            expect(replacement.groups.currentKeyForGroup(GroupId(0x0001)).keySetId).equal(1);
            for (let i = 0; i < 20; i++) {
                await MockTime.yield3();
            }
            expect(changes).deep.equals([]);
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);
        });
    });

    describe("order-independent multicast rebind", () => {
        it("rebinds a listener group's actual multicast membership to the applied policy after a full reload", async () => {
            const environment = new Environment("test");
            const node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, {
                id: "groupcast-i1-reload",
                device: undefined,
                environment,
            });
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            const realFabric = node.env.get(FabricManager).for(fi);
            // The address this group resolves to before any policy is applied (Groups.ts's per-group default),
            // captured before joinGroup so reading it has no side effect on the (not yet existing) membership.
            const defaultAddress = realFabric.groups.multicastAddressFor(GroupId(0x0001));
            expect(defaultAddress).not.equal(IANA_GROUPCAST_MULTICAST_ADDRESS);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const network = node.env.get(Network) as MockNetwork;
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);
            expect(network.isMemberOf(defaultAddress)).equal(false);

            await node.close();

            const reloaded = await MockServerNode.createOnline(IanaOnlyRootEndpoint, {
                id: "groupcast-i1-reload",
                device: undefined,
                environment,
            });

            const reloadedNetwork = reloaded.env.get(Network) as MockNetwork;
            expect(reloadedNetwork.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);
            expect(reloadedNetwork.isMemberOf(defaultAddress)).equal(false);

            await reloaded.close();
        });
    });

    describe("shutdown cleanup", () => {
        it("drops joined multicast memberships on shutdown so the socket can close", async () => {
            const environment = new Environment("test");
            const node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, {
                id: "groupcast-shutdown-drop",
                device: undefined,
                environment,
            });
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;

            await node.online({ exchange: fabricExchange(fi, AccessLevel.Administer), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const network = node.env.get(Network) as MockNetwork;
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);

            // A Node dgram socket left with active multicast memberships can hang on close(); shutdown must drop them.
            await node.close();
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(false);
        });
    });

    describe("multicast membership across fabrics", () => {
        it("keeps a shared IANA address joined while another fabric still uses it", async () => {
            const environment = new Environment("test");
            await using node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, {
                id: "groupcast-cross-fabric-iana",
                device: undefined,
                environment,
            });
            const network = node.env.get(Network) as MockNetwork;

            const join = async (fabricIndex: FabricIndex) =>
                node.online({ exchange: fabricExchange(fabricIndex, AccessLevel.Administer), command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(0x0001),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        key: TEST_KEY,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );

            const fabric1 = await node.addFabric();
            const fabric2 = await node.addFabric();
            await join(fabric1.fabricIndex);
            await join(fabric2.fabricIndex);
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);

            await node.online(
                { exchange: fabricExchange(fabric2.fabricIndex, AccessLevel.Administer), command: true },
                agent => agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0001) }),
            );
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);

            await node.online(
                { exchange: fabricExchange(fabric1.fabricIndex, AccessLevel.Administer), command: true },
                agent => agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0001) }),
            );
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(false);
        });
    });

    describe("MaxMcastAddrCount", () => {
        async function nodeWithAddrLimit() {
            const node = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                device: undefined,
                groupcast: { maxMcastAddrCount: 4 },
            });
            const fabric = await node.addFabric();
            const join = (groupId: number, mcastAddrPolicy: Groupcast.MulticastAddrPolicy) =>
                node.online({ exchange: fabricExchange(fabric.fabricIndex), command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(groupId),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        key: groupId === 1 ? TEST_KEY : undefined,
                        mcastAddrPolicy,
                    }),
                );
            // Three per-group addresses plus the shared IANA address: at the limit
            for (const groupId of [1, 2, 3]) {
                await join(groupId, Groupcast.MulticastAddrPolicy.PerGroup);
            }
            await join(4, Groupcast.MulticastAddrPolicy.IanaAddr);
            await join(5, Groupcast.MulticastAddrPolicy.IanaAddr);
            expect(node.stateOf(GroupcastServer).usedMcastAddrCount).equal(4);
            return { node, join };
        }

        it("rejects a new per-group address beyond the limit and accepts another IANA group", async () => {
            const { node, join } = await nodeWithAddrLimit();
            await using _node = node;

            await expect(Promise.resolve().then(() => join(6, Groupcast.MulticastAddrPolicy.PerGroup))).rejectedWith(
                "MaxMcastAddrCount limit reached",
            );
            await join(6, Groupcast.MulticastAddrPolicy.IanaAddr);
            expect(node.stateOf(GroupcastServer).usedMcastAddrCount).equal(4);
        });

        it("rejects switching an existing group to a per-group address beyond the limit", async () => {
            const { node, join } = await nodeWithAddrLimit();
            await using _node = node;

            await expect(Promise.resolve().then(() => join(5, Groupcast.MulticastAddrPolicy.PerGroup))).rejectedWith(
                "MaxMcastAddrCount limit reached",
            );
            expect(node.stateOf(GroupcastServer).usedMcastAddrCount).equal(4);
        });
    });

    describe("multicast join failures", () => {
        it("retries a failed multicast join without another group change", async () => {
            await using node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, { device: undefined });
            const network = node.env.get(Network) as MockNetwork;
            const addMembership = network.addMembership.bind(network);
            let failing = true;
            network.addMembership = (...ips: string[]) => {
                if (failing) {
                    throw new NetworkError("Simulated multicast join failure");
                }
                addMembership(...ips);
            };

            const fabric = await node.addFabric();
            await node.online(
                { exchange: fabricExchange(fabric.fabricIndex, AccessLevel.Administer), command: true },
                agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(0x0001),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        key: TEST_KEY,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
            );
            await MockTime.yield3();
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(false);

            failing = false;
            await MockTime.advance(30_000);
            await MockTime.yield3();
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);
        });

        /** A node whose multicast joins fail while `failing.value` is true, and a counter of the info lines. */
        async function nodeWithFailingJoins() {
            const node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, { device: undefined });
            const { network } = recordMembershipChanges(node);
            const addMembership = network.addMembership.bind(network);
            const failing = { value: true };
            network.addMembership = (...ips: string[]) => {
                if (failing.value) {
                    throw new NetworkError("Simulated multicast join failure");
                }
                addMembership(...ips);
            };
            const log = captureLog(LogLevel.INFO);
            const joinFailures = () => log.messages.filter(message => message.includes("Failed to join")).length;
            const fabric = await node.addFabric();
            const exchange = fabricExchange(fabric.fabricIndex, AccessLevel.Administer);
            const join = (key?: Uint8Array) =>
                node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId: GroupId(0x0001),
                        endpoints: [EndpointNumber(1)],
                        keySetId: 1,
                        key,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                );
            const leave = () =>
                node.online({ exchange, command: true }, agent =>
                    agent.get(GroupcastServer).leaveGroup({ groupId: GroupId(0x0001) }),
                );
            const retry = async () => {
                await MockTime.advance(30_000);
                await MockTime.yield3();
            };
            return {
                network,
                failing,
                joinFailures,
                join,
                leave,
                retry,
                async [Symbol.asyncDispose]() {
                    log[Symbol.dispose]();
                    await node.close();
                },
            };
        }

        it("logs a failing multicast join at info once per failure streak", async () => {
            await using setup = await nodeWithFailingJoins();
            const { network, failing, joinFailures, join, leave, retry } = setup;

            await join(TEST_KEY);
            await MockTime.yield3();
            await retry();
            await retry();
            expect(joinFailures()).equal(1);

            failing.value = false;
            await retry();
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);

            await leave();
            await MockTime.yield3();
            failing.value = true;
            await join();
            await MockTime.yield3();
            await retry();
            expect(joinFailures()).equal(2);
        });

        it("starts a new failure streak for an address that was not wanted in between", async () => {
            await using setup = await nodeWithFailingJoins();
            const { joinFailures, join, leave } = setup;

            await join(TEST_KEY);
            await MockTime.yield3();
            expect(joinFailures()).equal(1);

            await leave();
            await MockTime.yield3();
            await join();
            await MockTime.yield3();
            expect(joinFailures()).equal(2);
        });
    });

    describe("groupcastTesting duration", () => {
        it("ends testing after 60 seconds when the request omits the duration", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();

            await node.online({ exchange: fabricExchange(fabric.fabricIndex), command: true }, agent =>
                agent.get(GroupcastServer).groupcastTesting({
                    testOperation: Groupcast.GroupcastTesting.EnableListenerTesting,
                }),
            );
            expect(node.stateOf(GroupcastServer).fabricUnderTest).equal(fabric.fabricIndex);

            await MockTime.advance(59_000);
            expect(node.stateOf(GroupcastServer).fabricUnderTest).equal(fabric.fabricIndex);

            await MockTime.advance(1_000);
            expect(node.stateOf(GroupcastServer).fabricUnderTest).equal(FabricIndex.NO_FABRIC);
        });

        it("ends testing after the duration of the latest request once disabled and enabled again", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const testing = (testOperation: Groupcast.GroupcastTesting, durationSeconds?: number) =>
                node.online({ exchange: fabricExchange(fabric.fabricIndex), command: true }, agent =>
                    agent.get(GroupcastServer).groupcastTesting({ testOperation, durationSeconds }),
                );

            await testing(Groupcast.GroupcastTesting.EnableListenerTesting, 10);
            await MockTime.advance(5_000);
            await testing(Groupcast.GroupcastTesting.DisableTesting);
            await testing(Groupcast.GroupcastTesting.EnableListenerTesting, 100);

            await MockTime.advance(10_000);
            expect(node.stateOf(GroupcastServer).fabricUnderTest).equal(fabric.fabricIndex);

            await MockTime.advance(90_000);
            expect(node.stateOf(GroupcastServer).fabricUnderTest).equal(FabricIndex.NO_FABRIC);
        });
    });

    describe("groupcastTesting events", () => {
        it("derives multicast destination and source addresses for testing events", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).groupcastTesting({
                    testOperation: Groupcast.GroupcastTesting.EnableListenerTesting,
                    durationSeconds: 60,
                }),
            );

            const events = new Array<Groupcast.GroupcastTestingEvent>();
            node.eventsOf(GroupcastServer).groupcastTesting?.on(payload => {
                events.push(payload);
            });

            const sessions = node.env.get(SessionManager);
            const fabricObj = node.env.get(FabricManager).for(fi);

            // Authenticated success: destination derived from the group's multicast policy
            sessions.emitGroupMessage({
                kind: "authenticated",
                result: Groupcast.GroupcastTestResult.Success,
                fabric: fabricObj,
                groupId: GroupId(0x0001),
                sourceIp: "fd00::1",
                endpointId: EndpointNumber(1),
                accessAllowed: true,
            });

            // Unauthenticated decode failure: destination derived from the header group id, no GroupID reported
            sessions.onGroupMessage.emit({
                kind: "unauthenticated",
                candidateFabrics: new Set(),
                group: { groupId: GroupId(0x0001) },
                sourceIp: "fe80::1%en0",
            });

            // Fully unknown key with a privacy-obfuscated header: no group id at all, IANA is the only
            // plausible arrival address
            sessions.onGroupMessage.emit({ kind: "unauthenticated", candidateFabrics: new Set(), sourceIp: "fd00::2" });

            await MockTime.yield3();

            expect(events).length(3);
            expect(events[2].groupcastTestResult).equal(Groupcast.GroupcastTestResult.NoAvailableKey);
            expect(events[2].groupId).equal(undefined);
            expect(events[2].destinationIpAddress).deep.equal(ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS));
            expect(events[0].groupcastTestResult).equal(Groupcast.GroupcastTestResult.Success);
            expect(events[0].groupId).equal(0x0001);
            expect(events[0].accessAllowed).true;
            expect(events[0].sourceIpAddress).deep.equal(ipv6ToBytes("fd00::1"));
            expect(events[0].destinationIpAddress).deep.equal(ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS));
            expect(events[1].groupcastTestResult).equal(Groupcast.GroupcastTestResult.NoAvailableKey);
            expect(events[1].groupId).equal(undefined);
            expect(events[1].sourceIpAddress).deep.equal(ipv6ToBytes("fe80::1"));
            expect(events[1].destinationIpAddress).deep.equal(ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS));
        });

        /** A node with two fabrics, testing enabled for the first, and the testing events it emits. */
        async function twoFabricTestingNode() {
            const node = await createGroupcastNode();
            const fabric1 = await node.addFabric();
            const fabric2 = await node.addFabric();

            await node.online({ exchange: fabricExchange(fabric1.fabricIndex), command: true }, agent =>
                agent.get(GroupcastServer).groupcastTesting({
                    testOperation: Groupcast.GroupcastTesting.EnableListenerTesting,
                    durationSeconds: 60,
                }),
            );

            const events = new Array<Groupcast.GroupcastTestingEvent>();
            node.eventsOf(GroupcastServer).groupcastTesting?.on(payload => {
                events.push(payload);
            });

            return {
                node,
                fabric1,
                fabric2,
                events,
                sessions: node.env.get(SessionManager),
                [Symbol.asyncDispose]: () => node.close(),
            };
        }

        async function joinGroup(
            node: Awaited<ReturnType<typeof createGroupcastNode>>,
            fabricIndex: FabricIndex,
            groupId: GroupId,
            mcastAddrPolicy: Groupcast.MulticastAddrPolicy,
        ) {
            await node.online({ exchange: fabricExchange(fabricIndex), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId,
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy,
                }),
            );
        }

        it("drops authenticated messages of another fabric", async () => {
            await using testing = await twoFabricTestingNode();
            const { node, fabric1, fabric2, events, sessions } = testing;
            const fabrics = node.env.get(FabricManager);
            for (const fabric of [fabric2, fabric1]) {
                for (const result of [
                    Groupcast.GroupcastTestResult.Success,
                    Groupcast.GroupcastTestResult.MessageReplay,
                ]) {
                    sessions.emitGroupMessage({
                        kind: "authenticated",
                        result,
                        fabric: fabrics.for(fabric.fabricIndex),
                        groupId: GroupId(0x0001),
                        sourceIp: "fd00::1",
                    });
                }
            }
            await MockTime.yield3();

            expect(
                events.map(({ fabricIndex, groupcastTestResult }) => ({ fabricIndex, groupcastTestResult })),
            ).deep.equal([
                { fabricIndex: fabric1.fabricIndex, groupcastTestResult: Groupcast.GroupcastTestResult.Success },
                { fabricIndex: fabric1.fabricIndex, groupcastTestResult: Groupcast.GroupcastTestResult.MessageReplay },
            ]);
        });

        it("reports a message without candidate key on the fabric under test although another fabric's key named the group", async () => {
            await using testing = await twoFabricTestingNode();
            const { fabric1, fabric2, events, sessions } = testing;

            sessions.onGroupMessage.emit({
                kind: "unauthenticated",
                candidateFabrics: new Set(),
                group: { groupId: GroupId(0x0001), fabricIndex: fabric2.fabricIndex },
                sourceIp: "fd00::1",
            });
            await MockTime.yield3();

            expect(events).length(1);
            expect(events[0].fabricIndex).equal(fabric1.fabricIndex);
            expect(events[0].groupcastTestResult).equal(Groupcast.GroupcastTestResult.NoAvailableKey);
            expect(events[0].groupId).equal(undefined);
            // Group 1 is not joined, so the datagram can only have arrived via the shared IANA address
            expect(events[0].destinationIpAddress).deep.equal(ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS));
        });

        it("reports failed authentication only to a fabric whose key was a candidate", async () => {
            await using testing = await twoFabricTestingNode();
            const { fabric1, fabric2, events, sessions } = testing;
            for (const candidates of [[fabric2], [fabric2, fabric1]]) {
                sessions.onGroupMessage.emit({
                    kind: "unauthenticated",
                    candidateFabrics: new Set(candidates.map(({ fabricIndex }) => fabricIndex)),
                    group: { groupId: GroupId(0x0001) },
                    sourceIp: "fd00::1",
                });
            }
            await MockTime.yield3();

            expect(
                events.map(({ groupcastTestResult, fabricIndex, groupId }) => ({
                    groupcastTestResult,
                    fabricIndex,
                    groupId,
                })),
            ).deep.equal([
                {
                    groupcastTestResult: Groupcast.GroupcastTestResult.NoAvailableKey,
                    fabricIndex: fabric1.fabricIndex,
                    groupId: undefined,
                },
                {
                    groupcastTestResult: Groupcast.GroupcastTestResult.FailedAuth,
                    fabricIndex: fabric1.fabricIndex,
                    groupId: undefined,
                },
            ]);
        });

        it("does not use the fabric under test's address for a group id that another fabric owns", async () => {
            await using testing = await twoFabricTestingNode();
            const { node, fabric1, fabric2, events, sessions } = testing;
            const group = GroupId(0x0001);
            await joinGroup(node, fabric1.fabricIndex, group, Groupcast.MulticastAddrPolicy.PerGroup);

            sessions.onGroupMessage.emit({
                kind: "unauthenticated",
                candidateFabrics: new Set([fabric1.fabricIndex]),
                group: { groupId: group, fabricIndex: fabric2.fabricIndex },
                sourceIp: "fd00::1",
            });
            await MockTime.yield3();

            // Fabric 2 has not joined the group, so the datagram can only have arrived via the shared IANA address
            expect(events.map(({ destinationIpAddress }) => destinationIpAddress)).deep.equal([
                ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS),
            ]);
        });

        it("derives the arrival address from the fabric that owns the group id", async () => {
            await using testing = await twoFabricTestingNode();
            const { node, fabric1, fabric2, events, sessions } = testing;
            const group = GroupId(0x0001);
            await joinGroup(node, fabric1.fabricIndex, group, Groupcast.MulticastAddrPolicy.IanaAddr);
            await joinGroup(node, fabric2.fabricIndex, group, Groupcast.MulticastAddrPolicy.PerGroup);

            sessions.onGroupMessage.emit({
                kind: "unauthenticated",
                candidateFabrics: new Set([fabric1.fabricIndex]),
                group: { groupId: group, fabricIndex: fabric2.fabricIndex },
                sourceIp: "fd00::1",
            });
            await MockTime.yield3();

            const fabric2Address = node.env
                .get(FabricManager)
                .for(fabric2.fabricIndex)
                .groups.multicastAddressFor(group);
            expect(fabric2Address).not.equal(IANA_GROUPCAST_MULTICAST_ADDRESS);
            expect(events.map(({ destinationIpAddress }) => destinationIpAddress)).deep.equal([
                ipv6ToBytes(fabric2Address),
            ]);
        });

        it("uses the shared IANA address when the fabric that owns the group id no longer exists", async () => {
            await using testing = await twoFabricTestingNode();
            const { node, fabric1, fabric2, events, sessions } = testing;
            await node.env.get(FabricManager).for(fabric2.fabricIndex).delete();

            sessions.onGroupMessage.emit({
                kind: "unauthenticated",
                candidateFabrics: new Set([fabric1.fabricIndex]),
                group: { groupId: GroupId(0x0001), fabricIndex: fabric2.fabricIndex },
                sourceIp: "fd00::1",
            });
            await MockTime.yield3();

            expect(events.map(({ destinationIpAddress }) => destinationIpAddress)).deep.equal([
                ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS),
            ]);
        });

        it("reports a received datagram that a key of another group authenticated as failed authentication", async () => {
            await using testing = await twoFabricTestingNode();
            const { node, fabric1, events, sessions } = testing;
            const fabric = node.env.get(FabricManager).for(fabric1.fabricIndex);
            await joinGroup(node, fabric1.fabricIndex, GroupId(0x0001), Groupcast.MulticastAddrPolicy.PerGroup);
            await node.online({ exchange: fabricExchange(fabric1.fabricIndex), command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0002),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 2,
                    key: Bytes.fromHex("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff"),
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.PerGroup,
                }),
            );

            // Key set 2 is mapped to group 2 only, so it does not authenticate a message for group 1
            const current = fabric.groups.keySets.currentKeyForId(2);
            const sender = new GroupSession({
                id: current.sessionId!,
                fabric,
                keySetId: 2,
                operationalGroupKey: current.key,
                operationalPrivacyKey: current.privacyKey,
                peerNodeId: NodeId.fromGroupId(GroupId(0x0001)),
                multicastAddress: fabric.groups.multicastAddressFor(GroupId(0x0001)),
                messageCounter: new MessageCounter(fabric.crypto),
            });
            const wire = MessageCodec.encodePacket(
                sender.encode({
                    packetHeader: {
                        sessionId: current.sessionId!,
                        sessionType: SessionType.Group,
                        messageId: 0x1000,
                        destGroupId: 0x0001,
                        sourceNodeId: NodeId(0x1234),
                        hasPrivacyEnhancements: true,
                        isControlMessage: false,
                        hasMessageExtensions: false,
                    },
                    payloadHeader: {
                        isInitiatorMessage: true,
                        requiresAck: false,
                        messageType: 0x08,
                        exchangeId: 0x1234,
                        protocolId: 0x0001,
                        ackedMessageId: undefined,
                        hasSecuredExtension: false,
                    },
                    payload: Bytes.empty,
                }),
            );
            const packet = MessageCodec.decodePacket(wire);
            const aad = Bytes.of(wire).slice(0, wire.byteLength - packet.applicationPayload.byteLength);

            expect(sessions.groupSessionFromPacket(packet, aad, "fd00::1")).equal(undefined);
            await MockTime.yield3();

            expect(
                events.map(({ groupcastTestResult, groupId, fabricIndex, destinationIpAddress }) => ({
                    groupcastTestResult,
                    groupId,
                    fabricIndex,
                    destinationIpAddress,
                })),
            ).deep.equal([
                {
                    groupcastTestResult: Groupcast.GroupcastTestResult.FailedAuth,
                    groupId: undefined,
                    fabricIndex: fabric1.fabricIndex,
                    destinationIpAddress: ipv6ToBytes(fabric.groups.multicastAddressFor(GroupId(0x0001))),
                },
            ]);
        });

        // Characterization: a plain header names no fabric, so the address keeps using the fabric under test
        it("derives the arrival address of an unauthenticated plain header group id from the fabric under test", async () => {
            await using testing = await twoFabricTestingNode();
            const { node, fabric1, events, sessions } = testing;
            const group = GroupId(0x0001);
            await joinGroup(node, fabric1.fabricIndex, group, Groupcast.MulticastAddrPolicy.PerGroup);

            sessions.onGroupMessage.emit({
                kind: "unauthenticated",
                candidateFabrics: new Set(),
                group: { groupId: group },
                sourceIp: "fd00::1",
            });
            await MockTime.yield3();

            expect(events.map(({ destinationIpAddress }) => destinationIpAddress)).deep.equal([
                ipv6ToBytes(node.env.get(FabricManager).for(fabric1.fabricIndex).groups.multicastAddressFor(group)),
            ]);
        });

        it("derives the destination from each group's policy when groups share a key set", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const exchange = fabricExchange(fabric.fabricIndex);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0002),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.PerGroup,
                }),
            );
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).groupcastTesting({
                    testOperation: Groupcast.GroupcastTesting.EnableListenerTesting,
                    durationSeconds: 60,
                }),
            );

            const events = new Array<Groupcast.GroupcastTestingEvent>();
            node.eventsOf(GroupcastServer).groupcastTesting?.on(payload => {
                events.push(payload);
            });

            const sessions = node.env.get(SessionManager);
            const fabricObj = node.env.get(FabricManager).for(fabric.fabricIndex);
            for (const groupId of [GroupId(0x0001), GroupId(0x0002)]) {
                sessions.emitGroupMessage({
                    kind: "authenticated",
                    result: Groupcast.GroupcastTestResult.Success,
                    fabric: fabricObj,
                    groupId,
                    sourceIp: "fd00::1",
                    endpointId: EndpointNumber(1),
                    accessAllowed: true,
                });
            }
            await MockTime.yield3();

            const perGroupAddress = fabricObj.groups.multicastAddressFor(GroupId(0x0002));
            expect(perGroupAddress).not.equal(IANA_GROUPCAST_MULTICAST_ADDRESS);
            expect(events.map(e => e.destinationIpAddress)).deep.equal([
                ipv6ToBytes(IANA_GROUPCAST_MULTICAST_ADDRESS),
                ipv6ToBytes(perGroupAddress),
            ]);
        });
    });

    describe("derived membership", () => {
        it("derives Membership from groupProperties + GKM tables", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0102),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 3,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const m = node.stateOf(GroupcastServer).membership.find(x => x.groupId === 0x0102);
            expect(m).not.equals(undefined);
            expect(m!.endpoints).deep.equals([EndpointNumber(1)]);
            expect(m!.keySetId).equals(3);
            expect(m!.hasAuxiliaryAcl).equals(true);
            expect(m!.mcastAddrPolicy).equals(Groupcast.MulticastAddrPolicy.IanaAddr);
        });

        it("Membership survives reload via derived sources", async () => {
            const environment = new Environment("test");
            const node = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-derive-reload",
                device: undefined,
                environment,
            });
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0102),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 3,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            const before = node.stateOf(GroupcastServer).membership;
            await node.close();

            const reloaded = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-derive-reload",
                device: undefined,
                environment,
            });
            expect(reloaded.stateOf(GroupcastServer).membership).deep.equals(before);
            await reloaded.close();
        });

        it("legacy-only group appears in Membership with default flags", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            // Legacy configuration (Groups.AddGroup / direct GKM writes): never joined via Groupcast, so it has
            // no groupProperties entry and must derive purely from the GKM tables
            await node.online({ exchange, command: true }, async agent => {
                const gkm = agent.get(GroupKeyManagementServer);
                gkm.state.groupTable = [
                    { groupId: GroupId(0x0201), endpoints: [EndpointNumber(1)], groupName: "Legacy", fabricIndex: fi },
                ];
                gkm.state.groupKeyMap = [{ groupId: GroupId(0x0201), groupKeySetId: 5, fabricIndex: fi }];
            });
            await MockTime.yield3();

            expect(node.stateOf(GroupcastServer).groupProperties.some(p => p.groupId === 0x0201)).equals(false);

            const m = node.stateOf(GroupcastServer).membership.find(x => x.groupId === 0x0201);
            expect(m).not.equals(undefined);
            // Fixture has the PerGroupAddr feature, so the feature-aware default is PerGroup, not IanaAddr.
            expect(m!.mcastAddrPolicy).equals(Groupcast.MulticastAddrPolicy.PerGroup);
            expect(m!.hasAuxiliaryAcl).equals(false);
        });

        it("groupcast group with unmapped key persists across reload", async () => {
            const environment = new Environment("test");
            const node = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-unmapped-reload",
                device: undefined,
                environment,
            });
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0202),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // Sever the GroupKeyMap link before reload: the entry must survive with the unmapped sentinel.
            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupKeyManagementServer).state.groupKeyMap = [];
            });
            await MockTime.yield3();
            expect(node.stateOf(GroupcastServer).membership.find(m => m.groupId === 0x0202)?.keySetId).equal(0xffff);

            await node.close();

            const reloaded = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-unmapped-reload",
                device: undefined,
                environment,
            });
            const m = reloaded.stateOf(GroupcastServer).membership.find(x => x.groupId === 0x0202);
            expect(m).not.equals(undefined);
            expect(m!.keySetId).equals(0xffff);
            await reloaded.close();
        });

        it("networking and auxiliary ACLs reconstruct identically after reload", async () => {
            const environment = new Environment("test");
            const node = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-networking-reload",
                device: undefined,
                environment,
            });
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            // Listener group with an auxiliary ACL and a PerGroup address, kept across reload.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0203),
                    endpoints: [EndpointNumber(1), EndpointNumber(2)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.PerGroup,
                }),
            );

            // A survivor with IanaAddr policy: PerGroup and "no policy at all" compute the same ff35 address
            // (Groups.ts multicastAddress only special-cases an explicit "ianaAddr" policy), so without this
            // group the address check below couldn't distinguish real on-load policy re-application from a
            // no-op.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0205),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            // A group removed via the external/legacy path before reload; must not reappear afterward.
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0204),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            // Mirrors the real Groups.RemoveAllGroups path
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupKeyManagementServer).removeEndpoint(fabric, EndpointNumber(1), GroupId(0x0204)),
            );
            await MockTime.yield3();
            expect(node.stateOf(GroupcastServer).membership.some(m => m.groupId === 0x0204)).equals(false);

            const snapshotEndpoints = (fabricIndex: FabricIndex) =>
                [...node.env.get(FabricManager).for(fabricIndex).groups.endpoints.entries()]
                    .sort(([a], [b]) => a - b)
                    .map(([groupId, endpoints]) => [groupId, [...endpoints].sort()]);

            const endpointsBefore = snapshotEndpoints(fi);
            const perGroupAddressBefore = node.env
                .get(FabricManager)
                .for(fi)
                .groups.multicastAddressFor(GroupId(0x0203));
            const ianaAddressBefore = node.env.get(FabricManager).for(fi).groups.multicastAddressFor(GroupId(0x0205));
            const auxAclBefore = deepCopy(
                node.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi) ?? [],
            );

            // Guard the reload comparison below against a vacuous empty-vs-empty pass.
            expect(endpointsBefore).deep.equal([
                [0x0203, [1, 2]],
                [0x0205, [1]],
            ]);
            expect(perGroupAddressBefore).to.match(/^ff35:/i);
            expect(ianaAddressBefore).equal(IANA_GROUPCAST_MULTICAST_ADDRESS);
            expect(auxAclBefore).to.have.length(1);

            await node.close();

            const reloaded = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-networking-reload",
                device: undefined,
                environment,
            });

            const endpointsAfter = [...reloaded.env.get(FabricManager).for(fi).groups.endpoints.entries()]
                .sort(([a], [b]) => a - b)
                .map(([groupId, endpoints]) => [groupId, [...endpoints].sort()]);
            expect(endpointsAfter).deep.equal(endpointsBefore);
            expect(reloaded.env.get(FabricManager).for(fi).groups.multicastAddressFor(GroupId(0x0203))).equal(
                perGroupAddressBefore,
            );
            expect(reloaded.env.get(FabricManager).for(fi).groups.multicastAddressFor(GroupId(0x0205))).equal(
                ianaAddressBefore,
            );
            expect(
                reloaded.stateOf(AccessControlServer).auxiliaryAcl?.filter(e => e.fabricIndex === fi) ?? [],
            ).deep.equal(auxAclBefore);
            expect(reloaded.stateOf(GroupcastServer).membership.some(m => m.groupId === 0x0204)).equals(false);

            await reloaded.close();
        });

        it("Membership$Changed fires on join", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const exchange = fabricExchange(fi, AccessLevel.Administer);

            let fired = false;
            node.eventsOf(GroupcastServer).membership$Changed.on(() => {
                fired = true;
            });

            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId: GroupId(0x0001),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            expect(fired).equals(true);
        });
    });

    describe("persistence", () => {
        it("persists groupProperties across reload", async () => {
            const environment = new Environment("test");
            const node = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-persistence",
                device: undefined,
                environment,
            });
            const fabric = await node.addFabric();

            await node.online({ command: true }, agent => {
                agent.get(GroupcastServer).state.groupProperties = [
                    {
                        fabricIndex: fabric.fabricIndex,
                        groupId: GroupId(0x0101),
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                        hasAuxiliaryAcl: false,
                    },
                ];
            });

            await node.close();

            const reloaded = await MockServerNode.createOnline(GroupcastRootEndpoint, {
                id: "groupcast-persistence",
                device: undefined,
                environment,
            });
            expect(reloaded.stateOf(GroupcastServer).groupProperties).length(1);
            expect(reloaded.stateOf(GroupcastServer).groupProperties[0].groupId).equals(0x0101);
            await reloaded.close();
        });
    });

    describe("AuxiliaryAccessUpdated admin (CASE session)", () => {
        // Reproduces ACE 1.6: a legacy Groups.RemoveAllGroups over CASE empties a groupcast listener group, and the
        // resulting AuxiliaryAccessUpdated must name the administering node.  Groupcast only reacts to the groupTable
        // change offline (no direct groupcast command runs), so the admin can only reach the event if the writer's
        // online context is threaded through the derive.
        it("names the administering node when legacy RemoveAllGroups empties a listener group", async () => {
            const GroupcastRoot = ServerNode.RootEndpoint.with(
                GroupcastServer.with("Listener", "Sender", "PerGroup"),
                GroupKeyManagementServer,
                AccessControlServer.with("Extension", "Auxiliary"),
            );

            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({ device: { type: GroupcastRoot } });
            const peer = controller.peers.get("peer1")!;

            await MockTime.resolve(
                peer.commandsOf(GroupcastClient).joinGroup({
                    groupId: GroupId(0x0101),
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    useAuxiliaryAcl: true,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );

            const admins = new Array<NodeId | null>();
            device.eventsOf(AccessControlServer).auxiliaryAccessUpdated?.on(payload => {
                admins.push(payload.adminNodeId);
            });

            await MockTime.resolve(peer.endpoints.for(1).commandsOf(GroupsClient).removeAllGroups());

            const [fabric] = [...device.env.get(FabricManager)];
            expect(admins.length).least(1);
            expect(admins.every(a => a === fabric.rootNodeId)).true;
        });
    });

    describe("runtime group state after commit", () => {
        it("leaves the multicast address of a group only once when the same commit also changes a key set", async () => {
            await using node = await MockServerNode.createOnline(IanaOnlyRootEndpoint, { device: undefined });
            const fabric = await node.addFabric();
            const exchange = fabricExchange(fabric.fabricIndex);
            const groupId = GroupId(0x0001);
            await node.online({ exchange, command: true }, agent =>
                agent.get(GroupcastServer).joinGroup({
                    groupId,
                    endpoints: [EndpointNumber(1)],
                    keySetId: 1,
                    key: TEST_KEY,
                    mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                }),
            );
            await MockTime.yield3();
            const { network, changes } = recordMembershipChanges(node);
            expect(network.isMemberOf(IANA_GROUPCAST_MULTICAST_ADDRESS)).equal(true);

            // The key set derivation suspends the sync, so the policy must still apply while the group is in the
            // endpoint map
            await node.online({ exchange, command: true }, async agent => {
                agent.get(GroupcastServer).leaveGroup({ groupId });
                await agent.get(GroupKeyManagementServer).keySetWrite({
                    groupKeySet: {
                        groupKeySetId: 2,
                        groupKeySecurityPolicy: 0,
                        epochKey0: TEST_KEY,
                        epochStartTime0: MATTER_EPOCH_OFFSET_US + 1n,
                        epochKey1: null,
                        epochStartTime1: null,
                        epochKey2: null,
                        epochStartTime2: null,
                    },
                });
            });
            await MockTime.yield3();

            expect(changes).deep.equals([`leave ${IANA_GROUPCAST_MULTICAST_ADDRESS}`]);
        });
    });

    describe("failed commit", () => {
        it("leaves no runtime group state when JoinGroup fails at commit", async () => {
            await using node = await createGroupcastNode();
            const fabric = await node.addFabric();
            const fi = fabric.fabricIndex;
            const groupId = GroupId(0x0200);
            const keySetId = 7;

            // GroupKeyMap entries without a groupcast join do not count towards Membership, so JoinGroup passes its own
            // capacity checks and only the GroupKeyMap validation at commit refuses the new entry
            const { maxGroupsPerFabric } = node.stateOf(GroupKeyManagementServer);
            await node.act(agent => {
                agent.get(GroupKeyManagementServer).state.groupKeyMap = Array.from(
                    { length: maxGroupsPerFabric },
                    (_, i) => ({ fabricIndex: fi, groupId: GroupId(0x0100 + i), groupKeySetId: 1 }),
                );
            });
            await MockTime.yield3();

            const auxEvents = new Array<FabricIndex>();
            node.eventsOf(AccessControlServer).auxiliaryAccessUpdated?.on(({ fabricIndex }) => {
                auxEvents.push(fabricIndex);
            });

            await expect(
                node.online({ exchange: fabricExchange(fi), command: true }, agent =>
                    agent.get(GroupcastServer).joinGroup({
                        groupId,
                        endpoints: [EndpointNumber(1)],
                        keySetId,
                        key: TEST_KEY,
                        useAuxiliaryAcl: true,
                        mcastAddrPolicy: Groupcast.MulticastAddrPolicy.IanaAddr,
                    }),
                ),
            ).rejectedWith(/Too many groups per fabric/);
            await MockTime.yield3();

            const { groups } = node.env.get(FabricManager).for(fi);
            expect(node.stateOf(GroupcastServer).membership.some(m => m.groupId === groupId)).equals(false);
            expect(groups.keySets.forId(keySetId)).equals(undefined);
            expect(groups.groupKeyIdMap.has(groupId)).equals(false);
            expect(groups.endpoints.has(groupId)).equals(false);
            expect(groups.multicastPolicy.has(groupId)).equals(false);
            expect(
                node
                    .stateOf(AccessControlServer)
                    .auxiliaryAcl?.some(e => e.subjects?.includes(NodeId(BigInt(groupId)))),
            ).not.equals(true);
            expect(auxEvents).deep.equals([]);
        });
    });
});
