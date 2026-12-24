/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ActionContext } from "#behavior/context/ActionContext.js";
import type { NodeLifecycle } from "#node/NodeLifecycle.js";
import { deepCopy, type Immutable, ImplementationError, isDeepEqual, Logger, Observable } from "@matter/general";
import { FieldElement } from "@matter/model";
import {
    assertRemoteActor,
    type Fabric,
    type FabricGroups,
    FabricManager,
    type GroupMulticastPolicy,
    hasRemoteActor,
    IPK_DEFAULT_EPOCH_START_TIME,
} from "@matter/protocol";
import {
    type EndpointNumber,
    type FabricIndex,
    GroupId,
    MATTER_EPOCH_OFFSET_US,
    Status,
    StatusResponseError,
} from "@matter/types";
import { GroupKeyManagement } from "@matter/types/clusters/group-key-management";
import { GroupKeyManagementBehavior } from "./GroupKeyManagementBehavior.js";

const logger = Logger.get("GroupKeyManagementServer");

const MAX_64BIT_TIME = BigInt("0xffffffffffffffff");

/** Per core§11.27.7.1.4 a Groupcast-created GroupKeySet has EpochStartTime0=1 (internal times are unix-epoch based). */
const GROUPCAST_KEY_EPOCH_START_TIME = MATTER_EPOCH_OFFSET_US + BigInt(1);

const GroupKeyManagementBase = GroupKeyManagementBehavior;

// Enhance the schema by a fabric scoped structure for the GroupKeySetStruct to enable persistence
const groupKeySetStruct = GroupKeyManagementBase.schema.datatypes.require("GroupKeySetStruct");
const groupKeySetStructFS = groupKeySetStruct.extend(
    {
        name: "GroupKeySetStructFS",
    },
    FieldElement({ name: "FabricIndex", id: 0xfe, type: "FabricIndex", conformance: "M" }),
);
// GroupKeyMulticastPolicy has no effect here; it is reported as the PerGroupID default until the field is obsolete
const reportsMulticastPolicy = !groupKeySetStruct.fields.require("GroupKeyMulticastPolicy").isObsolete;

const schema = GroupKeyManagementBase.schema.extend(
    {},
    groupKeySetStructFS,
    FieldElement(
        {
            name: "groupKeySets",
            type: "list",
            quality: "N",
            access: "RW VM F",
            conformance: "M",
        },
        FieldElement({ name: "entry", type: "GroupKeySetStructFS" }),
    ),
);

/** Role of the transaction participant that syncs the {@link FabricGroups} after the commit. */
const fabricGroupsSyncRole = {};

/**
 * Bring the key sets, the group key id map, the endpoint map and, given {@link multicastPolicies}, the multicast address
 * policies in the {@link FabricGroups} of every fabric in line with the entries of that fabric in the committed key sets,
 * key map and group table.
 *
 * Removes only entries that an earlier sync installed, as recorded in {@link synced}, so entries other code writes to
 * the {@link FabricGroups} directly, such as those of a controller fabric, stay.  Within one sync, additions come before
 * the maps that refer to them and removals after, so a group never maps to a key set the fabric does not hold.
 * Unchanged key sets keep their derived keys and their message reception state.  A fabric whose sync fails is logged and
 * skipped; the other fabrics still sync, and the next sync retries it.
 */
async function syncFabricGroups(
    fabrics: FabricManager,
    { groupKeySets, groupKeyMap, groupTable }: Immutable<GroupKeyManagementServer.SyncSources>,
    synced: Map<FabricIndex, GroupKeyManagementServer.SyncedEntries>,
    multicastPolicies?: GroupKeyManagementServer.MulticastPolicies,
) {
    // A fabric being removed is no longer iterated, and its FabricIndex can be reused by a fabric its entries do not
    // describe
    const present = new Set([...fabrics].map(({ fabricIndex }) => fabricIndex));
    for (const fabricIndex of [...synced.keys()]) {
        if (!present.has(fabricIndex)) {
            synced.delete(fabricIndex);
        }
    }

    // Read every source before the first await, so one sync applies one consistent committed state
    const state = deepCopy({ groupKeySets, groupKeyMap, groupTable });
    const policiesOfFabric = new Map([...present].map(fabricIndex => [fabricIndex, multicastPolicies?.(fabricIndex)]));

    for (const { fabricIndex, groups } of fabrics) {
        try {
            await syncFabric(fabricIndex, groups, synced, {
                keySets: state.groupKeySets
                    .filter(entry => entry.fabricIndex === fabricIndex)
                    .map(({ fabricIndex: _fabricIndex, ...keySet }) => keySet),
                keyMap: new Map(
                    state.groupKeyMap
                        .filter(entry => entry.fabricIndex === fabricIndex)
                        .map(({ groupId, groupKeySetId }) => [groupId, groupKeySetId]),
                ),
                groupTable: state.groupTable.filter(entry => entry.fabricIndex === fabricIndex),
                policies: policiesOfFabric.get(fabricIndex),
            });
        } catch (error) {
            logger.warn(`Failed to sync the group state of fabric ${fabricIndex}:`, error);
        }
    }
}

/** The {@link syncFabricGroups} step for one fabric. */
async function syncFabric(
    fabricIndex: FabricIndex,
    groups: FabricGroups,
    synced: Map<FabricIndex, GroupKeyManagementServer.SyncedEntries>,
    {
        keySets,
        keyMap,
        groupTable,
        policies,
    }: {
        keySets: GroupKeyManagement.GroupKeySet[];
        keyMap: Map<GroupId, number>;
        groupTable: readonly { groupId: GroupId; endpoints: readonly EndpointNumber[] }[];
        policies: Map<GroupId, GroupMulticastPolicy> | undefined;
    },
) {
    const previous = synced.get(fabricIndex);
    const current: GroupKeyManagementServer.SyncedEntries = {
        keySetIds: new Set(keySets.map(({ groupKeySetId }) => groupKeySetId)),
        keyMapGroups: new Set(keyMap.keys()),
        tableGroups: new Set(groupTable.map(({ groupId }) => groupId)),
        policyGroups: policies === undefined ? (previous?.policyGroups ?? new Set()) : new Set(policies.keys()),
    };

    // Record old and new entries before installing anything, so a later sync can remove every entry this one may have
    // installed, even if this one fails halfway
    synced.set(fabricIndex, {
        keySetIds: new Set([...(previous?.keySetIds ?? []), ...current.keySetIds]),
        keyMapGroups: new Set([...(previous?.keyMapGroups ?? []), ...current.keyMapGroups]),
        tableGroups: new Set([...(previous?.tableGroups ?? []), ...current.tableGroups]),
        policyGroups: new Set([...(previous?.policyGroups ?? []), ...current.policyGroups]),
    });

    for (const [groupId, policy] of policies ?? []) {
        groups.setGroupMulticastPolicy(groupId, policy);
    }

    for (const keySet of keySets) {
        if (!isDeepEqual(groups.keySets.asGroupKeySet(keySet.groupKeySetId), keySet, true)) {
            await groups.setFromGroupKeySet(deepCopy(keySet));
        }
    }

    const { groupKeyIdMap } = groups;
    for (const [groupId, keySetId] of keyMap) {
        groupKeyIdMap.set(groupId, keySetId);
    }
    for (const groupId of previous?.keyMapGroups ?? []) {
        if (!keyMap.has(groupId)) {
            groupKeyIdMap.delete(groupId);
        }
    }

    const { endpoints } = groups;
    for (const groupId of previous?.tableGroups ?? []) {
        if (!current.tableGroups.has(groupId)) {
            endpoints.delete(groupId);
        }
    }
    for (const { groupId, endpoints: groupEndpoints } of groupTable) {
        if (!isDeepEqual(endpoints.get(groupId), groupEndpoints)) {
            endpoints.set(groupId, [...groupEndpoints]);
        }
    }

    for (const keySetId of previous?.keySetIds ?? []) {
        // Key set 0 is the IPK, which only the removal of the fabric removes
        if (keySetId !== 0 && !current.keySetIds.has(keySetId)) {
            groups.removeGroupKeySet(keySetId);
        }
    }

    for (const groupId of previous?.policyGroups ?? []) {
        if (!current.policyGroups.has(groupId)) {
            groups.removeGroupMulticastPolicy(groupId);
        }
    }

    synced.set(fabricIndex, current);
}

function withoutMulticastPolicy<T extends GroupKeyManagement.GroupKeySet>({
    groupKeyMulticastPolicy: _policy,
    ...keySet
}: T): Omit<T, "groupKeyMulticastPolicy"> {
    return keySet;
}

/**
 * This is the default server implementation of {@link GroupKeyManagementBehavior}.
 */
export class GroupKeyManagementServer extends GroupKeyManagementBase {
    declare internal: GroupKeyManagementServer.Internal;
    declare readonly state: GroupKeyManagementServer.State;
    declare readonly events: GroupKeyManagementServer.Events;
    static override readonly schema = schema;

    override initialize() {
        if (this.features.cacheAndSync) {
            throw new ImplementationError("The CacheAndSync feature is provisional. Do not use it.");
        }

        // TODO: remove this guard once the Groupcast feature leaves provisional state in the Matter specification
        if (this.features.groupcast) {
            throw new ImplementationError(
                "The Groupcast feature of GroupKeyManagement is provisional in Matter 1.6.1. Do not enable it.",
            );
        }

        // Key sets stored by earlier versions still carry the multicast policy
        if (this.state.groupKeySets.some(({ groupKeyMulticastPolicy }) => groupKeyMulticastPolicy !== undefined)) {
            this.state.groupKeySets = this.state.groupKeySets.map(withoutMulticastPolicy);
        }

        // Validate the state
        this.reactTo(this.events.groupKeySets$Changing, this.#validateGroupKeySets);
        this.reactTo(this.events.groupKeyMap$Changing, this.#validateGroupKeyMap);
        this.reactTo(this.events.groupTable$Changing, this.#validateGroupTable);

        this.reactTo(this.events.groupKeySets$Changing, this.syncFabricGroupsAfterCommit);
        this.reactTo(this.events.groupKeyMap$Changing, this.syncFabricGroupsAfterCommit);
        this.reactTo(this.events.groupTable$Changing, this.syncFabricGroupsAfterCommit);

        const lifecycle = this.endpoint.lifecycle as NodeLifecycle;
        this.reactTo(lifecycle.online, this.#online);
    }

    async #online() {
        // Validate the maximum supported group keys and groups per fabric if they are set to minimum values.
        if (this.state.maxGroupKeysPerFabric === 1 && this.state.maxGroupsPerFabric === 0) {
            // We assume these are the specification defaults: maxGroupKeysPerFabric = 1, maxGroupsPerFabric = 0
            let groupsFound = false;
            this.endpoint.visit(endpoint => {
                if (!groupsFound && "groups" in endpoint.behaviors.supported) {
                    groupsFound = true;
                }
            });
            if (groupsFound) {
                throw new ImplementationError(
                    "One of the device types you use has a Groups cluster. Please adjust the Group Key Management cluster maximum defaults. You need to support groups management.",
                );
            }
        }

        const fabrics = this.env.get(FabricManager);

        const groupKeySets = this.state.groupKeySets.filter(({ fabricIndex }) => fabrics.has(fabricIndex));
        if (groupKeySets.length !== this.state.groupKeySets.length) {
            // Should normally not happen, but we saw such crashes without details, so handle it gracefully
            const staleFabrics = new Set(
                this.state.groupKeySets.map(({ fabricIndex }) => fabricIndex).filter(index => !fabrics.has(index)),
            );
            logger.warn(
                `Stored GroupKeySets for FabricIndex ${[...staleFabrics].join(", ")}, but no such fabric exists anymore. Cleaning up stale entries.`,
            );
            this.state.groupKeySets = deepCopy(groupKeySets);
        }

        const { state, internal } = this;
        const sync = () => syncFabricGroups(fabrics, state, internal.synced, internal.multicastPolicies);
        await (internal.fabricGroupsSync = internal.fabricGroupsSync.then(sync, sync));
    }

    /**
     * Bring the {@link FabricGroups} of every fabric in line with the committed state once the current transaction
     * concludes, including the multicast policies of {@link setMulticastPolicies}.  A transaction that rolls back
     * leaves them unchanged.  The sync completes before the commit of the transaction resolves, so before the response
     * to the command or write that changed the state.
     *
     * Every change to GroupKeySets, GroupKeyMap or GroupTable calls it before the commit.  Call it yourself only from a
     * transaction that changes another source, such as the multicast policies of {@link setMulticastPolicies}; a call
     * from a post-commit reactor is too late for this commit.  Calling it more than once in a transaction has no further
     * effect.
     */
    syncFabricGroupsAfterCommit() {
        const { transaction } = this.context;
        if (transaction.getParticipant(fabricGroupsSyncRole) !== undefined) {
            return;
        }

        const { endpoint, internal } = this;
        const fabrics = this.env.get(FabricManager);
        const sync = () =>
            syncFabricGroups(
                fabrics,
                endpoint.stateOf(GroupKeyManagementServer),
                internal.synced,
                internal.multicastPolicies,
            );
        transaction.addParticipants({
            role: fabricGroupsSyncRole,
            toString: () => `${endpoint}.groupKeyManagement.fabricGroups`,

            // One sync runs at a time and reads the state when it starts, so it never installs a state that an
            // overlapping commit replaced
            conclusion: outcome => {
                if (outcome !== "rolled back") {
                    return (internal.fabricGroupsSync = internal.fabricGroupsSync.then(sync, sync));
                }
            },
        });
    }

    /**
     * Make the multicast address policies of {@link policies} part of the {@link FabricGroups} sync.  A group without a
     * policy then uses its per-group address.  Used by GroupcastServer, which derives the policies from its committed
     * membership.
     */
    setMulticastPolicies(policies: GroupKeyManagementServer.MulticastPolicies) {
        this.internal.multicastPolicies = policies;
    }

    /** A key set without a first epoch key cannot be installed, so it would never reach the fabric. */
    #validateGroupKeySets(groupKeySets: GroupKeyManagementServer.State["groupKeySets"]) {
        for (const { groupKeySetId, fabricIndex, epochKey0, epochStartTime0 } of groupKeySets) {
            if (epochKey0 === null || epochStartTime0 === null) {
                throw new StatusResponseError(
                    `GroupKeySet ${groupKeySetId} of FabricIndex ${fabricIndex} has no EpochKey0 or EpochStartTime0`,
                    Status.ConstraintError,
                );
            }
        }
    }

    #validateGroupKeyMap(groupKeyMap: GroupKeyManagement.GroupKeyMap[]) {
        // When GCAST is active and the fabric has adopted Groupcast, GroupKeyMap is read-only
        if (this.features.groupcast && hasRemoteActor(this.context)) {
            const fabricIndex = this.context.session?.fabric?.fabricIndex;
            if (fabricIndex !== undefined && this.#isGroupcastAdoptedForFabric(fabricIndex)) {
                throw new StatusResponseError(
                    "GroupKeyMap is read-only when GroupcastAdoption.GroupcastAdopted is true",
                    Status.InvalidInState,
                );
            }
        }

        const knownGroupKeys = new Set<string>();
        for (const keySetId of this.state.groupKeySets) {
            const { groupKeySetId, fabricIndex } = keySetId;
            const id = `${fabricIndex}-${groupKeySetId}`;
            knownGroupKeys.add(id);
        }

        const knownGroupIds = new Set<string>();
        const groupIdsPerFabric = new Array<number>();
        for (const entry of groupKeyMap) {
            const { groupId, fabricIndex } = entry;
            if (!GroupId.isApplicationGroupId(groupId)) {
                throw new StatusResponseError(
                    "Only operational GroupIds are allowed in GroupKeyMap",
                    Status.InvalidAction,
                );
            }

            groupIdsPerFabric[fabricIndex] = (groupIdsPerFabric[fabricIndex] ?? 0) + 1;
            const id = `${fabricIndex}-${groupId}`;
            if (knownGroupIds.has(id)) {
                throw new StatusResponseError(
                    `Duplicate GroupId ${groupId} for FabricIndex ${fabricIndex}`,
                    Status.ConstraintError,
                );
            }
            knownGroupIds.add(id);

            // The spec does not mandate to check if a key set exists where a group is added for and Tests also try it
            /*const keyId = `${fabricIndex}-${groupKeySetId}`;
            if (!knownGroupKeys.has(keyId)) {
                throw new StatusResponseError(
                    `GroupKeySetId ${groupKeySetId} for FabricIndex ${fabricIndex} not found`,
                    Status.ConstraintError,
                );
            }*/
        }
        if (groupIdsPerFabric.some(count => count > this.state.maxGroupsPerFabric)) {
            throw new StatusResponseError(
                `Too many groups per fabric, maximum is ${this.state.maxGroupsPerFabric}`,
                Status.ResourceExhausted,
            );
        }
    }

    #validateGroupTable(groupTable: GroupKeyManagement.GroupInfoMap[]) {
        const knownGroupIds = new Set<string>();
        for (const entry of groupTable) {
            const { groupId, fabricIndex, endpoints } = entry;
            if (groupId === 0) {
                throw new StatusResponseError(
                    "GroupId 0 can not be used as operational group id",
                    Status.ConstraintError,
                );
            }

            const id = `${fabricIndex}-${groupId}`;
            if (knownGroupIds.has(id)) {
                throw new StatusResponseError(
                    `Duplicate GroupId ${groupId} for FabricIndex ${fabricIndex}`,
                    Status.ConstraintError,
                );
            }
            knownGroupIds.add(id);

            const endpointIds = new Set<number>(endpoints);
            if (endpointIds.size !== endpoints.length) {
                throw new StatusResponseError(
                    `Duplicate endpoint IDs in GroupId ${groupId} for FabricIndex ${fabricIndex}`,
                    Status.ConstraintError,
                );
            }
        }
    }

    override keySetWrite({ groupKeySet }: GroupKeyManagement.KeySetWriteRequest) {
        assertRemoteActor(this.context);

        // Unclear if that should be checked here, but it basically only makes sense here
        // An epoch key marked with the maximum start time SHALL be disabled and render the corresponding epoch
        // key slot unused.
        if (groupKeySet.epochStartTime0 === MAX_64BIT_TIME) {
            groupKeySet.epochStartTime0 = null;
            groupKeySet.epochKey0 = null;
        }
        if (groupKeySet.epochStartTime1 === MAX_64BIT_TIME) {
            groupKeySet.epochStartTime1 = null;
            groupKeySet.epochKey1 = null;
        }
        if (groupKeySet.epochStartTime2 === MAX_64BIT_TIME) {
            groupKeySet.epochStartTime2 = null;
            groupKeySet.epochKey2 = null;
        }

        const {
            groupKeySetId,
            epochKey0,
            epochKey1,
            epochKey2,
            epochStartTime0,
            epochStartTime1,
            epochStartTime2,
            groupKeySecurityPolicy,
        } = groupKeySet;

        if (epochKey0 === null || epochStartTime0 === null) {
            throw new StatusResponseError("EpochKey0 and EpochStartTime0 must be set", Status.InvalidCommand);
        }
        if (epochStartTime0 <= IPK_DEFAULT_EPOCH_START_TIME) {
            // Formally can never be < IPK_DEFAULT_EPOCH_START_TIME, but let's be sure
            throw new StatusResponseError("EpochStartTime0 must not be 0", Status.InvalidCommand);
        }

        if (epochKey1 !== null && (epochStartTime1 === null || epochStartTime1 <= epochStartTime0)) {
            throw new StatusResponseError(
                "EpochStartTime1 must be set and greater than EpochStartTime0",
                Status.InvalidCommand,
            );
        }
        if (epochKey1 === null && epochStartTime1 !== null) {
            throw new StatusResponseError("EpochKey1 must be set if EpochStartTime1 is set", Status.InvalidCommand);
        }

        if (epochKey2 !== null && epochKey1 === null) {
            throw new StatusResponseError("EpochKey1 must be set if EpochKey2 is set", Status.InvalidCommand);
        }
        if (
            epochKey2 !== null &&
            (epochStartTime2 === null || epochStartTime1 === null || epochStartTime2 <= epochStartTime1)
        ) {
            throw new StatusResponseError(
                "EpochStartTime2 must be set and greater than EpochStartTime1",
                Status.InvalidCommand,
            );
        }
        if (epochKey2 === null && epochStartTime2 !== null) {
            throw new StatusResponseError("EpochKey2 must be set if EpochStartTime2 is set", Status.InvalidCommand);
        }

        if (groupKeySecurityPolicy !== GroupKeyManagement.GroupKeySecurityPolicy.TrustFirst) {
            throw new StatusResponseError("GroupKeySecurityPolicy must be TrustFirst", Status.InvalidCommand);
        }

        const fabricIndex = this.context.session.associatedFabric.fabricIndex;
        const keySet = withoutMulticastPolicy(groupKeySet);

        // Replace or add the group key set to the internal persisted state
        const existingIndex = this.state.groupKeySets.findIndex(
            ({ groupKeySetId: entryId, fabricIndex: entryIndex }) =>
                entryIndex === fabricIndex && entryId === groupKeySetId,
        );
        if (existingIndex !== -1) {
            // Update existing group key set
            this.state.groupKeySets[existingIndex] = { ...keySet, fabricIndex };
        } else {
            // Add a new group key set
            const keySetsOfFabric =
                this.state.groupKeySets.filter(({ fabricIndex: entryIndex }) => entryIndex === fabricIndex).length + 1; // Add 1 because Group Key set 0 for IPK always exists implicitly
            if (keySetsOfFabric >= this.state.maxGroupKeysPerFabric) {
                throw new StatusResponseError(
                    `Too many group key sets for fabric ${fabricIndex}, maximum is ${this.state.maxGroupKeysPerFabric}`,
                    Status.ResourceExhausted,
                );
            }
            this.state.groupKeySets.push({ ...keySet, fabricIndex });
        }
    }

    override keySetRead({
        groupKeySetId,
    }: GroupKeyManagement.KeySetReadRequest): GroupKeyManagement.KeySetReadResponse {
        assertRemoteActor(this.context);

        const fabric = this.context.session.associatedFabric;

        // Key set 0 is the IPK, which only the fabric holds
        const groupKeySet =
            groupKeySetId === 0
                ? fabric.groups.keySets.asGroupKeySet(groupKeySetId)
                : this.#keySetOfFabric(fabric.fabricIndex, groupKeySetId);
        if (groupKeySet === undefined) {
            throw new StatusResponseError(`GroupKeySet ${groupKeySetId} not found`, Status.NotFound);
        }

        return {
            groupKeySet: {
                ...groupKeySet,
                epochKey0: null,
                epochKey1: null,
                epochKey2: null,
                ...(reportsMulticastPolicy
                    ? { groupKeyMulticastPolicy: GroupKeyManagement.GroupKeyMulticastPolicy.PerGroupId }
                    : {}),
            },
        };
    }

    /** The key set {@link groupKeySetId} of the fabric in the state of the current transaction. */
    #keySetOfFabric(fabricIndex: FabricIndex, groupKeySetId: number) {
        const entry = this.state.groupKeySets.find(
            entry => entry.fabricIndex === fabricIndex && entry.groupKeySetId === groupKeySetId,
        );
        if (entry === undefined) {
            return undefined;
        }
        const { fabricIndex: _fabricIndex, ...keySet } = entry;
        return keySet;
    }

    override keySetRemove({ groupKeySetId }: GroupKeyManagement.KeySetRemoveRequest) {
        if (groupKeySetId === 0) {
            throw new StatusResponseError(`GroupKeySet ${groupKeySetId} cannot be removed`, Status.InvalidCommand);
        }

        assertRemoteActor(this.context);

        const fabricIndex = this.context.session.associatedFabric.fabricIndex;

        // Remove the group key set from the internal persisted state
        const existingIndex = this.state.groupKeySets.findIndex(
            ({ groupKeySetId: entryId, fabricIndex: entryIndex }) =>
                entryIndex === fabricIndex && entryId === groupKeySetId,
        );
        if (existingIndex === -1) {
            throw new StatusResponseError(`GroupKeySet ${groupKeySetId} not found`, Status.NotFound);
        }
        this.state.groupKeySets.splice(existingIndex, 1);

        // Per core§11.2.7.4.1: GroupKeyMap entries for the accessing fabric that refer to the removed key set SHALL be
        // removed from the list.
        this.state.groupKeyMap = this.state.groupKeyMap.filter(
            entry => entry.fabricIndex !== fabricIndex || entry.groupKeySetId !== groupKeySetId,
        );
    }

    override keySetReadAllIndices(): GroupKeyManagement.KeySetReadAllIndicesResponse {
        assertRemoteActor(this.context);

        const fabric = this.context.session.associatedFabric;
        const fabricIndex = fabric.fabricIndex;

        const groupKeySetIds = this.state.groupKeySets
            .filter(({ fabricIndex: entryIndex }) => entryIndex === fabricIndex)
            .map(({ groupKeySetId }) => groupKeySetId);
        groupKeySetIds.unshift(0); // Always include the group key set 0

        return {
            groupKeySetIds,
        };
    }

    /**
     * Add {@link endpointId} to the group table entry of {@link groupId}, creating the entry if needed.
     *
     * {@link groupName} is the last name written for the group via the Groups cluster; leave it out for a group that has
     * none, such as one that Groupcast JoinGroup created.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.2.5.5.3
     */
    addEndpointForGroup(fabric: Fabric, groupId: GroupId, endpointId: EndpointNumber, groupName?: string): void {
        const fabricIndex = fabric.fabricIndex;
        // Add the group to the group table
        const existingGroupIndex = this.state.groupTable.findIndex(
            entry => entry.groupId === groupId && entry.fabricIndex === fabricIndex,
        );
        if (existingGroupIndex !== -1) {
            // If the group already exists, add the endpoint
            if (!this.state.groupTable[existingGroupIndex].endpoints.includes(endpointId)) {
                this.state.groupTable[existingGroupIndex].endpoints.push(endpointId);
            }
            this.state.groupTable[existingGroupIndex].groupName = groupName;
        } else {
            if (
                this.state.groupTable.filter(({ fabricIndex: entryFabricIndex }) => entryFabricIndex === fabricIndex)
                    .length >= this.state.maxGroupsPerFabric
            ) {
                throw new StatusResponseError(
                    `Too many groups for fabric ${fabricIndex}, maximum is ${this.state.maxGroupsPerFabric}`,
                    Status.ResourceExhausted,
                );
            }

            // Create a new group entry
            this.state.groupTable.push({
                groupId,
                endpoints: [endpointId],
                groupName,
                fabricIndex,
            });
        }
        logger.info(
            `Added endpoint ${endpointId} to group ${groupId} on fabric ${fabricIndex}`,
            ...(groupName === undefined ? [] : [`with name "${groupName}"`]),
        );
    }

    /**
     * Remove endpoint from the provided group, or all groups if no groupId is provided.
     */
    removeEndpoint(fabric: Fabric, endpointId: EndpointNumber, groupId?: GroupId): boolean {
        let existing = false;
        // Remove the endpoint from the group table
        const groupTable = this.state.groupTable;
        const fabricIndex = fabric.fabricIndex;

        // Remove the endpoint from all groups
        for (let i = groupTable.length - 1; i >= 0; i--) {
            const entry = groupTable[i];
            if (entry.fabricIndex !== fabricIndex || (groupId !== undefined && entry.groupId !== groupId)) {
                continue;
            }
            const endpointExists = entry.endpoints.includes(endpointId);
            if (endpointExists) {
                if (entry.endpoints.length === 1 && entry.endpoints[0] === endpointId) {
                    // If no endpoints left, remove the group entry
                    groupTable.splice(i, 1);
                } else {
                    entry.endpoints = entry.endpoints.filter(id => id !== endpointId);
                }
                existing = true;
            }
        }
        return existing;
    }

    #isGroupcastAdoptedForFabric(fabricIndex: FabricIndex): boolean {
        if (!this.features.groupcast) return false;
        if (!this.state.groupcastAdoption) return false;
        return this.state.groupcastAdoption.some(entry => entry.fabricIndex === fabricIndex && entry.groupcastAdopted);
    }

    /**
     * Returns whether a GroupKeySetId exists for a given fabric. Called by GroupcastServer to validate KeySetIDs.
     */
    validateKeySetId(fabricIndex: FabricIndex, keySetId: number): boolean {
        if (keySetId === 0) {
            // IPK key set always exists
            return true;
        }
        return this.state.groupKeySets.some(
            entry => entry.fabricIndex === fabricIndex && entry.groupKeySetId === keySetId,
        );
    }

    /**
     * Creates a new GroupKeySet for a Groupcast group key, bypassing normal KeySetWrite validation.
     * Used by GroupcastServer when JoinGroup or UpdateGroupKey is called with a `key` parameter.
     * The key set uses TrustFirst policy and EpochStartTime0=1 as required by core§11.27.7.1.4.
     *
     * The key set becomes usable for group messages when the transaction commits.  Throws a {@link StatusResponseError}
     * with ResourceExhausted when the fabric holds the maximum number of key sets.
     */
    createKeySetForGroupcast(fabricIndex: FabricIndex, keySetId: number, epochKey0: Uint8Array) {
        const keySetsOfFabric = this.state.groupKeySets.filter(({ fabricIndex: fi }) => fi === fabricIndex).length + 1;
        if (keySetsOfFabric >= this.state.maxGroupKeysPerFabric) {
            throw new StatusResponseError(
                `Too many group key sets for fabric ${fabricIndex}`,
                Status.ResourceExhausted,
            );
        }
        const groupKeySet: GroupKeyManagement.GroupKeySet & { fabricIndex: FabricIndex } = {
            groupKeySetId: keySetId,
            groupKeySecurityPolicy: GroupKeyManagement.GroupKeySecurityPolicy.TrustFirst,
            epochKey0,
            epochStartTime0: GROUPCAST_KEY_EPOCH_START_TIME,
            epochKey1: null,
            epochStartTime1: null,
            epochKey2: null,
            epochStartTime2: null,
            fabricIndex,
        };
        this.state.groupKeySets.push(groupKeySet);
    }

    setGroupcastAdopted(fabricIndex: FabricIndex, adopted: boolean) {
        if (!this.state.groupcastAdoption) return;
        const existing = this.state.groupcastAdoption.findIndex(e => e.fabricIndex === fabricIndex);
        if (existing !== -1) {
            this.state.groupcastAdoption[existing] = {
                ...this.state.groupcastAdoption[existing],
                groupcastAdopted: adopted,
            };
        } else {
            this.state.groupcastAdoption.push({ fabricIndex, groupcastAdopted: adopted });
        }
    }
}

export namespace GroupKeyManagementServer {
    export class Events extends GroupKeyManagementBase.Events {
        groupKeySets$Changing =
            Observable<
                [
                    value: GroupKeyManagementServer.State["groupKeySets"],
                    oldValue: GroupKeyManagementServer.State["groupKeySets"],
                    context: ActionContext,
                ]
            >();
    }

    export class Internal {
        /** Settles when the last started sync of the {@link FabricGroups} with the committed state completes. */
        fabricGroupsSync: Promise<void> = Promise.resolve();

        multicastPolicies?: MulticastPolicies;

        /** Per fabric, the entries the last sync installed in the {@link FabricGroups}. */
        synced = new Map<FabricIndex, SyncedEntries>();
    }

    /** The state the {@link FabricGroups} follow. */
    export type SyncSources = Pick<State, "groupKeySets" | "groupKeyMap" | "groupTable">;

    /** The entries of one fabric that a sync installed, so the next sync removes only those. */
    export interface SyncedEntries {
        keySetIds: Set<number>;
        keyMapGroups: Set<GroupId>;
        tableGroups: Set<GroupId>;
        policyGroups: Set<GroupId>;
    }

    /** Returns the committed multicast address policy of every group of a fabric that has one. */
    export type MulticastPolicies = (fabricIndex: FabricIndex) => Map<GroupId, GroupMulticastPolicy>;

    export class State extends GroupKeyManagementBase.State {
        /**
         * Extended state to hold and persist the group key sets for this server. This structure contains all
         * GroupKeySet entries for all fabrics beside the fabric specific entries of the groupKeyset 0
         */
        groupKeySets: (GroupKeyManagement.GroupKeySet & { fabricIndex: FabricIndex })[] = [];

        // Overwrite defaults to allow more than 3 group keys and 4 groups per fabric, because we can
        override maxGroupKeysPerFabric = 20; // The Minimum would be 3;
        override maxGroupsPerFabric = 22; // The Minimum would be 4. Aligned with Groupcast quota=floor(44/2).

        /**
         * Per-fabric Groupcast adoption state.  Only present when the Groupcast feature is enabled and the optional
         * GroupcastAdoption attribute is defined; the default server never populates it.
         */
        declare groupcastAdoption?: GroupKeyManagement.GroupcastAdoption[];
    }
}
