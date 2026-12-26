/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Behavior } from "#behavior/Behavior.js";
import { ClusterBehavior } from "#behavior/cluster/ClusterBehavior.js";
import { Datasource } from "#behavior/state/managed/Datasource.js";
import { CommissioningClient } from "#behavior/system/commissioning/CommissioningClient.js";
import { RemoteDescriptor } from "#behavior/system/commissioning/RemoteDescriptor.js";
import { ControllerBehavior } from "#behavior/system/controller/ControllerBehavior.js";
import { DiscoveryError } from "#behavior/system/controller/discovery/DiscoveryError.js";
import { IcdClient } from "#behavior/system/icd/IcdClient.js";
import { NetworkClient } from "#behavior/system/network/NetworkClient.js";
import { AccessControlClient } from "#behaviors/access-control";
import { BasicInformationBehavior, BasicInformationClient, BasicInformationServer } from "#behaviors/basic-information";
import {
    BooleanStateConfigurationClient,
    BooleanStateConfigurationServer,
} from "#behaviors/boolean-state-configuration";
import { DescriptorClient } from "#behaviors/descriptor";
import { GeneralDiagnosticsClient } from "#behaviors/general-diagnostics";
import { IdentifyClient, IdentifyServer } from "#behaviors/identify";
import { LevelControlClient } from "#behaviors/level-control";
import { OnOffClient } from "#behaviors/on-off";
import { PowerSourceServer } from "#behaviors/power-source";
import { TimeSynchronizationClient } from "#behaviors/time-synchronization";
import { UnitLocalizationClient, UnitLocalizationServer } from "#behaviors/unit-localization";
import { WindowCoveringClient, WindowCoveringServer } from "#behaviors/window-covering";
import { ContactSensorDevice } from "#devices/contact-sensor";
import { OnOffLightDevice, OnOffLightRequirements } from "#devices/on-off-light";
import { WindowCoveringDevice } from "#devices/window-covering";
import { Endpoint } from "#endpoint/Endpoint.js";
import { IdentityConflictError } from "#endpoint/errors.js";
import { MutableEndpoint } from "#endpoint/type/MutableEndpoint.js";
import { AggregatorEndpoint } from "#endpoints/aggregator";
import { ClientNodeFactory } from "#node/client/ClientNodeFactory.js";
import { ClientStructure } from "#node/client/ClientStructure.js";
import { ClientStructureEvents } from "#node/client/ClientStructureEvents.js";
import { FabricOperationInProgressError } from "#node/client/Peers.js";
import {
    NodeDisabledError,
    NodeUncommissionedError,
    ServerNodeOfflineError,
    type ClientNode,
} from "#node/ClientNode.js";
import { NodeConnectionState } from "#node/ClientNodeLifecycle.js";
import { ChangeNotificationService } from "#node/integration/ChangeNotificationService.js";
import { ServerNode } from "#node/ServerNode.js";
import { ClientCacheBuffer } from "#storage/client/ClientCacheBuffer.js";
import { ClientEndpointStore } from "#storage/client/ClientEndpointStore.js";
import { DatasourceCache } from "#storage/client/DatasourceCache.js";
import { ServerNodeStore } from "#storage/server/ServerNodeStore.js";
import { StoreClosedError } from "#storage/StoreLifecycle.js";
import {
    b$,
    type Bytes,
    ChannelType,
    createPromise,
    Crypto,
    deepCopy,
    DestroyedDependencyError,
    type Duration,
    Entropy,
    Hours,
    ImplementationError,
    InternalError,
    Lifecycle,
    LogDestination,
    Logger,
    LogLevel,
    MatterAggregateError,
    type MaybePromise,
    MemoryStorageDriver,
    Millis,
    Minutes,
    MockCrypto,
    type MockNetwork,
    Network,
    Observable,
    Seconds,
    StorageError,
    StorageManager,
    ServerAddress,
    type ServerAddressIp,
    Time,
    Timestamp,
} from "@matter/general";
import {
    AcceptedCommandList,
    AttributeList,
    ClusterRevision,
    FeatureMap,
    GeneratedCommandList,
    Specification,
} from "@matter/model";
import { clientStructureOf, MockSite, seedPeerCache, subscribedPeer } from "@matter/node/testing";
import {
    type CommissionableDevice,
    type CommissionableDeviceIdentity,
    CommissioningError,
    ConstraintError,
    ControllerCommissioner,
    ControllerCommissioningFlow,
    type EstablishPaseOptions,
    FabricAuthority,
    FabricManager,
    IntegerRangeError,
    MessageCodec,
    PasscodeMismatchError,
    PeerSet,
    Read,
    type ReadResult,
    type Scanner,
    ScannerSet,
    SessionManager,
    type Val,
    ValidateError,
    WriteError,
} from "@matter/protocol";
import {
    AttributeId,
    type ClusterId,
    EndpointNumber,
    EventNumber,
    FabricIndex,
    NodeId,
    ReceivedStatusResponseError,
    SECURE_CHANNEL_PROTOCOL_ID,
    SecureMessageType,
    Status,
    StatusResponseError,
    TlvAny,
} from "@matter/types";
import { AccessControl } from "@matter/types/clusters/access-control";
import { BasicInformation } from "@matter/types/clusters/basic-information";
import { Descriptor } from "@matter/types/clusters/descriptor";
import { LevelControl } from "@matter/types/clusters/level-control";
import { OnOff } from "@matter/types/clusters/on-off";
import { PowerSource } from "@matter/types/clusters/power-source";
import { UnitLocalization } from "@matter/types/clusters/unit-localization";
import { WindowCovering } from "@matter/types/clusters/window-covering";
import { MyBehavior } from "../behavior/cluster/cluster-behavior-test-util.js";
import { captureErrorsOf, captureWarningsOf } from "../endpoint/validation/validation-helpers.js";
import { commission } from "./icd-helpers.js";

/** Asks the cache buffer to flush on a timer, so a persist does not wait for the jobs on its queue */
class BufferingStorageDriver extends MemoryStorageDriver {
    override get writeCoalescingInterval(): Duration {
        return Minutes(20);
    }
}

/** Records what a commissioning tells the scanners to forget. */
class ForgetRecordingScanner implements Scanner {
    readonly type = ChannelType.UDP;
    readonly forgotten = new Array<readonly ServerAddress[]>();
    readonly identities = new Array<CommissionableDeviceIdentity | undefined>();

    async findCommissionableDevicesContinuously(): Promise<CommissionableDevice[]> {
        return [];
    }

    getDiscoveredCommissionableDevices(): CommissionableDevice[] {
        return [];
    }

    cancelCommissionableDeviceDiscovery() {}

    forgetCommissionedDevice(addresses: readonly ServerAddress[], identity?: CommissionableDeviceIdentity) {
        this.forgotten.push(addresses);
        this.identities.push(identity);
    }

    async close() {}
}

class ForgetFailingScanner extends ForgetRecordingScanner {
    override forgetCommissionedDevice(): void {
        throw new ImplementationError("Scanner cannot forget");
    }
}

/** Fails once PASE is established, so the device never closes its commissioning window. */
class FailingCommissioningFlow extends ControllerCommissioningFlow {
    override async executeCommissioning(): Promise<void> {
        throw new CommissioningError("Commissioning step failed");
    }
}

/**
 * Fail each cache persist into an endpoint store of {@link peer} until disposed, also for endpoint stores created
 * later.
 */
function failCachePersists(peer: ClientNode) {
    const nodeStore = peer.env.get(ServerNodeStore).clientStores.storeForNode(peer);
    const persistCache = ClientEndpointStore.prototype.persistCache;
    ClientEndpointStore.prototype.persistCache = function (this: ClientEndpointStore, ...args) {
        if ([...nodeStore.endpointStores].includes(this)) {
            return Promise.reject(new Error("persist failure"));
        }
        return persistCache.apply(this, args);
    };
    return {
        [Symbol.dispose]() {
            ClientEndpointStore.prototype.persistCache = persistCache;
        },
    };
}

/**
 * The errors of {@link error}, which must be a {@link MatterAggregateError}.
 */
function aggregatedErrorsOf(error: unknown) {
    if (!(error instanceof MatterAggregateError)) {
        expect.fail(`Expected a MatterAggregateError but got ${String(error)}`);
    }
    return error.errors;
}

describe("ClientNode", () => {
    before(() => {
        MockTime.init();
    });

    it("starts controller automatically when commissioning with controller offline", async () => {
        await using site = new MockSite();
        const controller = await site.addNode(undefined, { online: false, device: undefined });
        await MockTime.resolve(
            expect(
                controller.peers.commission({ passcode: 12341234, discriminator: 1234, timeout: Seconds(1) }),
            ).rejectedWith("No commissionable device was discovered"),
        );
    });

    it("times out commissioning discovery", async () => {
        await using site = new MockSite();
        const controller = await site.addNode(undefined, { online: false, device: undefined });
        await controller.start();
        await MockTime.resolve(
            expect(
                controller.peers.commission({ passcode: 12341234, discriminator: 1234, timeout: Seconds(90) }),
            ).rejectedWith(DiscoveryError),
        );
    });

    it("times out continuous discovery", async () => {
        await using site = new MockSite();

        const controller = await site.addNode(undefined, { online: false, device: undefined });
        const discovered = await MockTime.resolve(
            controller.peers.discover({ longDiscriminator: 1234, timeout: Seconds(90) }),
        );

        expect(discovered.length).equals(0);
    });

    it("discovers", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addUncommissionedPair();

        const { discriminator } = device.state.commissioning;
        const discovered = await MockTime.resolve(
            controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(90) }),
            { macrotasks: true },
        );

        expect(discovered.length).equals(1);
        expect(discovered[0].state.commissioning.discriminator === device.state.commissioning.discriminator);
    });

    it("commissions and initializes endpoints after commissioning and restart", async () => {
        // *** COMMISSIONING ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();

        expect(device.state.commissioning.commissioned).equals(true);
        expect(controller.peers.size).equals(1);

        // *** INITIAL STATE ***

        // Get a client view of the device
        const peer1 = await subscribedPeer(controller, "peer1");

        // Verify commissioning addresses were stored correctly
        const addresses = peer1.state.commissioning.addresses;
        expect(addresses).not.undefined;
        const ipAddresses = addresses!.filter(a => ServerAddress.isIp(a));
        expect(ipAddresses.length).equals(1 /*2*/); // Currently we only store "last known good" address
        // Device is index 2, so should have 10.10.10.2 and ...8802
        //expect(ipAddresses.some(a => a.ip === "10.10.10.2")).true;
        expect(ipAddresses.some(a => (a as ServerAddressIp).ip === "abcd::2")).true;

        // Validate the root endpoint
        expect(Object.keys(peer1.state).sort()).deep.equals(Object.keys(PEER1_STATE).sort());
        for (const key in peer1.state) {
            const actual = (peer1.state as Record<string, unknown>)[key] as Val.Struct;
            const expected = (PEER1_STATE as Record<string, unknown>)[key];
            expect(deepCopy(actual)).deep.equals(expected);
        }
        const expectedPeer1State = deepCopy(peer1.state);

        // Validate the light endpoint
        expect(peer1.parts.size).equals(1);
        const ep1 = peer1.parts.get("ep1")!;
        expect(ep1).not.undefined;
        const expectedEp1State = deepCopy(ep1.state);
        expect(expectedEp1State).deep.equals(EP1_STATE);

        // *** STATE AFTER RESTART ***

        // Close all nodes
        await site.close();

        // Recreate the controller
        const controllerB = await site.addNode(undefined, { id: "controller1", index: 1 });

        // Retrieve the client view of the device that should have been recreated from cache
        const peer1b = controllerB.peers.get("peer1")!;
        expect(peer1b).not.undefined;

        // Client nodes should fully initialize on the initial load.  We could initialize asynchronously during
        // ServerNode initialization, but currently we don't
        expect(peer1b.construction.status).equals("active");

        // Validate the root endpoint
        expect(peer1b.state).deep.equals(expectedPeer1State);

        // Validate the light endpoint
        expect(peer1b.parts.size).equals(1);
        const ep1b = peer1b.parts.get("ep1")!;
        expect(ep1b).not.undefined;
        expect(ep1b.construction.status).equals("active");
        expect(ep1b.state).deep.equals(expectedEp1State);
    });

    it("commissions and initializes endpoints even with a leave event in initial subscription data", async () => {
        // *** COMMISSIONING ***

        await using site = new MockSite();
        const { controller, device } = await site.addUncommissionedPair();

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;

        // We end up with session collisions without entropy so enable during pairing
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await device.act(agent =>
            agent.endpoint.eventsOf(BasicInformationServer).leave.emit({ fabricIndex: FabricIndex(1) }, agent.context),
        );

        await controller.start();
        const { passcode, discriminator } = device.state.commissioning;
        await MockTime.resolve(controller.peers.commission({ passcode, discriminator, timeout: Seconds(90) }), {
            macrotasks: true,
        });

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(device.state.commissioning.commissioned).equals(true);
        expect(controller.peers.size).equals(1);

        // *** INITIAL STATE ***

        // Obtain client view of the device
        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;

        // Validate the root endpoint
        expect(Object.keys(peer1.state).sort()).deep.equals(Object.keys(PEER1_STATE).sort());
    });

    it("commissions with a short numeric passcode", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice({
            commissioning: {
                passcode: 1,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        const { passcode, discriminator } = device.state.commissioning;
        expect(passcode).equals(1);
        await MockTime.resolve(controller.peers.commission({ passcode, discriminator, timeout: Seconds(90) }), {
            macrotasks: true,
        });

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(device.state.commissioning.commissioned).equals(true);
        expect(controller.peers.size).equals(1);
    });

    it("initializes a newly-commissioned node with autoSubscribe:false without a manual reconnect", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addUncommissionedPair();

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        const { passcode, discriminator } = device.state.commissioning;
        await MockTime.resolve(
            controller.peers.commission({ passcode, discriminator, timeout: Seconds(90), autoSubscribe: false }),
            { macrotasks: true },
        );
        controllerCrypto.entropic = deviceCrypto.entropic = false;

        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;
        expect(peer1.stateOf(NetworkClient).autoSubscribe).equals(false);

        // The one-time post-commission read populated cluster state and endpoint structure without a manual reconnect
        expect(peer1.maybeStateOf(BasicInformationBehavior)?.vendorName).equals("Matter.js Test Vendor");
        expect(peer1.parts.size).equals(1);
    });

    /** An uncommissioned pair whose device records where each packet to its Matter port goes. */
    async function pairRecordingPaseDestinations(site: MockSite) {
        const { controller, device } = await site.addUncommissionedPair();

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;

        const paseDestinations = new Array<string>();

        // Retransmits reuse their exchange, so the number of exchanges is the number of PASE attempts
        const pbkdfExchanges = new Set<number>();

        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.kind === "udp" && packet.destPort === 5540) {
                paseDestinations.push(packet.destAddress);
                const decoded = MessageCodec.decodePacket(packet.payload);
                if (decoded.header.sessionId === 0) {
                    const { payloadHeader } = MessageCodec.decodePayload(decoded);
                    if (
                        payloadHeader.protocolId === SECURE_CHANNEL_PROTOCOL_ID &&
                        payloadHeader.messageType === SecureMessageType.PbkdfParamRequest
                    ) {
                        pbkdfExchanges.add(payloadHeader.exchangeId);
                    }
                }
            }
            route(packet);
        });

        await controller.start();

        /** Runs `action` with entropic crypto on both nodes; deterministic crypto makes their session IDs collide. */
        async function withEntropicCrypto<T>(action: () => Promise<T>) {
            controllerCrypto.entropic = deviceCrypto.entropic = true;
            try {
                return await MockTime.resolve(action(), { macrotasks: true });
            } finally {
                controllerCrypto.entropic = deviceCrypto.entropic = false;
            }
        }

        return { controller, device, paseDestinations, pbkdfExchanges, withEntropicCrypto };
    }

    it("establishes PASE with the device's addresses in their ranked order", async () => {
        await using site = new MockSite();
        const { controller, device, paseDestinations, withEntropicCrypto } = await pairRecordingPaseDestinations(site);

        const { passcode, discriminator } = device.state.commissioning;
        await withEntropicCrypto(() => controller.peers.commission({ passcode, discriminator, timeout: Seconds(90) }));

        // The device advertises a global IPv6 and an IPv4 address; IPv6 ranks first
        expect(paseDestinations[0]).equals("abcd::2");
    });

    it("establishes PASE with the most desirable of the given addresses first", async () => {
        await using site = new MockSite();
        const { controller, device, paseDestinations, withEntropicCrypto } = await pairRecordingPaseDestinations(site);

        const { paseSession } = await withEntropicCrypto(() =>
            controller.env.get(ControllerCommissioner).establishPase({
                addresses: [
                    { type: "ble", peripheralAddress: "00:11:22:33:44:55" },
                    { type: "udp", ip: "10.10.10.2", port: 5540 },
                    { type: "udp", ip: "abcd::2", port: 5540 },
                ],
                passcode: device.state.commissioning.passcode,
            }),
        );
        await paseSession.initiateClose();

        expect(paseDestinations[0]).equals("abcd::2");
    });

    describe("with a wrong passcode", () => {
        async function establishWithWrongPasscode(
            addresses: ServerAddress[],
            discoveryData?: EstablishPaseOptions["discoveryData"],
        ) {
            await using site = new MockSite();
            const { controller, device, pbkdfExchanges, withEntropicCrypto } =
                await pairRecordingPaseDestinations(site);

            await expect(
                withEntropicCrypto(() =>
                    controller.env.get(ControllerCommissioner).establishPase({
                        addresses,
                        discoveryData,
                        passcode: device.state.commissioning.passcode + 1,
                    }),
                ),
            ).rejectedWith(PasscodeMismatchError);

            return pbkdfExchanges.size;
        }

        const ipv6: ServerAddress = { type: "udp", ip: "abcd::2", port: 5540 };
        const ipv4: ServerAddress = { type: "udp", ip: "10.10.10.2", port: 5540 };

        it("tries a repeated address once", async () => {
            expect(await establishWithWrongPasscode([ipv6, { ...ipv6 }])).equals(1);
        });

        it("stops after the first address of one discovered device", async () => {
            expect(await establishWithWrongPasscode([ipv6, ipv4], { deviceIdentifier: "device-1" })).equals(1);
        });

        it("tries every address when the device identity is unknown", async () => {
            expect(await establishWithWrongPasscode([ipv6, ipv4])).equals(2);
            expect(await establishWithWrongPasscode([ipv6, ipv4], { deviceIdentifier: "" })).equals(2);
        });
    });

    it("skips the post-commission read when autoStateInitialize is false", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addUncommissionedPair();

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        const { passcode, discriminator } = device.state.commissioning;
        await MockTime.resolve(
            controller.peers.commission({
                passcode,
                discriminator,
                timeout: Seconds(90),
                autoSubscribe: false,
                autoStateInitialize: false,
            }),
            { macrotasks: true },
        );
        controllerCrypto.entropic = deviceCrypto.entropic = false;

        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;

        // Opting out leaves the node uninitialized: no post-commission read, so no cluster state and no endpoint
        // structure
        expect(peer1.maybeStateOf(BasicInformationBehavior)).equals(undefined);
        expect(peer1.parts.size).equals(0);
    });

    it("commissions with an explicit id and restores the peer under that id after restart", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice();

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        const { passcode, discriminator } = device.state.commissioning;
        await MockTime.resolve(
            controller.peers.commission({ id: "device", passcode, discriminator, timeout: Seconds(90) }),
            { macrotasks: true },
        );

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(device.state.commissioning.commissioned).equals(true);
        expect(controller.peers.size).equals(1);
        expect([...controller.peers].map(n => n.id)).deep.equals(["device"]);
        expect(controller.peers.get("device")).not.undefined;

        // *** RESTART controller (models the two-process commission-then-toggle flow) ***
        await site.close();
        const controllerB = await site.addNode(undefined, { id: "controller1", index: 1 });

        expect(controllerB.peers.size).equals(1);
        expect([...controllerB.peers].map(n => n.id)).deep.equals(["device"]);
        expect(controllerB.peers.get("device")).not.undefined;
    });

    it("assigns an unused node ID when commissioning after a restart with existing peers", async () => {
        await using site = new MockSite();

        // Commission a first device, which receives node ID 1
        const { controller } = await site.addCommissionedPair();
        expect(controller.peers.size).equals(1);
        expect([...controller.peers][0].state.commissioning.peerAddress?.nodeId).equals(NodeId(1));

        // *** RESTART controller ***
        await site.close();
        const controllerB = await site.addNode(undefined, { id: "controller1", index: 1 });
        expect(controllerB.peers.size).equals(1);

        // Commission a second device without an explicit node ID.  The allocator must skip the restored
        // peer's node ID rather than offer it and later reject it as already commissioned.
        const device2 = await site.addDevice();
        const controllerCrypto = controllerB.env.get(Crypto) as MockCrypto;
        const device2Crypto = device2.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = device2Crypto.entropic = true;

        const { passcode, discriminator } = device2.state.commissioning;
        await MockTime.resolve(controllerB.peers.commission({ passcode, discriminator, timeout: Seconds(90) }), {
            macrotasks: true,
        });
        controllerCrypto.entropic = device2Crypto.entropic = false;

        expect(controllerB.peers.size).equals(2);
        const nodeIds = [...controllerB.peers].map(n => n.state.commissioning.peerAddress?.nodeId);
        expect(nodeIds).contains(NodeId(1));
        expect(nodeIds).contains(NodeId(2));
    });

    it("rejects an explicit node ID already held by a restored peer after a restart", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const usedNodeId = [...controller.peers][0].peerAddress!.nodeId;

        // *** RESTART controller ***
        await site.close();
        const controllerB = await site.addNode(undefined, { id: "controller1", index: 1 });
        expect(controllerB.peers.size).equals(1);

        const device = await site.addDevice({ commissioning: { discriminator: 999, passcode: 22223333 } });

        const discovered = await MockTime.resolve(
            controllerB.peers.discover({ longDiscriminator: 999, timeout: Seconds(30) }),
            { macrotasks: true },
        );
        const candidate = discovered[0];
        expect(candidate).not.undefined;

        // Wrong passcode: the conflict must be reported before PASE, proving the restored peer's ID is seen as in use
        await MockTime.resolve(
            expect(candidate.commission({ passcode: 11112222, discriminator: 999, nodeId: usedNodeId })).rejectedWith(
                /already in use/i,
            ),
        );

        expect(device.state.commissioning.commissioned).equals(false);
    });

    it("rejects node-level commissioning without known addresses", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addUncommissionedPair();

        const { passcode, discriminator } = device.state.commissioning;
        const discovered = await MockTime.resolve(
            controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(30) }),
            { macrotasks: true },
        );
        const candidate = discovered[0];
        expect(candidate).not.undefined;

        await candidate.set({
            commissioning: {
                addresses: undefined,
            },
        });

        await MockTime.resolve(
            expect(candidate.commission({ passcode, discriminator })).rejectedWith("has not been located"),
        );
    });

    it("establishes a PASE session via discovery (PaseDiscovery)", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const wrongPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 20202021,
            },
        });
        const matchingPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 22223333,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const wrongDeviceCrypto = wrongPasscodeDevice.env.get(Crypto) as MockCrypto;
        const matchingDeviceCrypto = matchingPasscodeDevice.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = true;

        await controller.start();
        await controller.act(agent => agent.load(ControllerBehavior));

        // PaseDiscovery discovers both devices but only the one with matching passcode establishes PASE.
        const paseSession = await MockTime.resolve(
            controller.peers.pase({
                passcode: 22223333,
                longDiscriminator: 1234,
                timeout: Seconds(30),
            }),
            { macrotasks: true },
        );

        await paseSession.initiateForceClose({ cause: new Error("test cleanup") });

        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = false;

        expect(paseSession).not.undefined;
    });

    it("commissions the correct node with same-discriminator devices and mixed passcodes", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const wrongPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 20202021,
            },
        });
        const matchingPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 22223333,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const wrongDeviceCrypto = wrongPasscodeDevice.env.get(Crypto) as MockCrypto;
        const matchingDeviceCrypto = matchingPasscodeDevice.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = true;

        await controller.start();
        const commissioned = await MockTime.resolve(
            controller.peers.commission({
                passcode: 22223333,
                discriminator: 1234,
                timeout: Seconds(90),
            }),
            { macrotasks: true },
        );

        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = false;

        expect(commissioned).not.undefined;
        expect(wrongPasscodeDevice.state.commissioning.commissioned).equals(false);
        expect(matchingPasscodeDevice.state.commissioning.commissioned).equals(true);
        expect(controller.peers.size).at.least(1);
    });

    it("commissions same-discriminator devices with an explicit node ID without a peer-address conflict", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const wrongPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 20202021,
            },
        });
        const matchingPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 22223333,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const wrongDeviceCrypto = wrongPasscodeDevice.env.get(Crypto) as MockCrypto;
        const matchingDeviceCrypto = matchingPasscodeDevice.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = true;

        await controller.start();

        // A caller-supplied node ID is shared by every parallel candidate.  Allocation must happen only after a
        // candidate wins PASE, otherwise the losing candidate reserves the ID first and the winner fails with an
        // identity conflict before it can commission.
        const explicitNodeId = NodeId(88n);
        const commissioned = await MockTime.resolve(
            controller.peers.commission({
                passcode: 22223333,
                discriminator: 1234,
                nodeId: explicitNodeId,
                timeout: Seconds(90),
            }),
            { macrotasks: true },
        );

        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = false;

        expect(commissioned).not.undefined;
        expect(wrongPasscodeDevice.state.commissioning.commissioned).equals(false);
        expect(matchingPasscodeDevice.state.commissioning.commissioned).equals(true);
        expect(commissioned.state.commissioning.peerAddress?.nodeId).equals(explicitNodeId);
    });

    it("rejects commissioning with an explicit node ID that is already in use before establishing PASE", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const device = await site.addDevice({
            commissioning: {
                discriminator: 999,
                passcode: 22223333,
            },
        });

        // The node ID already assigned to the commissioned peer is reserved and must be refused.
        const usedNodeId = controller.peers.get("peer1")!.peerAddress!.nodeId;

        const discovered = await MockTime.resolve(
            controller.peers.discover({ longDiscriminator: 999, timeout: Seconds(30) }),
            { macrotasks: true },
        );
        const candidate = discovered[0];
        expect(candidate).not.undefined;

        // Use a wrong passcode: the conflict must be reported before PASE, so we expect "already in use"
        // rather than a PASE failure that would result if the check ran only at post-PASE allocation.
        await MockTime.resolve(
            expect(candidate.commission({ passcode: 11112222, discriminator: 999, nodeId: usedNodeId })).rejectedWith(
                /already in use/i,
            ),
        );

        expect(device.state.commissioning.commissioned).equals(false);
    });

    it("tells the scanners to forget a device it commissioned", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 22223333,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        await controller.act(agent => agent.load(ControllerBehavior));
        const fabricConfig = await controller.act(agent => agent.get(ControllerBehavior).fabricAuthorityConfig);
        const fabric = await controller.env.get(FabricAuthority).defaultFabric(fabricConfig);

        const scanner = new ForgetRecordingScanner();
        controller.env.get(ScannerSet).add(scanner);
        const commissioner = controller.env.get(ControllerCommissioner);

        const addresses = [{ ip: "abcd::2", port: 5540 }];
        await MockTime.resolve(commissioner.commission({ fabric, passcode: 22223333, addresses }), {
            macrotasks: true,
        });

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(device.state.commissioning.commissioned).equals(true);
        expect(scanner.forgotten).deep.equals([addresses]);
    });

    it("tells the scanners the identity of a device it discovered and commissioned", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addUncommissionedPair();

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        const scanner = new ForgetRecordingScanner();
        controller.env.get(ScannerSet).add(scanner);

        const { passcode, discriminator } = device.state.commissioning;
        const { vendorId, productId } = device.state.basicInformation;
        await MockTime.resolve(controller.peers.commission({ passcode, discriminator, timeout: Seconds(90) }), {
            macrotasks: true,
        });

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(scanner.identities).deep.equals([{ D: discriminator, VP: `${vendorId}+${productId}` }]);
    });

    it("leaves a device the scanners know when commissioning it fails", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 22223333,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        await controller.act(agent => agent.load(ControllerBehavior));
        const fabricConfig = await controller.act(agent => agent.get(ControllerBehavior).fabricAuthorityConfig);
        const fabric = await controller.env.get(FabricAuthority).defaultFabric(fabricConfig);

        const scanner = new ForgetRecordingScanner();
        controller.env.get(ScannerSet).add(scanner);
        const commissioner = controller.env.get(ControllerCommissioner);

        await MockTime.resolve(
            expect(
                commissioner.commission({
                    fabric,
                    passcode: 11112222,
                    addresses: [{ ip: "abcd::2", port: 5540 }],
                }),
            ).rejected,
            { macrotasks: true },
        );

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(device.state.commissioning.commissioned).equals(false);
        expect(scanner.forgotten).deep.equals([]);
    });

    it("leaves a device the scanners know when the commissioning steps fail", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice({ commissioning: { discriminator: 1234, passcode: 22223333 } });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        await controller.act(agent => agent.load(ControllerBehavior));
        const fabricConfig = await controller.act(agent => agent.get(ControllerBehavior).fabricAuthorityConfig);
        const fabric = await controller.env.get(FabricAuthority).defaultFabric(fabricConfig);

        const scanner = new ForgetRecordingScanner();
        controller.env.get(ScannerSet).add(scanner);
        const commissioner = controller.env.get(ControllerCommissioner);

        await MockTime.resolve(
            expect(
                commissioner.commission({
                    fabric,
                    passcode: 22223333,
                    addresses: [{ ip: "abcd::2", port: 5540 }],
                    commissioningFlowImpl: FailingCommissioningFlow,
                }),
            ).rejectedWith("Commissioning step failed"),
            { macrotasks: true },
        );

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(scanner.forgotten).deep.equals([]);
    });

    it("commissions a device and tells the other scanners when one scanner fails to forget it", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice({ commissioning: { discriminator: 1234, passcode: 22223333 } });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        await controller.act(agent => agent.load(ControllerBehavior));
        const fabricConfig = await controller.act(agent => agent.get(ControllerBehavior).fabricAuthorityConfig);
        const fabric = await controller.env.get(FabricAuthority).defaultFabric(fabricConfig);

        const scanners = controller.env.get(ScannerSet);
        scanners.add(new ForgetFailingScanner());
        const recording = new ForgetRecordingScanner();
        scanners.add(recording);
        const commissioner = controller.env.get(ControllerCommissioner);

        const addresses = [{ ip: "abcd::2", port: 5540 }];
        await MockTime.resolve(commissioner.commission({ fabric, passcode: 22223333, addresses }), {
            macrotasks: true,
        });

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        expect(device.state.commissioning.commissioned).equals(true);
        expect(recording.forgotten).deep.equals([addresses]);
    });

    it("commissions via known-address flow even when first address has invalid credentials", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const wrongPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 20202021,
            },
        });
        const matchingPasscodeDevice = await site.addDevice({
            commissioning: {
                discriminator: 1234,
                passcode: 22223333,
            },
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const wrongDeviceCrypto = wrongPasscodeDevice.env.get(Crypto) as MockCrypto;
        const matchingDeviceCrypto = matchingPasscodeDevice.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = true;

        await controller.start();
        await controller.act(agent => agent.load(ControllerBehavior));
        const fabricConfig = await controller.act(agent => agent.get(ControllerBehavior).fabricAuthorityConfig);
        const fabric = await controller.env.get(FabricAuthority).defaultFabric(fabricConfig);

        const commissioner = controller.env.get(ControllerCommissioner);
        await MockTime.resolve(
            commissioner.commission({
                fabric,
                passcode: 22223333,
                addresses: [
                    { ip: "abcd::2", port: 5540 },
                    { ip: "abcd::3", port: 5540 },
                ],
            }),
            { macrotasks: true },
        );

        controllerCrypto.entropic = wrongDeviceCrypto.entropic = matchingDeviceCrypto.entropic = false;

        expect(wrongPasscodeDevice.state.commissioning.commissioned).equals(false);
        expect(matchingPasscodeDevice.state.commissioning.commissioned).equals(true);
    });

    it("invokes, receives state updates and emits changed events", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peer1 = await subscribedPeer(controller, "peer1");

        const ep1 = peer1.parts.get("ep1")!;
        expect(ep1).not.undefined;

        const receivedUpdate = new Promise<boolean>(resolve => ep1.eventsOf(OnOffClient).onOff$Changed.on(resolve));

        // *** INVOCATION ***

        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());

        // *** UPDATE ***

        await MockTime.resolve(receivedUpdate);

        // *** Test another command also in the feature-set ***
        await MockTime.resolve(ep1.commandsOf(OnOffClient).offWithEffect({ effectIdentifier: 0, effectVariant: 0 }));
    });

    it("receives state updates after the controller restarts", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await subscribedPeer(controller, "peer1");

        await MockTime.resolve(controller.stop());
        await MockTime.resolve(controller.start());

        const peer1 = await subscribedPeer(controller, "peer1");
        const ep1 = peer1.parts.get("ep1")!;
        const receivedUpdate = new Promise<boolean>(resolve => ep1.eventsOf(OnOffClient).onOff$Changed.on(resolve));

        const toggledAt = MockTime.nowUs;
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());

        await MockTime.resolve(receivedUpdate);
        expect(MockTime.nowUs - toggledAt).lessThan(Seconds(10));
    });

    it("decommissions", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();

        expect(controller.peers.size).equals(1);
        expect(device.lifecycle.isCommissioned).is.true;

        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;
        const peerAddress = peer1.peerAddress!;
        expect(peerAddress).not.undefined;

        // *** DECOMMISSION ***

        await MockTime.resolve(controller.peers.get("peer1")!.decommission());

        expect(controller.peers.size).equals(0);
        expect(device.lifecycle.isCommissioned).is.false;

        expect(controller.env.get(PeerSet).has(peerAddress)).false;

        // *** RESTART controller ***

        // Close all nodes
        await site.close();

        // Recreate the controller
        const controllerB = await site.addNode(undefined, {
            id: controller.id,
            device: undefined,
            commissioning: { enabled: false },
            online: false,
        });

        // Verify that the decommissioned device was not recreated from cache after restart
        expect(controllerB.peers.size).equals(0);
        expect(controllerB.peers.get("peer1")).undefined;
    });

    it("removes a decommissioned peer whose server node starts closing during the decommission", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        let closing: Promise<void> | undefined;
        peer1.lifecycle.decommissioned.once(() => {
            closing = controller.close();
        });

        await MockTime.resolve(peer1.decommission(), { macrotasks: true });
        await MockTime.resolve(closing, { macrotasks: true });

        expect(closing).not.undefined;
        expect(device.lifecycle.isCommissioned).is.false;
        const controllerB = await site.addNode(undefined, {
            id: controller.id,
            device: undefined,
            commissioning: { enabled: false },
            online: false,
        });
        expect(controllerB.peers.size).equals(0);
    });

    it("closes the protocol peer on decommission", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;
        const address = peer1.peerAddress!;
        const protocolPeer = controller.env.get(PeerSet).get(address)!;
        const sessions = controller.env.get(SessionManager);
        expect(protocolPeer.lifetime.isClosed).false;
        expect(sessions.findResumptionRecordByAddress(address)).not.undefined;

        await MockTime.resolve(peer1.decommission());

        expect(protocolPeer.lifetime.isClosed).true;
        expect(sessions.findResumptionRecordByAddress(address)).undefined;
    });

    it("creates no store when it describes a deleted peer without an address", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        await MockTime.resolve(
            peer1.act(agent => {
                agent.commissioning.state.peerAddress = undefined;
            }),
        );

        await MockTime.resolve(peer1.delete());
        peer1.toString();

        expect(controller.env.get(ServerNodeStore).clientStores.knownIds).not.contains(peer1.id);
    });

    it("removes the protocol peer of a peer it deletes after the peer crashed", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const address = peer1.peerAddress!;
        const stores = controller.env.get(ServerNodeStore).clientStores;
        const storeForNode = stores.storeForNode.bind(stores);
        stores.storeForNode = () => {
            throw new ImplementationError("Store refused for test");
        };
        await expect(MockTime.resolve(peer1.erase())).rejected;
        stores.storeForNode = storeForNode;
        expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);

        await MockTime.resolve(peer1.delete());

        expect(controller.env.get(PeerSet).get(address)).undefined;
    });

    it("reads a peer's basic information through one shared state reference", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const address = controller.peers.get("peer1")!.peerAddress!;
        const protocolPeer = controller.env.get(PeerSet).get(address)!;

        const first = protocolPeer.basicInformation;
        expect(first).not.undefined;
        for (let i = 0; i < 10; i++) {
            expect(protocolPeer.basicInformation).equals(first);
        }
    });

    it("closes the protocol peer when the node's address is cleared", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;
        const address = peer1.peerAddress!;
        const protocolPeer = controller.env.get(PeerSet).get(address)!;

        const errors = await captureErrorsOf(async () => {
            await MockTime.resolve(
                peer1.act(agent => {
                    agent.commissioning.state.peerAddress = undefined;
                }),
            );

            // The peer is removed by an offline reaction that settles after the transaction
            const sessions = controller.env.get(SessionManager);
            for (let wait = 0; sessions.findResumptionRecordByAddress(address) !== undefined && wait < 50; wait++) {
                await MockTime.resolve(MockTime.sleep("peer removal", Millis(100)));
            }
        });

        expect(errors).deep.equals([]);
        expect(protocolPeer.lifetime.isClosed).true;
        expect(controller.env.get(PeerSet).has(protocolPeer)).false;
        expect(controller.env.get(SessionManager).findResumptionRecordByAddress(address)).undefined;
    });

    async function peerWithLightOn() {
        const site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(device.parts.get(1)!.setStateOf("onOff", { onOff: true }));
        for (let wait = 0; peer1.parts.get("ep1")?.maybeStateOf("onOff")?.onOff !== true && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("report pending", Millis(100)));
        }
        expect(peer1.parts.get("ep1")!.stateOf("onOff").onOff).equals(true);
        return { site, controller, device, peer1 };
    }

    it("refuses erase, delete and close of an endpoint of the peer", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const ep1 = peer1.parts.get("ep1")!;
        const changes = new Array<string>();
        ep1.lifecycle.changed.on(type => void changes.push(type));

        for (const verb of [() => ep1.erase(), () => ep1.delete(), () => ep1.close()]) {
            await expect(verb()).rejectedWith(ImplementationError, /mirrors the peer/);
        }

        expect(changes).deep.equals([]);
        expect(ep1.construction.status).equals(Lifecycle.Status.Active);
        expect(peer1.lifecycle.isOnline).equals(true);
    });

    it("rejects with the construction error and keeps no part when an added part fails to initialize", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        class FailingBehavior extends Behavior {
            static override readonly id = "failing";
            static override readonly early = true;

            override initialize() {
                throw new ImplementationError("Initialization refused for test");
            }
        }
        const FailingEndpoint = MutableEndpoint({ name: "Failing", deviceType: 1, deviceRevision: 1 }).with(
            FailingBehavior,
        );

        const error = await peer1.add(FailingEndpoint, { id: "failing", number: 9 }).then(
            () => undefined,
            (e: unknown) => e,
        );

        const messagesOf = (e: unknown): string[] => {
            if (!(e instanceof Error)) {
                return [String(e)];
            }
            const nested = e instanceof AggregateError ? e.errors : e.cause === undefined ? [] : [e.cause];
            return [e.message, ...nested.flatMap(messagesOf)];
        };
        expect(error).not.instanceOf(ImplementationError);
        expect(messagesOf(error)).contains("Initialization refused for test");

        expect([...peer1.parts].map(part => part.id)).deep.equals(["ep1"]);
    });

    it("rebuilds the endpoints of the peer as new instances after erase and keeps its settings", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const ep1 = peer1.parts.get("ep1")!;
        const address = peer1.state.commissioning.peerAddress;
        const { maxEventNumber } = peer1.state.network;
        expect(maxEventNumber).not.equals(EventNumber(0));
        let partsAtReset: number | undefined;
        peer1.lifecycle.reset.once(() => {
            partsAtReset = peer1.parts.size;
        });

        await MockTime.resolve(peer1.erase());

        expect(partsAtReset).equals(0);
        expect(ep1.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(peer1.state.network.maxEventNumber).equals(maxEventNumber);
        expect(peer1.isDisabled).equals(false);

        await subscribedPeer(controller, "peer1");

        expect(peer1.state.commissioning.peerAddress).deep.equals(address);
        expect(peer1.lifecycle.isOnline).equals(true);
        expect(peer1.parts.size).equals(1);
        const rebuilt = peer1.parts.get("ep1")!;
        expect(rebuilt).not.equals(ep1);
        expect(rebuilt.stateOf(OnOffClient).onOff).equals(true);
    });

    it("keeps only the commissioning, network and ICD state of the root and the settings after erase", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.stop());
        const icd = controller.env
            .get(StorageManager)
            .createContext("nodes")
            .createContext(peer1.id)
            .createContext("endpoints")
            .createContext("0")
            .createContext(IcdClient.id);
        await icd.set("key", "registration kept for test");
        await MockTime.resolve(peer1.disable());
        const storage = site.storageFor(controller.id);
        expect(storage[`nodes.${peer1.id}.cache`]).not.undefined;

        await MockTime.resolve(peer1.erase());

        const prefix = `nodes.${peer1.id}.`;
        const kept = storedKeysOf(site, controller, peer1).map(key => key.slice(prefix.length));
        expect(kept.sort()).deep.equals([
            "endpoints.0.commissioning",
            "endpoints.0.icd",
            "endpoints.0.network",
            "settings",
        ]);
        expect(storage[`nodes.${peer1.id}.endpoints.0.icd`]).deep.equals({ key: "registration kept for test" });
        expect(storage[`nodes.${peer1.id}.settings`]).deep.equals({ isDisabled: true });
    });

    it("rebuilds one endpoint after erase when the driver keeps listing emptied contexts", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const driver = controller.env.get(StorageManager).driver;
        const contexts = driver.contexts.bind(driver);
        const listed = new Map<string, Set<string>>();
        driver.contexts = async path => {
            const key = path.join(".");
            const names = listed.get(key) ?? new Set<string>();
            listed.set(key, names);
            for (const name of await contexts(path)) {
                names.add(name);
            }
            return [...names];
        };
        await driver.contexts(["nodes", peer1.id, "endpoints"]);
        const ep1 = peer1.parts.get("ep1");
        await MockTime.resolve(peer1.stop());

        const errors = await captureErrorsOf(async () => {
            await MockTime.resolve(peer1.erase());
            expect(peer1.parts.size).equals(0);
            const store = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
            expect([...store.endpointStores].map(endpointStore => endpointStore.number)).deep.equals([0]);

            await MockTime.resolve(peer1.start());
            await subscribedPeer(controller, "peer1");
        });

        expect(errors).deep.equals([]);
        expect(peer1.parts.size).equals(1);
        const rebuilt = peer1.parts.get("ep1")!;
        expect(rebuilt).not.equals(ep1);
        expect(peer1.env.get(ClientStructure).endpointFor(EndpointNumber(1))).equals(rebuilt);
        expect(rebuilt.stateOf(OnOffClient).onOff).equals(true);
    });

    it("uses an endpoint required while an erase resets the node for the endpoint the peer reports", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        let required: Endpoint | undefined;
        peer1.lifecycle.reset.once(() => {
            required = peer1.endpoints.require(1);
        });

        const errors = await captureErrorsOf(async () => {
            await MockTime.resolve(peer1.erase());
            await subscribedPeer(controller, "peer1");
        });

        expect(errors).deep.equals([]);
        expect(peer1.parts.size).equals(1);
        expect(peer1.env.get(ClientStructure).endpointFor(EndpointNumber(1))).equals(required);
        for (let wait = 0; required!.maybeStateOf("onOff")?.onOff !== true && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("report pending", Millis(100)));
        }
        expect(required!.stateOf(OnOffClient).onOff).equals(true);
    });

    it("emits seeded again once it read the structure of the peer after erase", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        expect(peer1.lifecycle.isSeeded).equals(true);
        let seededAtReset: boolean | undefined;
        peer1.lifecycle.reset.once(() => {
            seededAtReset = peer1.lifecycle.isSeeded;
        });
        let seeded = 0;
        peer1.lifecycle.seeded.on(() => void seeded++);

        await MockTime.resolve(peer1.erase());
        await subscribedPeer(controller, "peer1");
        for (let wait = 0; !peer1.lifecycle.isSeeded && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("structure read pending", Millis(100)));
        }

        expect(seededAtReset).equals(false);
        expect(peer1.lifecycle.isSeeded).equals(true);
        expect(seeded).equals(1);
    });

    it("keeps an offline peer offline and commissioned with only its root after erase", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const address = peer1.state.commissioning.peerAddress;
        await MockTime.resolve(peer1.disable());

        await MockTime.resolve(peer1.erase());

        expect(peer1.lifecycle.isOnline).equals(false);
        expect(peer1.lifecycle.isCommissioned).equals(true);
        expect(peer1.isDisabled).equals(true);
        expect(peer1.state.commissioning.peerAddress).deep.equals(address);
        expect(peer1.parts.size).equals(0);
        const store = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        expect([...store.endpointStores].map(endpointStore => endpointStore.number)).deep.equals([0]);
    });

    // Characterization: without a subscription only a read of the app brings the endpoints back
    it("reconnects without subscription after erase and rebuilds the endpoints on the next read", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.set({ network: { autoSubscribe: false } }));
        expect(peer1.lifecycle.isOnline).equals(true);

        await MockTime.resolve(peer1.erase());

        expect(peer1.lifecycle.isOnline).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).activeSubscription).undefined;
        expect(peer1.parts.size).equals(0);

        const reading = peer1.interaction.read(Read({ fabricFilter: true, attributes: [{}] }));
        await MockTime.resolve(
            (async () => {
                for await (const chunk of reading) {
                    for await (const _report of chunk);
                }
            })(),
        );

        expect(peer1.parts.size).equals(1);
        expect(peer1.parts.get("ep1")!.stateOf(OnOffClient).onOff).equals(true);
    });

    async function peerWithChildLightOn() {
        const site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                parts: [
                    { id: "aggregator", type: AggregatorEndpoint, parts: [{ id: "light", type: OnOffLightDevice }] },
                ],
            },
        });
        const peer1 = await subscribedPeer(controller, "peer1");
        const light = device.parts.get("aggregator")!.parts.get("light")!;
        await MockTime.resolve(light.setStateOf("onOff", { onOff: true }));
        const child = () => peer1.parts.get("ep1")?.parts.get("ep2");
        for (let wait = 0; child()?.maybeStateOf("onOff")?.onOff !== true && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("report pending", Millis(100)));
        }
        expect(child()!.stateOf(OnOffClient).onOff).equals(true);
        return { site, controller, device, light, peer1, part: peer1.parts.get("ep1")!, child: child()! };
    }

    it("lets a close of an endpoint join its delete by the structure while an erase of the node waits", async () => {
        const { site, controller, device, peer1, part } = await peerWithChildLightOn();
        await using _site = site;
        const store = controller.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        const eraseEndpointStore = store.eraseEndpointStore.bind(store);
        const gate = createPromise<void>();
        let reached = false;
        store.eraseEndpointStore = async number => {
            if (number === part.number) {
                reached = true;
                await gate.promise;
            }
            await eraseEndpointStore(number);
        };

        await MockTime.resolve(device.parts.get("aggregator")!.delete());
        for (let wait = 0; !reached && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("structure drop pending", Millis(100)));
        }
        expect(reached).equals(true);

        let partDestroyedAtErase: boolean | undefined;
        const erasing = peer1.erase().then(() => {
            partDestroyedAtErase = part.construction.status === Lifecycle.Status.Destroyed;
        });
        const closing = outcomeOf(part.close());
        await MockTime.resolve(MockTime.sleep("erase waits", Millis(100)));
        expect(partDestroyedAtErase).undefined;

        gate.resolver();
        await MockTime.resolve(erasing);

        expect(await closing).equals("ok");
        expect(partDestroyedAtErase).equals(true);
        expect(peer1.parts.size).equals(0);
    });

    it("rejects an erase once its close was requested with DestroyedDependencyError", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;

        const closing = peer1.close();

        const refusal = await peer1.erase().then(
            () => undefined,
            (e: unknown) => e,
        );
        await MockTime.resolve(closing);

        expect(refusal).instanceOf(DestroyedDependencyError);
    });

    it("crashes without reconnecting and rejects when the storage of an endpoint fails to erase", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const ep1 = peer1.parts.get("ep1")!;
        const store = controller.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        store.storeForEndpointNumber(EndpointNumber(1)).erase = async () => {
            throw new ImplementationError("Endpoint erase refused for test");
        };
        let goingOnline = 0;
        peer1.lifecycle.online.on(() => {
            goingOnline++;
        });

        const error = await MockTime.resolve(peer1.erase()).then(
            () => undefined,
            (e: unknown) => e,
        );
        await MockTime.resolve(MockTime.sleep("reconnect window", Millis(10_000)));

        const errors = aggregatedErrorsOf(error);
        expect(errors.some(e => e instanceof MatterAggregateError)).equals(false);
        expect(errors.map(e => (e instanceof Error ? e.message : String(e)))).deep.equals([
            "Endpoint erase refused for test",
        ]);
        expect(ep1.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(peer1.parts.size).equals(0);
        expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
        expect(peer1.lifecycle.isOnline).equals(false);
        expect(goingOnline).equals(0);
    });

    it("reports the failures of an endpoint and of the root at one level when an erase fails", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const store = controller.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        store.storeForEndpointNumber(EndpointNumber(1)).erase = async () => {
            throw new ImplementationError("Endpoint erase refused for test");
        };
        store.eraseCaches = async () => {
            throw new ImplementationError("Cache erase refused for test");
        };

        const error = await MockTime.resolve(peer1.erase()).then(
            () => undefined,
            (e: unknown) => e,
        );

        const errors = aggregatedErrorsOf(error);
        expect(errors.some(e => e instanceof MatterAggregateError)).equals(false);
        expect(errors.map(e => (e instanceof Error ? e.message : String(e)))).deep.equals([
            "Endpoint erase refused for test",
            "Cache erase refused for test",
        ]);
        expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
    });

    it("names the store of each storage failure when an erase fails", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const driver = controller.env.get(StorageManager).driver;
        const clearAll = driver.clearAll.bind(driver);
        const endpoints = `nodes.${peer1.id}.endpoints`;
        driver.clearAll = contexts => {
            const path = contexts.join(".");
            if (path === `${endpoints}.1` || path.startsWith(`${endpoints}.0.`) || path === `nodes.${peer1.id}.cache`) {
                throw new StorageError("Clear refused for test");
            }
            return clearAll(contexts);
        };

        const error = await MockTime.resolve(peer1.erase()).then(
            () => undefined,
            (e: unknown) => e,
        );
        driver.clearAll = clearAll;

        const errors = aggregatedErrorsOf(error);
        expect(errors.map(e => (e instanceof StorageError ? e.message : String(e)))).deep.equals([
            `Cannot erase storage:${endpoints}.1`,
            `Cannot erase the cache of storage:${endpoints}.0`,
            `Cannot erase the cache fabric filter of client-node-store#${peer1.id}`,
        ]);
        for (const e of errors) {
            expect(e instanceof Error ? e.cause : undefined).instanceOf(StorageError);
        }
    });

    it("reports a failed reconnect at one level with the other failures of an erase", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const peers = peer1.env.get(PeerSet);
        const get = peers.get.bind(peers);
        peer1.lifecycle.reset.on(() => {
            peers.get = () => undefined;
            throw new ImplementationError("Reset refused for test");
        });

        const error = await MockTime.resolve(peer1.erase()).then(
            () => undefined,
            (e: unknown) => e,
        );
        peers.get = get;

        const errors = aggregatedErrorsOf(error);
        expect(errors.some(e => e instanceof MatterAggregateError)).equals(false);
        const messages = errors.map(e => (e instanceof Error ? e.message : String(e)));
        expect(messages.length).equals(2);
        expect(messages[0]).equals("Reset refused for test");
        expect(messages[1]).match(/^Commissioned node .* has no peer .* installed$/);
    });

    it("deletes an endpoint the peer drops and the storage of it and its parts", async () => {
        const { site, controller, device, peer1, part, child } = await peerWithChildLightOn();
        await using _site = site;
        const endpoints = controller.env
            .get(StorageManager)
            .createContext("nodes")
            .createContext(peer1.id)
            .createContext("endpoints");
        expect(await endpoints.contexts()).contains("1");
        expect(await endpoints.contexts()).contains("2");

        await MockTime.resolve(device.parts.get("aggregator")!.delete());
        for (let wait = 0; part.construction.status !== Lifecycle.Status.Destroyed && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("structure drop pending", Millis(100)));
        }

        expect(part.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(child.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(await endpoints.contexts()).not.contains("1");
        expect(await endpoints.contexts()).not.contains("2");
    });

    /**
     * Report one attribute value of {@link peer} to its structure as a separate interaction would.
     */
    function reporterOf(peer: ClientNode) {
        const structure = clientStructureOf(peer);
        const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });
        const report = (endpointId: EndpointNumber, clusterId: ClusterId, attributeId: number, value: unknown) => {
            async function* result(): ReadResult {
                yield [
                    {
                        kind: "attr-value",
                        path: { endpointId, clusterId, attributeId: attributeId as AttributeId },
                        value,
                        version: 1000,
                        tlv: TlvAny,
                    },
                ];
            }
            return MockTime.resolve(
                (async () => {
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    for await (const _ of structure.mutate(request, result())) {
                    }
                })(),
                { macrotasks: true },
            );
        };
        return { structure, report };
    }

    /**
     * Hold the destruction of {@link endpoint} once it begins, until the returned release resolves.
     */
    function holdDestruction(endpoint: Endpoint) {
        const destroying = createPromise<void>();
        const released = createPromise<void>();
        const { construction } = endpoint;
        const close = construction.close.bind(construction);
        construction.close = async () => {
            destroying.resolver();
            await released.promise;
            await close();
        };
        return { destroying: destroying.promise, release: released.resolver };
    }

    function endpointStorageOf(controller: ServerNode, peer: ClientNode) {
        return controller.env
            .get(StorageManager)
            .createContext("nodes")
            .createContext(peer.id)
            .createContext("endpoints");
    }

    it("persists no data another interaction reports for an endpoint while the peer's drop deletes it", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { structure, report } = reporterOf(peer1);
        const endpoints = endpointStorageOf(controller, peer1);
        const ep1 = peer1.parts.get("ep1")!;
        const EP1 = EndpointNumber(1);
        const { destroying, release } = holdDestruction(ep1);

        const dropping = report(EndpointNumber(0), Descriptor.id, Descriptor.attributes.partsList.id, []);
        await MockTime.resolve(destroying);
        const resolvedWhileDestroying = structure.endpointFor(EP1);
        const reporting = report(EP1, OnOff.id, OnOff.attributes.onOff.id, false);
        await MockTime.resolve(Time.sleep("report reaches the endpoint", Seconds(1)), { macrotasks: true });
        release();
        await Promise.all([dropping, reporting]);
        await MockTime.resolve(Time.sleep("persist pending", Seconds(1)), { macrotasks: true });

        expect(resolvedWhileDestroying).equals(ep1);
        expect(ep1.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(structure.endpointFor(EP1)).undefined;
        expect(await endpoints.contexts()).not.contains("1");

        await report(EP1, OnOff.id, OnOff.attributes.onOff.id, true);
        expect(structure.endpointFor(EP1)).not.undefined.and.not.equals(ep1);
    });

    it("persists no data another interaction reports for a part while the peer's drop deletes its owner", async () => {
        const { site, controller, peer1, part, child } = await peerWithChildLightOn();
        await using _site = site;
        const { structure, report } = reporterOf(peer1);
        const endpoints = endpointStorageOf(controller, peer1);
        const EP2 = EndpointNumber(2);
        const { destroying, release } = holdDestruction(part);

        const dropping = report(EndpointNumber(0), Descriptor.id, Descriptor.attributes.partsList.id, []);
        await MockTime.resolve(destroying);
        const reporting = report(EP2, OnOff.id, OnOff.attributes.onOff.id, false);
        await MockTime.resolve(Time.sleep("report reaches the part", Seconds(1)), { macrotasks: true });
        release();
        await Promise.all([dropping, reporting]);
        await MockTime.resolve(Time.sleep("persist pending", Seconds(1)), { macrotasks: true });

        expect(child.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(structure.endpointFor(EP2)).undefined;
        expect(await endpoints.contexts()).not.contains("2");
        const nodeStore = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        expect([...nodeStore.endpointStores].map(store => store.number)).not.contains(EP2);

        await report(EP2, OnOff.id, OnOff.attributes.onOff.id, true);
        expect(structure.endpointFor(EP2)).not.undefined.and.not.equals(child);
    });

    it("reconnects after an erase while it has no session", async () => {
        const { site, device, peer1 } = await peerWithLightOn();
        await using _site = site;

        await MockTime.resolve(device.stop());
        for (let wait = 0; peer1.lifecycle.isOnline && wait < 100; wait++) {
            await MockTime.resolve(MockTime.sleep("session loss pending", Millis(100)));
        }
        expect(peer1.lifecycle.isOnline).equals(false);

        await MockTime.resolve(peer1.erase());
        await MockTime.resolve(device.start());
        for (let wait = 0; !peer1.lifecycle.isOnline && wait < 600; wait++) {
            await MockTime.resolve(MockTime.sleep("reconnect pending", Seconds(1)));
        }

        expect(peer1.lifecycle.isOnline).equals(true);
    });

    it("hands out a new store once it erases the cache of a peer", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const before = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);

        await MockTime.resolve(peer1.erase());

        expect(peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1)).not.equals(before);
        expect(() => before.storeForEndpoint(peer1)).throws(StoreClosedError);
    });

    it("erases the storage of a peer deleted after its restart following an erase failed", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const stores = controller.env.get(ServerNodeStore).clientStores;
        const storeForNode = stores.storeForNode.bind(stores);
        stores.storeForNode = () => {
            throw new ImplementationError("Store refused for test");
        };

        await expect(MockTime.resolve(peer1.erase())).rejected;
        stores.storeForNode = storeForNode;
        await MockTime.resolve(peer1.delete());

        const storage = site.storageFor(controller.id);
        expect(Object.keys(storage).filter(key => key.startsWith(`nodes.${peer1.id}.`))).deep.equals([]);
    });

    /**
     * Make the cache erase of {@link peer} fail inside the store, after the store ended, as a driver error does.
     */
    function failCacheWipe(peer: ClientNode) {
        const store = peer.env.get(ServerNodeStore).clientStores.storeForNode(peer);
        for (const endpointStore of store.endpointStores) {
            endpointStore.eraseCaches = async () => {
                throw new ImplementationError("Cache wipe refused for test");
            };
        }
    }

    const storedKeysOf = (site: MockSite, controller: ServerNode, peer: ClientNode) =>
        Object.keys(site.storageFor(controller.id)).filter(key => key.startsWith(`nodes.${peer.id}.`));

    it("erases the storage of a peer deleted after its cache wipe failed", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        failCacheWipe(peer1);

        await expect(MockTime.resolve(peer1.erase())).rejectedWith(MatterAggregateError);
        expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
        await MockTime.resolve(peer1.delete());

        expect(storedKeysOf(site, controller, peer1)).deep.equals([]);
    });

    it("persists disable() of a peer whose cache wipe failed", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        failCacheWipe(peer1);
        await expect(MockTime.resolve(peer1.erase())).rejectedWith(MatterAggregateError);

        await MockTime.resolve(peer1.disable());

        expect(site.storageFor(controller.id)[`nodes.${peer1.id}.settings`]).deep.equals({ isDisabled: true });
    });

    it("erases nothing of a new peer with the same ID when a removed peer is removed again", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.delete());
        const stores = controller.env.get(ServerNodeStore).clientStores;
        const later = stores.storeForNode(peer1.id);
        await later.construction.ready;
        await later.recordNodeDisabled(true);

        await MockTime.resolve(peer1.deleteDespiteServerTeardown());

        expect(stores.storeForNode(peer1.id)).equals(later);
        expect(site.storageFor(controller.id)[`nodes.${peer1.id}.settings`]).deep.equals({ isDisabled: true });
    });

    it("drops the cache of an offline peer and rejects on erase when its reset fails", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const address = peer1.state.commissioning.peerAddress;
        await MockTime.resolve(peer1.disable());
        peer1.lifecycle.reset.on(() => {
            throw new ImplementationError("Reset refused for test");
        });

        await expect(MockTime.resolve(peer1.erase())).rejectedWith(MatterAggregateError, /Error erasing/);

        expect(peer1.state.commissioning.peerAddress).deep.equals(address);

        const ep1Store = [...peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1).endpointStores].find(
            store => store.number === 1,
        );
        expect(ep1Store?.knownBehaviors.has("onOff") ?? false).equals(false);
        expect(peer1.construction.status).equals(Lifecycle.Status.Active);
    });

    it("runs an action called while the peer is erased once the erase is done", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const store = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        const eraseCaches = store.eraseCaches.bind(store);
        let acting: Promise<{ status?: Lifecycle.Status; error?: unknown }> | undefined;
        using _eraseCaches = removedOnDispose(store, "eraseCaches");
        store.eraseCaches = async () => {
            acting = Promise.resolve(peer1.act(() => peer1.construction.status)).then(
                status => ({ status }),
                (error: unknown) => ({ error }),
            );
            await eraseCaches();
        };

        await MockTime.resolve(peer1.erase());

        expect(await MockTime.resolve(acting!)).deep.equals({ status: Lifecycle.Status.Active });
        expect(peer1.construction.status).equals(Lifecycle.Status.Active);
    });

    it("finishes an erase whose new store failed to load on start() and keeps its commissioning", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const address = peer1.peerAddress!;
        const driver = controller.env.get(StorageManager).driver;
        const has = driver.has.bind(driver);
        const store = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        const eraseCaches = store.eraseCaches.bind(store);
        using _eraseCaches = removedOnDispose(store, "eraseCaches");
        store.eraseCaches = async () => {
            await eraseCaches();
            driver.has = () => {
                driver.has = has;
                throw new StorageError("Load refused for test");
            };
        };
        await expect(MockTime.resolve(peer1.erase())).rejectedWith(MatterAggregateError);
        expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);

        await MockTime.resolve(peer1.start(), { macrotasks: true });

        expect(peer1.lifecycle.isCommissioned).equals(true);
        expect(peer1.peerAddress).deep.equals(address);
        expect(peer1.lifecycle.isOnline).equals(true);
    });

    it("finds the peer by its address while it is erased, so forAddress() adds no second node", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const address = peer1.peerAddress!;
        const store = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        const eraseCaches = store.eraseCaches.bind(store);
        let found: ClientNode | undefined;
        let added: Promise<ClientNode> | undefined;
        using _eraseCaches = removedOnDispose(store, "eraseCaches");
        store.eraseCaches = async () => {
            found = controller.peers.get(address);
            added = controller.peers.forAddress(address);
            await eraseCaches();
        };

        await MockTime.resolve(peer1.erase());

        expect(found).equals(peer1);
        expect(await MockTime.resolve(added!)).equals(peer1);
        expect([...controller.peers].length).equals(1);
    });

    it("stays disabled when a disable() fails while the peer has no store", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const stores = peer1.env.get(ServerNodeStore).clientStores;
        using _storeOf = removedOnDispose(stores, "storeOf");
        stores.storeOf = () => undefined;

        await expect(MockTime.resolve(peer1.disable())).rejectedWith(StoreClosedError);

        expect(peer1.isDisabled).equals(true);
    });

    it("stays disabled when a disable() after a restart fails while the peer has no store", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await MockTime.resolve((await subscribedPeer(controller, "peer1")).disable(), { macrotasks: true });
        const { id } = controller;
        await MockTime.resolve(controller.close(), { macrotasks: true });
        const rebooted = await site.addNode(undefined, {
            id,
            device: undefined,
            commissioning: { enabled: false },
            online: false,
        });
        const peer1 = rebooted.peers.get("peer1")!;
        expect(peer1.isDisabled).equals(true);
        const stores = rebooted.env.get(ServerNodeStore).clientStores;
        using _storeOf = removedOnDispose(stores, "storeOf");
        stores.storeOf = () => undefined;

        await expect(MockTime.resolve(peer1.disable())).rejectedWith(StoreClosedError);

        expect(peer1.isDisabled).equals(true);
    });

    it("does not start its server node and so reverse a stop of the server node that is in progress", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.stop());

        const stopping = controller.stop();
        const starting = peer1.start();

        // The start may run before the server node goes offline or reject after it; either way the stop applies
        await MockTime.resolve(Promise.allSettled([stopping, starting]), { macrotasks: true });
        await stopping;
        expect(controller.lifecycle.intent.target).equals("offline");
        expect(controller.lifecycle.isOnline).equals(false);
    });

    it("rejects the start of a disabled peer at once while another call holds the peer", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const { blocking, release } = await blockMutexOf(peer1);

        let rejection: unknown;
        const starting = peer1.start().catch(e => {
            rejection = e;
        });
        await MockTime.yield();
        await MockTime.yield();

        expect(rejection).instanceOf(NodeDisabledError);
        release();
        await MockTime.resolve(blocking);
        await starting;
    });

    it("erases the storage of a closed peer once, so a later store with its ID survives a repeated removal", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { id } = peer1;
        await MockTime.resolve(peer1.close());
        await MockTime.resolve(peer1.deleteDespiteServerTeardown());
        const stores = controller.env.get(ServerNodeStore).clientStores;
        const later = stores.storeForNode(id);
        await later.construction.ready;
        await later.recordNodeDisabled(true);

        await MockTime.resolve(peer1.deleteDespiteServerTeardown());

        expect(stores.storeOf(id)).equals(later);
        expect(site.storageFor(controller)[`nodes.${id}.settings`]).deep.equals({ isDisabled: true });
    });

    it("does not take the close of its server node as the close of an endpoint of the peer", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const ep1 = peer1.parts.get("ep1")!;

        const closing = controller.close();

        expect(peer1.lifecycle.terminalCause).equals(controller);
        expect(ep1.lifecycle.terminalCause).equals(undefined);
        await MockTime.resolve(closing, { macrotasks: true });
    });

    it("rejects a decommission of a deleted peer with DestroyedDependencyError", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.delete());

        await expect(peer1.decommission()).rejectedWith(DestroyedDependencyError);
    });

    it("lists the failures of a delete and of its finish at one level", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const stores = controller.env.get(ServerNodeStore).clientStores;
        using _eraseStore = removedOnDispose(stores, "eraseStore");
        stores.eraseStore = async () => {
            throw new ImplementationError("Store erase refused for test");
        };
        const protocolPeer = controller.env.get(PeerSet).get(peer1.peerAddress!)!;
        using _delete = removedOnDispose(protocolPeer, "delete");
        protocolPeer.delete = async () => {
            throw new ImplementationError("Peer removal refused for test");
        };

        const error = await MockTime.resolve(peer1.delete()).then(
            () => undefined,
            (e: unknown) => e,
        );

        if (!(error instanceof MatterAggregateError)) {
            expect.fail(`Expected a MatterAggregateError, got ${error}`);
        }
        expect(error.errors.map(e => (e instanceof Error ? e.message : String(e)))).deep.equals([
            "Store erase refused for test",
            "Peer removal refused for test",
        ]);
    });

    it("stays offline after an erase when its start failed as its server node came online", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        const startup = NetworkClient.prototype.startup;
        NetworkClient.prototype.startup = async () => {
            throw new ImplementationError("Startup refused for test");
        };
        try {
            await MockTime.resolve(controller.start(), { macrotasks: true });
            await MockTime.resolve(
                peer1.lifecycle.mutex.hold("settle", async () => {}),
                { macrotasks: true },
            );
        } finally {
            NetworkClient.prototype.startup = startup;
        }
        expect(peer1.lifecycle.intent.target).equals("online");
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;

        await MockTime.resolve(peer1.erase(), { macrotasks: true });

        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("logs no warning when a peer fails to start because it closes as its server node goes online", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        const messages = new Array<{ level: LogLevel; text: string }>();
        const destination = LogDestination({
            name: "peers-start-test",
            level: LogLevel.DEBUG,
            write: (text, message) => {
                if (message.facility === "Peers") {
                    messages.push({ level: message.level, text });
                }
            },
        });
        Logger.destinations[destination.name] = destination;
        const startup = NetworkClient.prototype.startup;
        NetworkClient.prototype.startup = async () => {
            throw new DestroyedDependencyError(peer1.toString(), "is closing for test");
        };
        try {
            await MockTime.resolve(controller.start(), { macrotasks: true });
            await MockTime.resolve(
                peer1.lifecycle.mutex.hold("settle", async () => {}),
                { macrotasks: true },
            );
        } finally {
            NetworkClient.prototype.startup = startup;
            delete Logger.destinations[destination.name];
        }

        const reported = messages.filter(({ text }) => text.includes(`${peer1}`));
        expect(reported.map(({ level }) => level)).deep.equals([LogLevel.DEBUG]);
        expect(reported[0].text).contains("does not start");
    });

    it("finds a peer by its address while it closes, so forAddress() returns it instead of a second node", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const address = peer1.peerAddress!;
        const { blocking, release } = await blockMutexOf(peer1);
        const closing = peer1.close();

        const found = controller.peers.get(address);
        const added = await MockTime.resolve(controller.peers.forAddress(address));
        release();
        await MockTime.resolve(Promise.all([blocking, closing]));

        expect(found).equals(peer1);
        expect(added).equals(peer1);
        expect(controller.peers.get(address)).equals(undefined);
        await expect(peer1.disable()).rejectedWith(DestroyedDependencyError);
    });

    it("runs an action called while the peer is erased also when the erase fails", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        peer1.lifecycle.reset.on(() => {
            throw new ImplementationError("Reset refused for test");
        });
        const store = peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1);
        const eraseCaches = store.eraseCaches.bind(store);
        let acting: Promise<{ status?: Lifecycle.Status; error?: unknown }> | undefined;
        using _eraseCaches = removedOnDispose(store, "eraseCaches");
        store.eraseCaches = async () => {
            acting = Promise.resolve(peer1.act(() => peer1.construction.status)).then(
                status => ({ status }),
                (error: unknown) => ({ error }),
            );
            await eraseCaches();
        };

        await expect(MockTime.resolve(peer1.erase())).rejectedWith(MatterAggregateError);

        expect(await MockTime.resolve(acting!)).deep.equals({ status: Lifecycle.Status.Active });
    });

    it("stays down and offline when the erase cannot drop the cache of an online peer", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1).eraseCaches = async () => {
            throw new ImplementationError("Cache erase refused for test");
        };

        const error = await MockTime.resolve(peer1.erase()).then(
            () => undefined,
            (e: unknown) => e,
        );

        const messages = (e: unknown): string[] =>
            e instanceof MatterAggregateError
                ? e.errors.flatMap(messages)
                : [e instanceof Error ? e.message : String(e)];
        expect(messages(error)).deep.equals(["Cache erase refused for test"]);
        expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
        expect(peer1.lifecycle.isOnline).equals(false);
    });

    it("refuses to disable a closed peer", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.close());

        await expect(peer1.disable()).rejectedWith(DestroyedDependencyError, /cannot disable/);
    });

    const persistedDisabledOf = (peer: ClientNode) =>
        peer.env.get(ServerNodeStore).clientStores.storeForNode(peer).isNodeDisabled;

    const outcomeOf = (promise: Promise<void>) =>
        promise.then(
            () => "ok",
            (e: unknown) => e,
        );

    /**
     * Run {@link write} instead of each write of the disabled flag of {@link peer} until the returned interception is
     * restored or disposed.
     */
    function interceptDisabledWrites(
        peer: ClientNode,
        write: (isDisabled: boolean, recordNodeDisabled: (isDisabled: boolean) => Promise<void>) => Promise<void>,
    ) {
        const store = peer.env.get(ServerNodeStore).clientStores.storeForNode(peer);
        const recordNodeDisabled = store.recordNodeDisabled.bind(store);
        store.recordNodeDisabled = isDisabled => write(isDisabled, recordNodeDisabled);
        const restore = () => {
            store.recordNodeDisabled = recordNodeDisabled;
        };
        return { restore, [Symbol.dispose]: restore };
    }

    function failDisabledWrites(peer: ClientNode, count = Infinity) {
        const interception = interceptDisabledWrites(peer, async () => {
            if (--count <= 0) {
                interception.restore();
            }
            throw new ImplementationError("Disabled flag write refused for test");
        });
        return interception;
    }

    /**
     * Remove the replacement of the method {@link key} that a test installs on {@link target} once disposed, so the
     * prototype method applies again.
     */
    function removedOnDispose<T extends object>(target: T, key: keyof T & string) {
        return {
            [Symbol.dispose]: () => {
                Reflect.deleteProperty(target, key);
            },
        };
    }

    async function blockMutexOf(node: ClientNode | ServerNode) {
        const { promise: entered, resolver: enter } = createPromise<void>();
        const { promise: released, resolver: release } = createPromise<void>();
        const blocking = node.lifecycle.mutex.hold("blocking", async () => {
            enter();
            await released;
        });
        await entered;
        return { blocking, release };
    }

    it("rejects the start of a disabled peer with NodeDisabledError", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());

        await expect(MockTime.resolve(peer1.start())).rejectedWith(NodeDisabledError);

        expect(peer1.lifecycle.shouldBeOnline).equals(false);
    });

    async function uncommissionedPeerOfStoppedController() {
        const site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await MockTime.resolve(controller.stop());
        const peer = controller.peers.get("peer1")!;
        await peer.act(agent => {
            agent.commissioning.state.peerAddress = undefined;
        });
        expect(peer.lifecycle.isCommissioned).equals(false);
        return { site, controller, peer };
    }

    it("rejects the start of an uncommissioned peer without starting its server node", async () => {
        const { site, controller, peer } = await uncommissionedPeerOfStoppedController();
        await using _site = site;

        await expect(MockTime.resolve(peer.start())).rejectedWith(NodeUncommissionedError);

        expect(peer.lifecycle.shouldBeOnline).equals(false);
        expect(controller.lifecycle.isOnline).equals(false);
    });

    it("clears the disabled flag on enable() of an uncommissioned peer and rejects without starting its server node", async () => {
        const { site, controller, peer } = await uncommissionedPeerOfStoppedController();
        await using _site = site;
        await MockTime.resolve(peer.disable());

        await expect(MockTime.resolve(peer.enable())).rejectedWith(NodeUncommissionedError);

        expect(peer.isDisabled).equals(false);
        expect(persistedDisabledOf(peer)).equals(false);
        expect(controller.lifecycle.isOnline).equals(false);
    });

    it("rejects the start of a disabled peer without starting its server node", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });

        await expect(MockTime.resolve(peer1.start())).rejectedWith(NodeDisabledError);

        expect(controller.lifecycle.isOnline).equals(false);
    });

    // A peer restored from storage loads synchronously, so it knows it is disabled at once
    it("stays disabled when it loads again and refuses a start right after it loads", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const id = controller.id;
        await MockTime.resolve(controller.peers.get("peer1")!.disable());
        await MockTime.resolve(controller.close(), { macrotasks: true });

        const rebooted = await site.addNode(undefined, {
            id,
            device: undefined,
            commissioning: { enabled: false },
            online: false,
        });
        const peer = rebooted.peers.get("peer1")!;

        expect(peer.isDisabled).equals(true);
        await expect(MockTime.resolve(peer.start())).rejectedWith(NodeDisabledError);
        expect(persistedDisabledOf(peer)).equals(true);
    });

    it("brings a stopped peer that is not disabled online on enable()", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        await MockTime.resolve(peer1.stop());

        await MockTime.resolve(peer1.enable(), { macrotasks: true });

        expect(peer1.lifecycle.shouldBeOnline).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("reports whether it is disabled", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        expect(peer1.isDisabled).equals(false);

        await MockTime.resolve(peer1.disable());
        expect(peer1.isDisabled).equals(true);

        await MockTime.resolve(peer1.enable(), { macrotasks: true });
        expect(peer1.isDisabled).equals(false);
    });

    it("rejects the start of a disabled peer that closes as destroyed", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const closing = peer1.close();

        await expect(peer1.start()).rejectedWith(DestroyedDependencyError, /cannot start/);

        await MockTime.resolve(closing, { macrotasks: true });
    });

    it("rejects the start of a disabled peer whose server node closes as destroyed", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const closing = controller.close();

        await expect(peer1.start()).rejectedWith(DestroyedDependencyError, /cannot start/);

        await MockTime.resolve(closing, { macrotasks: true });
    });

    it("stays disabled after an enable() that fails before it applies, which a later enable() lifts", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        const start = controller.start.bind(controller);
        controller.start = async () => {
            throw new ImplementationError("Server start refused for test");
        };

        await expect(MockTime.resolve(peer1.enable())).rejectedWith(ImplementationError);
        expect(peer1.isDisabled).equals(true);
        expect(persistedDisabledOf(peer1)).equals(true);

        controller.start = start;
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        await MockTime.resolve(peer1.enable(), { macrotasks: true });

        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("ends enabled when an enable() fails before it applies while a later enable() waits", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        const start = controller.start.bind(controller);
        controller.start = async () => {
            controller.start = start;
            throw new ImplementationError("Server start refused for test");
        };

        const failing = peer1.enable();
        const enabling = peer1.enable();

        await expect(MockTime.resolve(failing)).rejectedWith(ImplementationError);
        await MockTime.resolve(enabling, { macrotasks: true });
        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("stays enabled after an enable() that fails once it cleared the persisted flag", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await peer1.act(agent => {
            agent.commissioning.state.peerAddress = undefined;
        });

        await expect(MockTime.resolve(peer1.enable())).rejectedWith(NodeUncommissionedError);

        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
    });

    it("rejects the start of a peer whose server node stays offline with ServerNodeOfflineError", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        const peer1 = controller.peers.get("peer1")!;
        using _start = removedOnDispose(controller, "start");
        controller.start = async () => {};

        await expect(MockTime.resolve(peer1.start())).rejectedWith(ServerNodeOfflineError);

        expect(peer1.lifecycle.shouldBeOnline).equals(false);
        expect(peer1.onlineBlocker?.error()).instanceOf(ServerNodeOfflineError);
    });

    it("refuses the start of a peer that is disabled and uncommissioned as disabled and keeps it disabled", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await peer1.act(agent => {
            agent.commissioning.state.peerAddress = undefined;
        });

        await expect(MockTime.resolve(peer1.start())).rejectedWith(NodeDisabledError);

        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.onlineBlocker?.error()).instanceOf(NodeDisabledError);
    });

    it("rejects enable() of a disabled peer that closes", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const closing = peer1.close();

        await expect(peer1.enable()).rejectedWith(DestroyedDependencyError, /cannot enable/);

        await MockTime.resolve(closing, { macrotasks: true });
    });

    // Characterization: disable() of a disabled peer changes nothing
    it("leaves a disabled peer unchanged when it is disabled again", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const writes = new Array<boolean>();
        using _writes = interceptDisabledWrites(peer1, async (isDisabled, recordDisabled) => {
            writes.push(isDisabled);
            await recordDisabled(isDisabled);
        });

        await MockTime.resolve(peer1.disable());

        expect(writes).deep.equals([true]);
        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("ends enabled and online when enable() follows a disable() that is writing its state", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        let enabling: Promise<unknown> | undefined;
        using writes = interceptDisabledWrites(peer1, async (isDisabled, recordDisabled) => {
            writes.restore();
            await recordDisabled(isDisabled);
            enabling = outcomeOf(peer1.enable());
        });

        await MockTime.resolve(peer1.disable(), { macrotasks: true });

        expect(await MockTime.resolve(enabling, { macrotasks: true })).equals("ok");
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("refuses a disable() that waits for the node mutex while the peer closes", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { blocking, release } = await blockMutexOf(peer1);

        const disabling = peer1.disable();
        const closing = peer1.close();
        release();

        await expect(MockTime.resolve(disabling, { macrotasks: true })).rejectedWith(
            DestroyedDependencyError,
            /cannot disable/,
        );
        expect(peer1.isDisabled).equals(false);
        await MockTime.resolve(Promise.all([blocking, closing]), { macrotasks: true });
    });

    it("persists the enable() intent when a later start() applies it after the enable() failed", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        const start = controller.start.bind(controller);
        controller.start = async () => {
            controller.start = start;
            throw new ImplementationError("Server start refused for test");
        };

        const failing = peer1.enable();
        const starting = peer1.start();

        await expect(MockTime.resolve(failing)).rejectedWith(ImplementationError);
        await MockTime.resolve(starting, { macrotasks: true });
        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("persists disable() when a stop() follows it while both wait for the node mutex", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { blocking, release } = await blockMutexOf(peer1);

        const disabling = peer1.disable();
        const stopping = peer1.stop();
        release();

        await MockTime.resolve(Promise.all([blocking, disabling, stopping]), { macrotasks: true });
        expect(peer1.isDisabled).equals(true);
        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("drops the disable() intent when the disable() fails and no other call waits", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        using _writes = failDisabledWrites(peer1, 1);

        await expect(MockTime.resolve(peer1.disable(), { macrotasks: true })).rejectedWith(
            ImplementationError,
            /refused for test/,
        );

        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
    });

    it("takes the peer offline when disable() fails to persist", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        using _writes = failDisabledWrites(peer1);

        await expect(MockTime.resolve(peer1.disable(), { macrotasks: true })).rejectedWith(
            ImplementationError,
            /refused for test/,
        );

        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.lifecycle.shouldBeOnline).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("ends enabled and online when a start() that follows an enable() fails to start its server node", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        await controller.set({ network: { autoStartCommissionedPeers: false } });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        const { promise: enabled, resolver: enableDone } = createPromise<void>();
        const start = controller.start.bind(controller);
        controller.start = async () => {
            controller.start = async () => {
                await enabled;
                throw new ImplementationError("Server start refused for test");
            };
            await start();
        };

        try {
            const enabling = outcomeOf(peer1.enable().finally(enableDone));
            const starting = outcomeOf(peer1.start());

            expect(await MockTime.resolve(enabling, { macrotasks: true })).equals("ok");
            expect(await MockTime.resolve(starting, { macrotasks: true })).instanceOf(ImplementationError);
        } finally {
            Reflect.deleteProperty(controller, "start");
        }
        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.lifecycle.shouldBeOnline).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("keeps the peer offline and disabled when enable() fails to persist", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        using _writes = failDisabledWrites(peer1, 1);

        await expect(MockTime.resolve(peer1.enable(), { macrotasks: true })).rejectedWith(
            ImplementationError,
            /refused for test/,
        );

        expect(peer1.isDisabled).equals(true);
        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("keeps a disabled peer offline when its server node starts for an enable() that fails to persist", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        using _writes = failDisabledWrites(peer1);

        await expect(MockTime.resolve(peer1.enable(), { macrotasks: true })).rejectedWith(
            ImplementationError,
            /refused for test/,
        );

        expect(controller.lifecycle.isOnline).equals(true);
        expect(peer1.isDisabled).equals(true);
        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.lifecycle.shouldBeOnline).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("persists enable() of an online peer whose persisted flag says disabled", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1).recordNodeDisabled(true);

        await MockTime.resolve(peer1.enable(), { macrotasks: true });

        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("persists disable() also when the peer fails to go offline", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        peer1.lifecycle.goingOffline.once(() => {
            throw new ImplementationError("Going offline refused for test");
        });

        await expect(MockTime.resolve(peer1.disable(), { macrotasks: true })).rejectedWith(MatterAggregateError);

        expect(peer1.isDisabled).equals(true);
        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("rejects a disable() and the stop() that follows it when both fail to persist, and takes the peer offline", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { blocking, release } = await blockMutexOf(peer1);
        using _writes = failDisabledWrites(peer1);

        const disabling = outcomeOf(peer1.disable());
        const stopping = outcomeOf(peer1.stop());
        release();

        expect(await MockTime.resolve(disabling, { macrotasks: true })).instanceOf(ImplementationError);
        expect(await MockTime.resolve(stopping, { macrotasks: true })).instanceOf(ImplementationError);
        await MockTime.resolve(blocking);

        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.lifecycle.shouldBeOnline).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("resolves a disable() that a later enable() reversed when the stop() after them fails to persist", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { blocking, release } = await blockMutexOf(peer1);
        using _writes = failDisabledWrites(peer1);

        const disabling = outcomeOf(peer1.disable());
        const enabling = outcomeOf(peer1.enable());
        const stopping = outcomeOf(peer1.stop());
        release();

        expect(await MockTime.resolve(disabling, { macrotasks: true })).equals("ok");
        expect(await MockTime.resolve(enabling, { macrotasks: true })).equals("ok");
        expect(await MockTime.resolve(stopping, { macrotasks: true })).instanceOf(ImplementationError);
        await MockTime.resolve(blocking);
        expect(peer1.isDisabled).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("ends enabled and online after enable(), disable() and enable() in a row", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(peer1.disable());
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;

        const enabling = outcomeOf(peer1.enable());
        const disabling = outcomeOf(peer1.disable());
        const enablingAgain = outcomeOf(peer1.enable());

        expect(
            await MockTime.resolve(Promise.all([enabling, disabling, enablingAgain]), { macrotasks: true }),
        ).deep.equals(["ok", "ok", "ok"]);

        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    describe("start() of a peer that crashed in an erase", () => {
        /**
         * Make the storage of endpoint 1 and the cache record of {@link peer} refuse to clear until the returned
         * function runs.
         */
        function refuseClear(controller: ServerNode, peer: ClientNode) {
            const driver = controller.env.get(StorageManager).driver;
            const clearAll = driver.clearAll.bind(driver);
            const endpoint = `nodes.${peer.id}.endpoints.1`;
            driver.clearAll = contexts => {
                const path = contexts.join(".");
                if (path === endpoint || path.startsWith(`${endpoint}.`) || path === `nodes.${peer.id}.cache`) {
                    throw new StorageError("Clear refused for test");
                }
                return clearAll(contexts);
            };
            return () => {
                driver.clearAll = clearAll;
            };
        }

        async function peerCrashedInErase() {
            const { site, controller, peer1 } = await peerWithLightOn();
            const allowClear = refuseClear(controller, peer1);
            const error = await MockTime.resolve(peer1.erase()).then(
                () => undefined,
                (e: unknown) => e,
            );
            expect(error).instanceOf(MatterAggregateError);
            expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
            return { site, controller, peer1, allowClear };
        }

        function storedEndpointsOf(site: MockSite, controller: ServerNode, peer: ClientNode) {
            const prefix = `nodes.${peer.id}.endpoints.`;
            return new Set(
                Object.keys(site.storageFor(controller))
                    .filter(key => key.startsWith(prefix))
                    .map(key => Number(key.slice(prefix.length).split(".")[0])),
            );
        }

        it("finishes the erase and reads the peer again", async () => {
            const { site, controller, peer1, allowClear } = await peerCrashedInErase();
            await using _site = site;
            allowClear();
            let seeded = 0;
            peer1.lifecycle.seeded.on(() => {
                seeded++;
            });

            await MockTime.resolve(peer1.start(), { macrotasks: true });
            await subscribedPeer(controller, "peer1");

            expect(peer1.construction.status).equals(Lifecycle.Status.Active);
            expect(peer1.lifecycle.isSeeded).equals(true);
            expect(seeded).equals(1);
            expect([...peer1.parts].map(part => part.number)).deep.equals([1]);
            expect(peer1.parts.get("ep1")!.stateOf("onOff").onOff).equals(true);
            expect([...peer1.stateOf(DescriptorClient).partsList]).deep.equals([1]);
            expect([...storedEndpointsOf(site, controller, peer1)].sort()).deep.equals([0, 1]);
        });

        it("rejects and stays crashed while the storage still fails", async () => {
            const { site, peer1, allowClear } = await peerCrashedInErase();
            await using _site = site;

            const error = await MockTime.resolve(peer1.start(), { macrotasks: true }).then(
                () => undefined,
                (e: unknown) => e,
            );
            allowClear();

            expect(aggregatedErrorsOf(error).some(e => e instanceof StorageError)).equals(true);
            expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
            expect(peer1.lifecycle.isOnline).equals(false);
        });

        /**
         * Hold the cache erase of {@link peer} until {@link release} is called, and count the cache erases.
         */
        function holdCacheErase(controller: ServerNode, peer: ClientNode) {
            const stores = controller.env.get(ServerNodeStore).clientStores;
            const eraseCaches = stores.eraseCaches.bind(stores);
            const gate = createPromise<void>();
            const entered = createPromise<void>();
            let erases = 0;
            stores.eraseCaches = async id => {
                if (id === peer.id) {
                    erases++;
                    entered.resolver();
                    await gate.promise;
                }
                await eraseCaches(id);
            };
            return {
                entered: entered.promise,
                release: () => gate.resolver(),
                get erases() {
                    return erases;
                },
            };
        }

        it("lets an act() during the recovery wait for it and a concurrent erase() join it", async () => {
            const { site, controller, peer1, allowClear } = await peerCrashedInErase();
            await using _site = site;
            allowClear();
            const held = holdCacheErase(controller, peer1);

            const starting = peer1.start();
            await MockTime.resolve(held.entered);
            const acting = outcomeOf(
                Promise.resolve(
                    peer1.act(agent => {
                        expect(agent.commissioning.state.peerAddress).not.undefined;
                    }),
                ),
            );
            const erasing = outcomeOf(peer1.erase());
            held.release();
            await MockTime.resolve(starting, { macrotasks: true });

            expect(await MockTime.resolve(acting)).equals("ok");
            expect(await MockTime.resolve(erasing)).equals("ok");
            expect(held.erases).equals(1);
            expect(peer1.construction.status).equals(Lifecycle.Status.Active);
        });

        it("rejects a start() whose turn comes while an erase waits, and lets that erase recover the node", async () => {
            const { site, peer1, allowClear } = await peerCrashedInErase();
            await using _site = site;
            allowClear();
            const gate = createPromise<void>();
            const blocking = peer1.lifecycle.mutex.hold("blocking for test", () => gate.promise);

            const starting = outcomeOf(peer1.start());
            await MockTime.macrotask;
            const erasing = outcomeOf(peer1.erase());
            gate.resolver();
            await blocking;

            expect(await MockTime.resolve(starting, { macrotasks: true })).instanceOf(Error);
            expect(await MockTime.resolve(erasing, { macrotasks: true })).equals("ok");
            expect(peer1.construction.status).equals(Lifecycle.Status.Active);
        });

        it("recovers on a restart of its server node", async () => {
            const { site, controller, peer1, allowClear } = await peerCrashedInErase();
            await using _site = site;
            allowClear();

            await MockTime.resolve(controller.stop(), { macrotasks: true });
            const warnings = await captureWarningsOf(() => MockTime.resolve(controller.start(), { macrotasks: true }));
            await subscribedPeer(controller, "peer1");

            expect(warnings.map(({ text }) => text).filter(text => text.includes("Error starting peer"))).deep.equals(
                [],
            );
            expect(peer1.construction.status).equals(Lifecycle.Status.Active);
            expect(peer1.lifecycle.isSeeded).equals(true);
        });
    });

    describe("of a crashed peer", () => {
        async function crashedPeer() {
            const { site, peer1 } = await peerWithLightOn();
            peer1.env.get(ServerNodeStore).clientStores.storeForNode(peer1).eraseCaches = async () => {
                throw new ImplementationError("Cache erase refused for test");
            };
            await expect(MockTime.resolve(peer1.erase())).rejectedWith(MatterAggregateError);
            expect(peer1.construction.status).equals(Lifecycle.Status.Crashed);
            return { site, peer1 };
        }

        it("disables it", async () => {
            const { site, peer1 } = await crashedPeer();
            await using _site = site;

            await MockTime.resolve(peer1.disable(), { macrotasks: true });

            expect(peer1.isDisabled).equals(true);
            expect(persistedDisabledOf(peer1)).equals(true);
        });

        it("stops it", async () => {
            const { site, peer1 } = await crashedPeer();
            await using _site = site;

            await MockTime.resolve(peer1.stop(), { macrotasks: true });

            expect(peer1.lifecycle.shouldBeOnline).equals(false);
        });

        it("enables it and finishes its erase", async () => {
            const { site, peer1 } = await crashedPeer();
            await using _site = site;
            await MockTime.resolve(peer1.disable(), { macrotasks: true });

            await MockTime.resolve(peer1.enable(), { macrotasks: true });

            expect(peer1.construction.status).equals(Lifecycle.Status.Active);
            expect(peer1.isDisabled).equals(false);
            expect(persistedDisabledOf(peer1)).equals(false);
            expect(peer1.lifecycle.shouldBeOnline).equals(true);
        });
    });

    it("adopts the disabled flag an earlier version stored in its network state once", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const id = controller.id;
        const legacyFlagOf = (node: ServerNode) =>
            node.env
                .get(ServerNodeStore)
                .storage.createContext("nodes")
                .createContext("peer1")
                .createContext("endpoints")
                .createContext("0")
                .createContext("network");
        await MockTime.resolve(controller.peers.get("peer1")!.stop());
        await legacyFlagOf(controller).set("isDisabled", true);
        await MockTime.resolve(controller.close(), { macrotasks: true });

        const rebooted = await site.addNode(undefined, {
            id,
            device: undefined,
            commissioning: { enabled: false },
            online: false,
        });
        const peer = rebooted.peers.get("peer1")!;

        expect(peer.isDisabled).equals(true);
        expect(await legacyFlagOf(rebooted).has("isDisabled")).equals(false);
        await expect(MockTime.resolve(peer.start())).rejectedWith(NodeDisabledError);
    });

    it("ends disabled when disable() is called while the peer initializes again after its erase", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        let disabling: Promise<void> | undefined;
        const disableWhenInactive = (status: Lifecycle.Status) => {
            if (status === Lifecycle.Status.Inactive) {
                peer1.construction.change.off(disableWhenInactive);
                disabling = peer1.disable();
            }
        };
        peer1.construction.change.on(disableWhenInactive);

        await MockTime.resolve(peer1.erase(), { macrotasks: true });
        await MockTime.resolve(disabling, { macrotasks: true });

        expect(disabling).not.undefined;
        expect(peer1.isDisabled).equals(true);
        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("applies its own disable() when an enable() follows while the disable() writes its state", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        let enabling: Promise<unknown> | undefined;
        const writes = new Array<boolean>();
        using _writes = interceptDisabledWrites(peer1, async (isDisabled, recordDisabled) => {
            writes.push(isDisabled);
            enabling ??= outcomeOf(peer1.enable());
            await recordDisabled(isDisabled);
        });

        await MockTime.resolve(peer1.disable(), { macrotasks: true });

        expect(await MockTime.resolve(enabling, { macrotasks: true })).equals("ok");
        expect(writes).deep.equals([true, false]);
        expect(peer1.isDisabled).equals(false);
        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("erases without error a peer whose server node closes while the peer initializes after its erase", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        let closing: Promise<void> | undefined;
        peer1.lifecycle.ready.once(() => {
            closing = controller.close();
        });

        const errors = await captureErrorsOf(() => MockTime.resolve(peer1.erase(), { macrotasks: true }));
        await MockTime.resolve(closing, { macrotasks: true });

        expect(errors).deep.equals([]);
        expect(peer1.construction.status).equals(Lifecycle.Status.Destroyed);
    });

    it("ends enabled and online when enable() follows a disable() that waits for the node mutex", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        const { blocking, release } = await blockMutexOf(peer1);

        const disabling = peer1.disable();
        const enabling = peer1.enable();
        release();
        await MockTime.resolve(Promise.all([blocking, disabling, enabling]), { macrotasks: true });

        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.lifecycle.shouldBeOnline).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("ends disabled and offline when disable() follows an enable() that waits for the node mutex", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const { blocking, release } = await blockMutexOf(peer1);

        const enabling = peer1.enable();
        const disabling = peer1.disable();
        release();
        await MockTime.resolve(Promise.all([blocking, enabling, disabling]), { macrotasks: true });

        expect(persistedDisabledOf(peer1)).equals(true);
        expect(peer1.lifecycle.shouldBeOnline).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("stays stopped when stop() follows an enable() that waits for the node mutex", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        await MockTime.resolve(peer1.disable());
        const { blocking, release } = await blockMutexOf(peer1);

        const enabling = peer1.enable();
        const stopping = peer1.stop();
        release();
        await MockTime.resolve(Promise.all([blocking, enabling, stopping]), { macrotasks: true });

        expect(persistedDisabledOf(peer1)).equals(false);
        expect(peer1.lifecycle.shouldBeOnline).equals(false);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("keeps the connection when start() follows a stop() that waits for the node mutex", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const runtime = peer1.behaviors.internalsOf(NetworkClient).runtime;
        expect(runtime).not.undefined;
        const { blocking, release } = await blockMutexOf(peer1);

        const stopping = peer1.stop();
        const starting = peer1.start();
        release();
        await MockTime.resolve(Promise.all([blocking, stopping, starting]), { macrotasks: true });

        expect(peer1.lifecycle.shouldBeOnline).equals(true);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).equals(runtime);
    });

    it("resolves a stop() that waits for the node mutex while the peer closes without applying it", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const { blocking, release } = await blockMutexOf(peer1);
        const writes = new Array<boolean>();
        using _writes = interceptDisabledWrites(peer1, async (isDisabled, recordNodeDisabled) => {
            writes.push(isDisabled);
            await recordNodeDisabled(isDisabled);
        });

        const stopping = outcomeOf(peer1.stop());
        const closing = peer1.close();
        release();

        expect(await MockTime.resolve(stopping, { macrotasks: true })).equals("ok");
        await MockTime.resolve(Promise.all([blocking, closing]), { macrotasks: true });
        expect(writes).deep.equals([]);
    });

    it("reports both errors when disable() fails to take the peer offline and to persist", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        peer1.lifecycle.goingOffline.once(() => {
            throw new ImplementationError("Going offline refused for test");
        });
        using _writes = failDisabledWrites(peer1);

        await expect(MockTime.resolve(peer1.disable(), { macrotasks: true })).rejectedWith(
            MatterAggregateError,
            /Error taking .* offline/,
        );
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("joins an erase in progress when its server node closes meanwhile", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;

        const erasing = outcomeOf(peer1.erase());
        const closing = controller.close();
        const erasingAgain = outcomeOf(peer1.erase());

        expect(await MockTime.resolve(erasingAgain, { macrotasks: true })).equals("ok");
        expect(await MockTime.resolve(erasing, { macrotasks: true })).equals("ok");
        await MockTime.resolve(closing, { macrotasks: true });
    });

    // Characterization: like start(), enable() of a node that is and should be online returns at once
    it("does nothing on enable() of an online peer that is not disabled", async () => {
        const { site, peer1 } = await peerWithLightOn();
        await using _site = site;
        const runtime = peer1.behaviors.internalsOf(NetworkClient).runtime;
        expect(runtime).not.undefined;
        const writes = new Array<boolean>();
        using _writes = interceptDisabledWrites(peer1, async (isDisabled, recordNodeDisabled) => {
            writes.push(isDisabled);
            await recordNodeDisabled(isDisabled);
        });

        await MockTime.resolve(peer1.enable(), { macrotasks: true });

        expect(writes).deep.equals([]);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).equals(runtime);
    });

    it("ends offline when a start() and a later enable() both fail before they apply", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        using _start = removedOnDispose(controller, "start");
        controller.start = async () => {
            throw new ImplementationError("Server start refused for test");
        };

        const starting = outcomeOf(peer1.start());
        const enabling = outcomeOf(peer1.enable());

        expect(await MockTime.resolve(starting)).instanceOf(ImplementationError);
        expect(await MockTime.resolve(enabling)).instanceOf(ImplementationError);
        expect(peer1.lifecycle.shouldBeOnline).equals(false);
    });

    it("ends offline when a start() fails before it applies and a later enable() is refused as the peer closes", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        await controller.set({ network: { autoStartCommissionedPeers: false } });
        const start = controller.start.bind(controller);
        controller.start = async () => {
            controller.start = start;
            throw new ImplementationError("Server start refused for test");
        };
        const { blocking, release } = await blockMutexOf(peer1);

        const starting = outcomeOf(peer1.start());
        const enabling = outcomeOf(peer1.enable());
        expect(await MockTime.resolve(starting)).instanceOf(ImplementationError);
        const closing = peer1.close();
        release();

        expect(await MockTime.resolve(enabling, { macrotasks: true })).instanceOf(DestroyedDependencyError);
        expect(peer1.lifecycle.intent.target).equals("offline");
        expect(peer1.isDisabled).equals(false);
        await MockTime.resolve(Promise.all([blocking, closing]), { macrotasks: true });
    });

    it("resolves a stop() that a later start() reverses while the start() waits for its server node", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        await controller.set({ network: { autoStartCommissionedPeers: false } });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        const { promise: serverMayStart, resolver: letServerStart } = createPromise<void>();
        const start = controller.start.bind(controller);
        controller.start = async () => {
            controller.start = start;
            await serverMayStart;
            await start();
        };
        const { blocking, release } = await blockMutexOf(peer1);

        const stopping = outcomeOf(peer1.stop());
        const starting = outcomeOf(peer1.start());
        release();

        expect(await MockTime.resolve(stopping, { macrotasks: true })).equals("ok");
        letServerStart();
        expect(await MockTime.resolve(starting, { macrotasks: true })).equals("ok");
        await MockTime.resolve(blocking);
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
    });

    it("does not restart a peer that is deleted while it is erased", async () => {
        const { site, controller, peer1 } = await peerWithLightOn();
        await using _site = site;
        const address = peer1.peerAddress!;
        await MockTime.resolve(peer1.disable());
        let deleting: Promise<void> | undefined;
        peer1.lifecycle.reset.on(() => {
            deleting ??= peer1.delete();
        });
        let restarted = false;
        peer1.lifecycle.ready.on(() => {
            restarted = true;
        });

        await MockTime.resolve(peer1.erase());
        await MockTime.resolve(deleting);

        expect(restarted).equals(false);
        expect(peer1.construction.status).equals(Lifecycle.Status.Destroyed);
        expect(controller.env.get(PeerSet).has(address)).false;
    });

    it("takes the other peers offline when one peer fails to go offline as its server node goes offline", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await commission(controller, await site.addDevice());
        await subscribedPeer(controller, "peer1");
        await subscribedPeer(controller, "peer2");
        const [first, last] = [...controller.peers];
        first.applyIntent = async () => {
            throw new ImplementationError("Peer teardown refused for test");
        };

        try {
            const warnings = await captureWarningsOf(() => MockTime.resolve(controller.stop(), { macrotasks: true }));

            expect(warnings.map(({ text }) => text).join("\n")).match(
                /Error taking peer .* offline.*refused for test/s,
            );
        } finally {
            Reflect.deleteProperty(first, "applyIntent");
        }
        expect(controller.lifecycle.isOnline).equals(false);
        expect(last.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("stays offline after its erase when its server node went offline meanwhile", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await commission(controller, await site.addDevice());
        await subscribedPeer(controller, "peer1");
        await subscribedPeer(controller, "peer2");

        // The server stops its peers one after another, so the last one is still online while the first stops
        const peers = [...controller.peers];
        expect(peers.length).equals(2);
        const [first, last] = peers;
        const { promise: offline, resolver: serverOffline } = createPromise<void>();
        const applyIntentOfFirst = first.applyIntent.bind(first);
        first.applyIntent = async () => {
            serverOffline();
            await Time.sleep("slow peer teardown", Seconds(1));
            await applyIntentOfFirst();
        };
        const store = last.env.get(ServerNodeStore).clientStores.storeForNode(last);
        const eraseCaches = store.eraseCaches.bind(store);
        store.eraseCaches = async () => {
            await offline;
            await eraseCaches();
        };

        let errors;
        try {
            errors = await captureErrorsOf(() =>
                MockTime.resolve(Promise.all([last.erase(), controller.stop()]), { macrotasks: true }),
            );
        } finally {
            Reflect.deleteProperty(first, "applyIntent");
            store.eraseCaches = eraseCaches;
        }

        expect(last.construction.status).equals(Lifecycle.Status.Active);
        expect(last.lifecycle.isOnline).equals(false);
        expect(errors).deep.equals([]);
    });

    it("rejects a start() that a stop() reversed with the error of the server node start it ran", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        controller.start = async () => {
            throw new ImplementationError("Server start refused for test");
        };

        try {
            const starting = outcomeOf(peer1.start());
            const stopping = outcomeOf(peer1.stop());

            expect(await MockTime.resolve(starting)).instanceOf(ImplementationError);
            expect(await MockTime.resolve(stopping)).equals("ok");
        } finally {
            Reflect.deleteProperty(controller, "start");
        }
        expect(peer1.lifecycle.intent.target).equals("offline");
        expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
    });

    it("brings two peers online that start in the same tick while the mutex of their server node is busy", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        await commission(controller, await site.addDevice());
        await subscribedPeer(controller, "peer1");
        await subscribedPeer(controller, "peer2");
        await MockTime.resolve(controller.stop(), { macrotasks: true });
        await controller.set({ network: { autoStartCommissionedPeers: false } });
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        const peers = [...controller.peers];
        expect(peers.length).equals(2);
        const { blocking, release } = await blockMutexOf(controller);

        const starting = Promise.all(peers.map(peer => outcomeOf(peer.start())));
        release();

        expect(await MockTime.resolve(starting, { macrotasks: true })).deep.equals(["ok", "ok"]);
        await MockTime.resolve(blocking);
        for (const peer of peers) {
            expect(peer.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
        }
    });

    it("lets its server node go offline without waiting for the peer to close", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        const { blocking, release } = await blockMutexOf(peer1);
        const closing = peer1.close();

        let stopped = false;
        const stopping = controller.stop().then(() => {
            stopped = true;
        });
        await MockTime.resolve(Time.sleep("server stop", Minutes(1)), { macrotasks: true });
        const stoppedWhilePeerWaits = stopped;
        release();
        await MockTime.resolve(Promise.all([blocking, closing, stopping]), { macrotasks: true });

        expect(stoppedWhilePeerWaits).equals(true);
    });

    describe("when its server node restarts", () => {
        async function restart(controller: ServerNode) {
            await MockTime.resolve(controller.stop(), { macrotasks: true });
            await MockTime.resolve(controller.start(), { macrotasks: true });
        }

        it("goes online again after a start() of its own without auto-start", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            await controller.set({ network: { autoStartCommissionedPeers: false } });
            await MockTime.resolve(peer1.stop(), { macrotasks: true });
            (controller.env.get(Crypto) as MockCrypto).entropic = true;
            await MockTime.resolve(peer1.start(), { macrotasks: true });

            await MockTime.resolve(controller.stop(), { macrotasks: true });
            expect(peer1.lifecycle.intent.target).equals("online");
            expect(peer1.lifecycle.connectionState).equals(NodeConnectionState.Disconnected);
            expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
            await MockTime.resolve(controller.start(), { macrotasks: true });

            expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
        });

        it("goes online with auto-start after a start() of its own that failed", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            await MockTime.resolve(controller.stop(), { macrotasks: true });
            controller.start = async () => {
                throw new ImplementationError("Server start refused for test");
            };
            try {
                await expect(MockTime.resolve(peer1.start(), { macrotasks: true })).rejectedWith(
                    ImplementationError,
                    /refused for test/,
                );
            } finally {
                Reflect.deleteProperty(controller, "start");
            }
            (controller.env.get(Crypto) as MockCrypto).entropic = true;

            await MockTime.resolve(controller.start(), { macrotasks: true });

            expect(peer1.lifecycle.intent.target).equals("online");
            expect(peer1.behaviors.internalsOf(NetworkClient).runtime).not.undefined;
        });

        it("stays offline after a stop() of its own with auto-start", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            await MockTime.resolve(peer1.stop(), { macrotasks: true });

            await restart(controller);

            expect(peer1.lifecycle.intent.target).equals("offline");
            expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
        });

        // Characterization
        it("stays offline while it is disabled", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            await MockTime.resolve(peer1.disable(), { macrotasks: true });

            await restart(controller);

            expect(peer1.isDisabled).equals(true);
            expect(peer1.lifecycle.connectionState).equals(NodeConnectionState.Disconnected);
            expect(peer1.behaviors.internalsOf(NetworkClient).runtime).undefined;
        });
    });

    describe("start", () => {
        async function stoppedControllerWithPeer(site: MockSite) {
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            await MockTime.resolve(controller.stop(), { macrotasks: true });
            return { controller, peer1 };
        }

        it("brings its server node online first", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await stoppedControllerWithPeer(site);

            await MockTime.resolve(peer1.start(), { macrotasks: true });

            expect(controller.lifecycle.isOnline).equals(true);
        });

        it("waits for a start of its server node in progress", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await stoppedControllerWithPeer(site);
            const startingController = controller.start();

            await MockTime.resolve(peer1.start(), { macrotasks: true });

            expect(controller.lifecycle.isOnline).equals(true);
            await MockTime.resolve(startingController, { macrotasks: true });
        });

        it("rejects the start of a closing peer without starting its server node", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await stoppedControllerWithPeer(site);
            const closing = peer1.close();

            await expect(peer1.start()).rejectedWith(DestroyedDependencyError);

            expect(controller.lifecycle.isOnline).equals(false);
            await MockTime.resolve(closing, { macrotasks: true });
        });

        it("rejects the start of a closed peer without starting its server node", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await stoppedControllerWithPeer(site);
            await MockTime.resolve(peer1.close(), { macrotasks: true });

            await expect(peer1.start()).rejectedWith(DestroyedDependencyError);

            expect(controller.lifecycle.isOnline).equals(false);
        });

        it("rejects the start of an online peer while its server node closes", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const closing = controller.close();

            await expect(peer1.start()).rejectedWith(DestroyedDependencyError);

            await MockTime.resolve(closing, { macrotasks: true });
        });

        it("stays offline after a stop that follows a start waiting for its server node", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await stoppedControllerWithPeer(site);
            await controller.set({ network: { autoStartCommissionedPeers: false } });

            (controller.env.get(Crypto) as MockCrypto).entropic = true;

            await MockTime.resolve(Promise.all([peer1.start(), peer1.stop()]), { macrotasks: true });
            await MockTime.resolve(Time.sleep("connect", Minutes(1)), { macrotasks: true });

            expect(controller.lifecycle.isOnline).equals(true);
            expect(peer1.lifecycle.shouldBeOnline).equals(false);
            expect(peer1.lifecycle.isOnline).equals(false);
        });

        it("does not warn when the controller closes while it starts its peers", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await stoppedControllerWithPeer(site);
            let closing: Promise<void> | undefined;
            const applyIntent = peer1.applyIntent.bind(peer1);
            peer1.applyIntent = () => {
                closing ??= controller.close();
                return applyIntent();
            };

            let warnings;
            try {
                warnings = await captureWarningsOf(async () => {
                    await MockTime.resolve(controller.start(), { macrotasks: true });
                    await MockTime.resolve(closing, { macrotasks: true });
                });
            } finally {
                Reflect.deleteProperty(peer1, "applyIntent");
            }

            expect(closing).not.undefined;
            expect(warnings).deep.equals([]);
        });
    });

    it("emits Destroying once on delete", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;
        let destroying = 0;
        peer1.lifecycle.changed.on((type, endpoint) => {
            if (type === "destroying" && endpoint === peer1) {
                destroying++;
            }
        });

        await MockTime.resolve(peer1.delete());

        expect(destroying).equals(1);
        expect(controller.env.get(ServerNodeStore).clientStores.knownIds).not.contains(peer1.id);
    });

    it("rejects delete after destroyed", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;

        await MockTime.resolve(peer1.decommission());

        await expect(MockTime.resolve(peer1.delete())).rejectedWith("is deleted");
    });

    it("writes attributes on commit", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();

        // *** WRITE ***

        const peer1 = controller.peers.get("peer1")!;
        const ep1Client = peer1.parts.get("ep1")!;
        await MockTime.resolve(
            ep1Client.act(agent => {
                agent.get(OnOffClient).state.onTime = 20;
                agent.get(IdentifyClient).state.identifyTime = 5;
            }),
        );

        // *** VALIDATE ***

        const ep1Server = device.parts.get(1) as Endpoint<OnOffLightDevice>;
        expect(ep1Server.state.onOff.onTime).equals(20);
        expect(ep1Server.state.identify.identifyTime).equals(5);
    });

    it("writes nullable attribute: null, 0 and 2", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;
        const ep1Client = peer1.parts.get("ep1")!;
        const ep1Server = device.parts.get(1) as Endpoint<OnOffLightDevice>;

        await MockTime.resolve(
            ep1Client.act(agent => {
                agent.get(OnOffClient).state.startUpOnOff = null;
            }),
        );
        expect(ep1Server.state.onOff.startUpOnOff).equals(null);

        await MockTime.resolve(
            ep1Client.act(agent => {
                agent.get(OnOffClient).state.startUpOnOff = OnOff.StartUpOnOff.Off;
            }),
        );
        expect(ep1Server.state.onOff.startUpOnOff).equals(OnOff.StartUpOnOff.Off);

        await MockTime.resolve(
            ep1Client.act(agent => {
                agent.get(OnOffClient).state.startUpOnOff = OnOff.StartUpOnOff.Toggle;
            }),
        );
        expect(ep1Server.state.onOff.startUpOnOff).equals(OnOff.StartUpOnOff.Toggle);
    });

    it("writes nullable attribute via setStateOf: null, 0 and 2", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;
        const ep1Client = peer1.parts.get("ep1")!;
        const ep1Server = device.parts.get(1) as Endpoint<OnOffLightDevice>;

        await MockTime.resolve(ep1Client.setStateOf("onOff", { startUpOnOff: null }));
        expect(ep1Server.state.onOff.startUpOnOff).equals(null);

        await MockTime.resolve(ep1Client.setStateOf("onOff", { startUpOnOff: OnOff.StartUpOnOff.Off }));
        expect(ep1Server.state.onOff.startUpOnOff).equals(OnOff.StartUpOnOff.Off);

        await MockTime.resolve(ep1Client.setStateOf("onOff", { startUpOnOff: OnOff.StartUpOnOff.Toggle }));
        expect(ep1Server.state.onOff.startUpOnOff).equals(OnOff.StartUpOnOff.Toggle);
    });

    describe("writes attribute whose constraint references a sibling attribute", () => {
        // currentSensitivityLevel has constraint "max supportedSensitivityLevels - 1"; with
        // supportedSensitivityLevels = 3, value 2 must be accepted via every client commit path.

        const BscWithSensLevel = BooleanStateConfigurationServer.with("SensitivityLevel").set({
            supportedSensitivityLevels: 3,
            currentSensitivityLevel: 0,
            defaultSensitivityLevel: 0,
        });
        const ContactSensorWithSensLevel = ContactSensorDevice.with(BscWithSensLevel);

        async function setup() {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: ContactSensorWithSensLevel,
                },
            });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;
            const ep1Server = device.parts.get(1)!;

            return { site, ep1Client, ep1Server };
        }

        it("via agent.state assignment", async () => {
            const { site, ep1Client, ep1Server } = await setup();
            await using _site = site;

            await MockTime.resolve(
                ep1Client.act(agent => {
                    agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel = 2;
                }),
            );

            expect(ep1Server.stateOf(BscWithSensLevel).currentSensitivityLevel).equals(2);
        });

        it("via setStateOf", async () => {
            const { site, ep1Client, ep1Server } = await setup();
            await using _site = site;

            await MockTime.resolve(
                ep1Client.setStateOf(BooleanStateConfigurationClient, { currentSensitivityLevel: 2 }),
            );

            expect(ep1Server.stateOf(BscWithSensLevel).currentSensitivityLevel).equals(2);
        });

        it("via endpoint.set", async () => {
            const { site, ep1Client, ep1Server } = await setup();
            await using _site = site;

            const typedClient = ep1Client as Endpoint<typeof ContactSensorWithSensLevel>;
            await MockTime.resolve(
                typedClient.set({
                    booleanStateConfiguration: { currentSensitivityLevel: 2 },
                }),
            );

            expect(ep1Server.stateOf(BscWithSensLevel).currentSensitivityLevel).equals(2);
        });
    });

    describe("writes TemperatureUnit to a peer without SupportedTemperatureUnits", () => {
        // A device modelled before the list existed does not report it, so the peer holds an empty list.  The device,
        // not the local model, decides which units it accepts; this device has the list, the peer's cache does not.

        it("reaches the device", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({
                device: { type: ServerNode.RootEndpoint.with(UnitLocalizationServer) },
            });
            const peer1 = await subscribedPeer(controller, "peer1");
            await seedPeerCache(
                peer1,
                peer1,
                UnitLocalizationClient,
                new Map([[UnitLocalization.attributes.supportedTemperatureUnits.id, []]]),
            );
            expect(peer1.stateOf(UnitLocalizationClient).supportedTemperatureUnits).deep.equals([]);

            await MockTime.resolve(
                peer1.setStateOf(UnitLocalizationClient, { temperatureUnit: UnitLocalization.TempUnit.Fahrenheit }),
            );

            expect(device.stateOf(UnitLocalizationServer).temperatureUnit).equals(UnitLocalization.TempUnit.Fahrenheit);
        });
    });

    class DecliningBsc extends BooleanStateConfigurationServer.with("SensitivityLevel") {
        override initialize() {
            super.initialize();
            this.reactTo(this.events.currentSensitivityLevel$Changing, () => {
                throw new StatusResponseError("currentSensitivityLevel write declined", Status.ConstraintError);
            });
        }
    }

    const DecliningBscWithLevels = DecliningBsc.set({
        supportedSensitivityLevels: 3,
        currentSensitivityLevel: 0,
        defaultSensitivityLevel: 0,
    });

    class DecliningIdentify extends IdentifyServer {
        override initialize() {
            super.initialize();
            this.reactTo(this.events.identifyTime$Changing, () => {
                throw new StatusResponseError("identifyTime write declined", Status.ResourceExhausted);
            });
        }
    }

    /**
     * Settles with the rejection of {@link promise}, or undefined.  The rejection is handled at once, so one that
     * arrives while the test still advances time is not reported as unhandled.
     */
    function rejectionOf(promise: unknown) {
        return Promise.resolve(promise).then(
            () => undefined,
            (error: unknown) => error ?? new InternalError("Promise rejected without a reason"),
        );
    }

    async function captureRejection(write: () => unknown) {
        let caught: unknown;
        try {
            await MockTime.resolve(Promise.resolve(write() as Promise<unknown>));
        } catch (e) {
            caught = e;
        }
        return caught;
    }

    describe("surfaces a server-side write rejection to the caller", () => {
        // A server-side $Changing listener throws StatusResponseError so the remote write returns a
        // failure status.  The client's setStateOf / agent.state / endpoint.set must reject with a
        // StatusResponseError carrying the device's code, not a generic transaction error.

        const DecliningContactSensor = ContactSensorDevice.with(DecliningBscWithLevels);

        async function setup() {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: DecliningContactSensor,
                },
            });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;
            const ep1Server = device.parts.get(1)!;

            return { site, ep1Client, ep1Server };
        }

        it("via agent.state assignment", async () => {
            const { site, ep1Client, ep1Server } = await setup();
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Client.act(agent => {
                    agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel = 1;
                }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.ConstraintError);
            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
        });

        it("via setStateOf", async () => {
            const { site, ep1Client, ep1Server } = await setup();
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Client.setStateOf(BooleanStateConfigurationClient, { currentSensitivityLevel: 1 }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.ConstraintError);
            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
        });

        it("via endpoint.set", async () => {
            const { site, ep1Client, ep1Server } = await setup();
            await using _site = site;

            const typedClient = ep1Client as Endpoint<typeof DecliningContactSensor>;
            const caught = await captureRejection(() =>
                typedClient.set({
                    booleanStateConfiguration: { currentSensitivityLevel: 1 },
                }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.ConstraintError);
            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
        });

        it("via local ServerNode set surfaces the listener's StatusResponseError", async () => {
            const { site, ep1Server } = await setup();
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Server.act(agent => {
                    agent.get(DecliningBsc).state.currentSensitivityLevel = 1;
                }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.ConstraintError);
            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
        });
    });

    describe("forwards a model-invalid write so the peer device adjudicates", () => {
        // A value the local model rejects on conformance/spec grounds (here an enum value not defined in the model) is
        // forwarded to the peer rather than rejected during local validation.  The device declines it via its own
        // validation, the rejection surfaces to the caller as the device's status, and the local cache keeps its value.

        it("device rejects the value and the local cache keeps its value", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;
            const ep1Server = device.parts.get(1) as Endpoint<OnOffLightDevice>;

            const before = ep1Server.state.onOff.startUpOnOff;

            const caught = await captureRejection(() =>
                ep1Client.setStateOf(OnOffClient, { startUpOnOff: 99 as OnOff.StartUpOnOff }),
            );

            // The rejection is the device's write-response status, not a local ValidateError, proving the value was
            // forwarded to the device rather than rejected during local validation (which would throw before any
            // exchange and never contact the device).
            expect(caught).instanceOf(ReceivedStatusResponseError);
            expect(caught).not.instanceOf(ValidateError);
            expect((caught as StatusResponseError).code).equals(Status.ConstraintError);

            expect(ep1Server.state.onOff.startUpOnOff).equals(before);
            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(before);
        });
    });

    describe("sends a write that breaks a model constraint to the device", () => {
        const BscWithLevels = BooleanStateConfigurationServer.with("SensitivityLevel").set({
            supportedSensitivityLevels: 3,
            currentSensitivityLevel: 0,
            defaultSensitivityLevel: 0,
        });
        const SensorWithLevels = ContactSensorDevice.with(BscWithLevels);

        async function setup() {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({
                device: { type: ServerNode.RootEndpoint, device: SensorWithLevels },
            });
            const peer1 = await subscribedPeer(controller, "peer1");
            return { site, peer1, device };
        }

        it("device rejects a value outside a range constraint and the local cache keeps its value", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;
            const ep1Client = peer1.parts.get("ep1")!;

            const caught = await captureRejection(() =>
                ep1Client.setStateOf(BooleanStateConfigurationClient, { currentSensitivityLevel: 5 }),
            );

            expect(caught).instanceOf(ReceivedStatusResponseError).property("code", Status.ConstraintError);
            expect(device.parts.get(1)!.stateOf(BscWithLevels).currentSensitivityLevel).equals(0);
            expect(ep1Client.stateOf(BooleanStateConfigurationClient).currentSensitivityLevel).equals(0);
        });

        it("device rejects a string beyond a length constraint and the local cache keeps its value", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;
            const before = peer1.stateOf(BasicInformationClient).nodeLabel;

            const caught = await captureRejection(() =>
                peer1.setStateOf(BasicInformationClient, { nodeLabel: "x".repeat(33) }),
            );

            expect(caught).instanceOf(ReceivedStatusResponseError).property("code", Status.ConstraintError);
            expect(device.stateOf(BasicInformationServer).nodeLabel).equals(before);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(before);
        });

        it("sends a direct assignment beyond a length constraint and the device rejects it", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;
            const before = peer1.stateOf(BasicInformationClient).nodeLabel;

            let writes = 0;
            const { interaction } = peer1;
            const write = interaction.write.bind(interaction);
            interaction.write = request => {
                writes++;
                return write(request);
            };

            const caught = await captureRejection(() =>
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = "x".repeat(33);
                }),
            );

            expect(caught).instanceOf(ReceivedStatusResponseError).property("code", Status.ConstraintError);
            expect(writes).equals(1);
            expect(device.stateOf(BasicInformationServer).nodeLabel).equals(before);
        });

        // Characterization: a value the wire type cannot hold never reaches the device
        it("refuses locally a value its wire datatype cannot encode", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;
            const ep1Client = peer1.parts.get("ep1")!;

            const caught = await captureRejection(() =>
                ep1Client.setStateOf(IdentifyClient, { identifyTime: 0x10000 }),
            );

            expect(caught).instanceOf(IntegerRangeError);
            expect(device.parts.get(1)!.stateOf(IdentifyServer).identifyTime).equals(0);
        });

        it("refuses locally a constraint violation on client-local CommissioningClient state", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            const caught = await captureRejection(() =>
                peer1.setStateOf(CommissioningClient, { advertisedIntervals: { idleInterval: Hours(2) } }),
            );

            expect(caught).instanceOf(ConstraintError);
        });
    });

    describe("aggregates multiple write rejections in one transaction", () => {
        // Two writes in a single transaction, declined on the server via $Changing listeners on
        // attributes from different clusters.  Verifies the caller's view:
        //  - one of two declined: WriteResult throws a single PathError → caller sees a
        //    StatusResponseError carrying that attribute's status code
        //  - both declined: WriteResult throws a MatterAggregateError carrying both PathErrors

        const PartialDeclineDevice = ContactSensorDevice.with(DecliningBscWithLevels);
        const FullDeclineDevice = ContactSensorDevice.with(DecliningBscWithLevels, DecliningIdentify);

        async function setup(deviceType: typeof PartialDeclineDevice | typeof FullDeclineDevice) {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: deviceType,
                },
            });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;
            const ep1Server = device.parts.get(1)!;

            return { site, ep1Client, ep1Server };
        }

        it("when one of two writes is declined, surfaces only that rejection", async () => {
            const { site, ep1Client, ep1Server } = await setup(PartialDeclineDevice);
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Client.act(agent => {
                    agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel = 1;
                    agent.get(IdentifyClient).state.identifyTime = 5;
                }),
            );

            expect(caught).instanceOf(ReceivedStatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.ConstraintError);

            // The accepted write committed on the server; the rejected one did not.
            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
            expect(ep1Server.stateOf(IdentifyServer).identifyTime).equals(5);
        });

        it("when both writes are declined, surfaces a MatterAggregateError with each per-attribute error", async () => {
            const { site, ep1Client, ep1Server } = await setup(FullDeclineDevice);
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Client.act(agent => {
                    agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel = 1;
                    agent.get(IdentifyClient).state.identifyTime = 5;
                }),
            );

            expect(caught).instanceOf(MatterAggregateError);
            const aggregate = caught as MatterAggregateError;
            expect(aggregate.errors).lengthOf(2);
            for (const inner of aggregate.errors) {
                expect(inner).instanceOf(ReceivedStatusResponseError);
            }
            const codes = (aggregate.errors as StatusResponseError[]).map(e => e.code);
            expect(codes).contains(Status.ConstraintError);
            expect(codes).contains(Status.ResourceExhausted);

            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
            expect(ep1Server.stateOf(IdentifyServer).identifyTime).equals(0);
        });
    });

    describe("keeps the local cache when a remote write is declined", () => {
        // After a declined remote write, the local cache must NOT take the value the user attempted to write, so the
        // client mirror stays consistent with the server.

        const PartialDeclineDevice = ContactSensorDevice.with(DecliningBscWithLevels);
        const FullDeclineDevice = ContactSensorDevice.with(DecliningBscWithLevels, DecliningIdentify);

        async function setup(deviceType: typeof PartialDeclineDevice | typeof FullDeclineDevice) {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: deviceType,
                },
            });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;
            const ep1Server = device.parts.get(1)!;

            return { site, ep1Client, ep1Server };
        }

        async function readClientCurrentSensitivityLevel(ep1Client: Endpoint) {
            let value: number | undefined;
            await ep1Client.act(agent => {
                value = agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel;
            });
            return value;
        }

        async function readClientIdentifyTime(ep1Client: Endpoint) {
            let value: number | undefined;
            await ep1Client.act(agent => {
                value = agent.get(IdentifyClient).state.identifyTime;
            });
            return value;
        }

        it("keeps the pre-write value when the only write is declined", async () => {
            const { site, ep1Client } = await setup(PartialDeclineDevice);
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Client.setStateOf(BooleanStateConfigurationClient, { currentSensitivityLevel: 1 }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect(await readClientCurrentSensitivityLevel(ep1Client)).equals(0);
        });

        it("applies only the accepted attribute when one of two writes is declined", async () => {
            const { site, ep1Client, ep1Server } = await setup(PartialDeclineDevice);
            await using _site = site;

            const identifyTimes = new Array<number>();
            ep1Client.eventsOf(IdentifyClient).identifyTime$Changed.on(value => {
                identifyTimes.push(value);
            });
            const sensitivityLevels = new Array<number>();
            ep1Client.eventsOf(BooleanStateConfigurationClient).currentSensitivityLevel$Changed.on(value => {
                sensitivityLevels.push(value);
            });

            const caught = await captureRejection(() =>
                ep1Client.act(agent => {
                    agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel = 1;
                    agent.get(IdentifyClient).state.identifyTime = 5;
                }),
            );

            expect(caught).instanceOf(StatusResponseError);
            // Declined: client and server both back at 0
            expect(await readClientCurrentSensitivityLevel(ep1Client)).equals(0);
            expect(ep1Server.stateOf(DecliningBscWithLevels).currentSensitivityLevel).equals(0);
            // Accepted: client and server both at 5
            expect(await readClientIdentifyTime(ep1Client)).equals(5);
            expect(ep1Server.stateOf(IdentifyServer).identifyTime).equals(5);
            expect(identifyTimes).deep.equals([5]);
            expect(sensitivityLevels).deep.equals([]);
        });

        it("keeps both attributes when both writes are declined", async () => {
            const { site, ep1Client } = await setup(FullDeclineDevice);
            await using _site = site;

            const caught = await captureRejection(() =>
                ep1Client.act(agent => {
                    agent.get(BooleanStateConfigurationClient).state.currentSensitivityLevel = 1;
                    agent.get(IdentifyClient).state.identifyTime = 5;
                }),
            );

            expect(caught).instanceOf(MatterAggregateError);
            expect(await readClientCurrentSensitivityLevel(ep1Client)).equals(0);
            expect(await readClientIdentifyTime(ep1Client)).equals(0);
        });
    });

    describe("sends writes the local cache would otherwise absorb", () => {
        // A write of an attribute that is neither writable nor non-volatile is still a request to change the peer.  It
        // must be adjudicated — by the device, or locally where the peer's cluster type cannot express it — instead of
        // becoming a local fiction the caller cannot distinguish from an accepted write.

        async function setup() {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            return { site, peer1, device };
        }

        it("declines a write of a read-only fixed attribute and leaves the cache intact", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            const observed = new Array<string>();
            peer1.eventsOf(BasicInformationClient).vendorName$Changed.on(value => {
                observed.push(value);
            });

            const caught = await captureRejection(() =>
                peer1.setStateOf(BasicInformationClient, { vendorName: "Overwritten Vendor" }),
            );

            expect(caught).instanceOf(ReceivedStatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(observed).deep.equals([]);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
            expect(device.stateOf(BasicInformationServer).vendorName).equals(originalVendorName);
        });

        it("declines a write of a global attribute locally and leaves the cache intact", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            const originalRevision = peer1.stateOf("basicInformation").clusterRevision;
            expect(originalRevision).a("number");
            expect(originalRevision).not.equals(0xffff);

            const caught = await captureRejection(() =>
                peer1.setStateOf("basicInformation", { clusterRevision: 0xffff }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect(caught).not.instanceOf(ReceivedStatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(peer1.stateOf("basicInformation").clusterRevision).equals(originalRevision);
        });

        it("declines a changes-omitted attribute, which no report would ever correct", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            // upTime carries quality C, so the peer never reports it in a subscription: a value absorbed locally would
            // stay wrong for the lifetime of the cache
            const caught = await captureRejection(() => peer1.setStateOf("generalDiagnostics", { upTime: 999999 }));

            expect(caught).instanceOf(StatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(peer1.stateOf("generalDiagnostics").upTime).not.equals(999999);
        });
    });

    describe("sends a write of the value the cache already holds", () => {
        // The cache may be stale, and only the device knows whether it accepts the write, so an unchanged value is
        // still a write request.  It is not a change, so it emits no change event.

        async function setup() {
            const site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            return { site, peer1, device };
        }

        /** Counts the Write Requests {@link peer} sends. */
        function countWrites(peer: ClientNode) {
            const counter = { count: 0 };
            const { interaction } = peer;
            const write = interaction.write.bind(interaction);
            interaction.write = request => {
                counter.count++;
                return write(request);
            };
            return counter;
        }

        it("writes a value twice and the device receives both writes", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            const writes = countWrites(peer1);
            const observed = new Array<string>();
            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on(value => {
                observed.push(value);
            });

            await MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: "Written Label" }));
            await MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: "Written Label" }));

            expect(writes.count).equals(2);
            expect(observed).deep.equals(["Written Label"]);
            expect(device.stateOf(BasicInformationServer).nodeLabel).equals("Written Label");
        });

        it("fails an unchanged write of a read-only attribute with the device's status", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            const observed = new Array<string>();
            peer1.eventsOf(BasicInformationClient).vendorName$Changed.on(value => {
                observed.push(value);
            });

            const caught = await captureRejection(() =>
                peer1.setStateOf(BasicInformationClient, { vendorName: originalVendorName }),
            );

            expect(caught).instanceOf(ReceivedStatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(observed).deep.equals([]);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
            expect(device.stateOf(BasicInformationServer).vendorName).equals(originalVendorName);
        });

        it("writes a list twice and the device receives both writes", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            const [admin] = peer1.stateOf(AccessControlClient).acl;
            const acl = [
                {
                    privilege: admin.privilege,
                    authMode: admin.authMode,
                    subjects: admin.subjects,
                    targets: null,
                    fabricIndex: admin.fabricIndex,
                },
                {
                    privilege: AccessControl.AccessControlEntryPrivilege.View,
                    authMode: AccessControl.AccessControlEntryAuthMode.Case,
                    subjects: [NodeId(BigInt(0x58))],
                    targets: null,
                    fabricIndex: admin.fabricIndex,
                },
            ];

            const writes = countWrites(peer1);
            await MockTime.resolve(peer1.setStateOf(AccessControlClient, { acl }));
            expect(writes.count).equals(1);
            const written = peer1.stateOf(AccessControlClient).acl;

            await MockTime.resolve(peer1.setStateOf(AccessControlClient, { acl }));
            expect(writes.count).equals(2);
            expect(peer1.stateOf(AccessControlClient).acl).deep.equals(written);
        });

        // Characterization: guards that a value outside its wire type stays a local refusal and sends nothing
        it("does not send an assignment refused locally", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            const writes = countWrites(peer1);
            let refusal: unknown;
            await MockTime.resolve(
                peer1.parts.get("ep1")!.act(agent => {
                    try {
                        agent.get(IdentifyClient).state.identifyTime = 0x10000;
                    } catch (e) {
                        refusal = e;
                    }
                }),
            );

            expect(refusal).instanceOf(IntegerRangeError);
            expect(writes.count).equals(0);
        });

        it("does not resend an assignment after its transaction rolled back", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            await MockTime.resolve(
                peer1.act(async agent => {
                    agent.get(BasicInformationClient).state.vendorName = originalVendorName;
                    await agent.context.transaction.rollback();
                    agent.get(BasicInformationClient).state.location = "DE";
                }),
            );

            expect(device.stateOf(BasicInformationServer).location).equals("DE");
        });

        it("does not resend an assignment after the device declined it", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            let declined: unknown;
            await MockTime.resolve(
                peer1.act(async agent => {
                    agent.get(BasicInformationClient).state.vendorName = "Overwritten Vendor";
                    try {
                        await agent.context.transaction.commit();
                    } catch (e) {
                        declined = e;
                    }
                    agent.get(BasicInformationClient).state.location = "DE";
                }),
            );

            expect((declined as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(device.stateOf(BasicInformationServer).location).equals("DE");
        });

        it("does not write back a value a report applies", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            const writes = countWrites(peer1);
            await seedPeerCache(
                peer1,
                peer1,
                BasicInformationClient,
                new Map([[BasicInformation.attributes.nodeLabel.id, "Reported Label"]]),
            );
            await MockTime.resolve(peer1.setStateOf(BasicInformationClient, { location: "XX" }));

            expect(writes.count).equals(1);
            expect(device.stateOf(BasicInformationServer).nodeLabel).not.equals("Reported Label");
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals("Reported Label");
        });
    });

    describe("applies an accepted write to the local cache", () => {
        // The peer's report is the authority for a mirror, but a report is not guaranteed to follow an accepted write
        // (a changes-omitted attribute never reports, and an unsubscribed peer reports nothing).  So an accepted write
        // is itself authoritative for the cache, and a declined one must leave no trace.
        //
        // The two accepted-write cases are characterization tests: startUpOnOff is writable, so it always reached the
        // wire.  Only the declined case discriminates.

        it("with an active subscription", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;

            await MockTime.resolve(ep1Client.setStateOf(OnOffClient, { startUpOnOff: OnOff.StartUpOnOff.Toggle }));

            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(OnOff.StartUpOnOff.Toggle);
            expect((device.parts.get(1) as Endpoint<OnOffLightDevice>).state.onOff.startUpOnOff).equals(
                OnOff.StartUpOnOff.Toggle,
            );
        });

        it("with no subscription to report the value back", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addUncommissionedPair();

            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            await controller.start();
            const { passcode, discriminator } = device.state.commissioning;
            await MockTime.resolve(
                controller.peers.commission({ passcode, discriminator, timeout: Seconds(90), autoSubscribe: false }),
                { macrotasks: true },
            );
            controllerCrypto.entropic = deviceCrypto.entropic = false;

            const peer1 = controller.peers.get("peer1")!;
            expect(peer1.stateOf(NetworkClient).autoSubscribe).equals(false);

            const ep1Client = peer1.parts.get("ep1")!;
            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(null);

            await MockTime.resolve(ep1Client.setStateOf(OnOffClient, { startUpOnOff: OnOff.StartUpOnOff.Toggle }), {
                macrotasks: true,
            });

            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(OnOff.StartUpOnOff.Toggle);
            expect((device.parts.get(1) as Endpoint<OnOffLightDevice>).state.onOff.startUpOnOff).equals(
                OnOff.StartUpOnOff.Toggle,
            );
        });

        it("and leaves alone a value the peer reported while the write was in flight", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();

            const peer1 = await subscribedPeer(controller, "peer1");
            const observed = new Array<string>();
            peer1.eventsOf(BasicInformationClient).vendorName$Changed.on(value => {
                observed.push(value);
            });

            // A report landing mid-transaction does not refresh the already-cloned reference, so afterwards our copy
            // of every untouched attribute diverges from canonical.  Only what this transaction wrote may go to the
            // peer: writing a stale read-only attribute back is declined, which would fail the caller's own accepted
            // write.
            const caught = await captureRejection(() =>
                MockTime.resolve(
                    peer1.act(async agent => {
                        agent.get(BasicInformationClient).state.nodeLabel = "Written Label";
                        await seedPeerCache(
                            peer1,
                            peer1,
                            BasicInformationClient,
                            new Map([[BasicInformation.attributes.vendorName.id, "Reported Vendor"]]),
                        );
                    }),
                ),
            );

            expect(caught).undefined;
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals("Written Label");
            expect(device.stateOf(BasicInformationServer).nodeLabel).equals("Written Label");
            // …and the report survives the commit rather than being reverted to the value our clone captured
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals("Reported Vendor");
            expect(observed).deep.equals(["Reported Vendor"]);
        });

        it("and keeps a same-value assignment the device accepted over a concurrent report", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();

            const peer1 = await subscribedPeer(controller, "peer1");
            const originalLabel = peer1.stateOf(BasicInformationClient).nodeLabel;
            const observed = new Array<string>();
            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on(value => {
                observed.push(value);
            });

            // The assignment reaches the device after the report, so the device ends up holding the assigned value and
            // the cache must too
            const caught = await captureRejection(() =>
                MockTime.resolve(
                    peer1.act(async agent => {
                        agent.get(BasicInformationClient).state.nodeLabel = originalLabel;
                        await seedPeerCache(
                            peer1,
                            peer1,
                            BasicInformationClient,
                            new Map([[BasicInformation.attributes.nodeLabel.id, "Reported Label"]]),
                        );
                    }),
                ),
            );

            expect(caught).undefined;
            expect(device.stateOf(BasicInformationServer).nodeLabel).equals(originalLabel);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(originalLabel);
            expect(observed).deep.equals(["Reported Label", originalLabel]);
        });

        it("and keeps a concurrent report when the device declines a same-value assignment", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const peer1 = await subscribedPeer(controller, "peer1");
            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            const observed = new Array<string>();
            peer1.eventsOf(BasicInformationClient).vendorName$Changed.on(value => {
                observed.push(value);
            });

            const caught = await captureRejection(() =>
                MockTime.resolve(
                    peer1.act(async agent => {
                        agent.get(BasicInformationClient).state.vendorName = originalVendorName;
                        await seedPeerCache(
                            peer1,
                            peer1,
                            BasicInformationClient,
                            new Map([[BasicInformation.attributes.vendorName.id, "Reported Vendor"]]),
                        );
                    }),
                ),
            );

            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals("Reported Vendor");
            expect(observed).deep.equals(["Reported Vendor"]);
        });

        it("keeps the old local value when the peer never answers", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;
            const before = ep1Client.stateOf(OnOffClient).startUpOnOff;

            await device.close();

            const caught = rejectionOf(ep1Client.setStateOf(OnOffClient, { startUpOnOff: OnOff.StartUpOnOff.Toggle }));
            for (let i = 0; i < 80; i++) {
                await MockTime.advance(Seconds(1));
                await MockTime.macrotask;
            }

            expect(await MockTime.resolve(caught)).not.undefined;
            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(before);
        });

        it("keeps the value when the peer reported it before the answer was lost", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1Client = peer1.parts.get("ep1")!;

            await device.close();

            const caught = rejectionOf(ep1Client.setStateOf(OnOffClient, { startUpOnOff: OnOff.StartUpOnOff.Toggle }));

            // Let the write reach the wire before the report lands, or the value is already canonical and there is
            // nothing left to send
            for (let i = 0; i < 3; i++) {
                await MockTime.advance(Millis(100));
                await MockTime.macrotask;
            }

            // The device applied the write and reported it; only the write response was lost.  A report carrying
            // the value we already hold is discarded as unchanged, so this is the sole record that it arrived.
            await seedPeerCache(
                peer1,
                ep1Client,
                OnOffClient,
                new Map([[OnOff.Complete.attributes.startUpOnOff.id, OnOff.StartUpOnOff.Toggle]]),
            );

            for (let i = 0; i < 80; i++) {
                await MockTime.advance(Seconds(1));
                await MockTime.macrotask;
            }

            expect(await MockTime.resolve(caught)).not.undefined;
            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(OnOff.StartUpOnOff.Toggle);
        });

        it("but not a declined one, with no subscription to repair the cache", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addUncommissionedPair();

            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            await controller.start();
            const { passcode, discriminator } = device.state.commissioning;
            await MockTime.resolve(
                controller.peers.commission({ passcode, discriminator, timeout: Seconds(90), autoSubscribe: false }),
                { macrotasks: true },
            );
            controllerCrypto.entropic = deviceCrypto.entropic = false;

            const peer1 = controller.peers.get("peer1")!;
            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;

            const caught = await captureRejection(() =>
                MockTime.resolve(peer1.setStateOf(BasicInformationClient, { vendorName: "Overwritten Vendor" }), {
                    macrotasks: true,
                }),
            );

            expect(caught).instanceOf(StatusResponseError);
            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
        });
    });

    describe("applies a write locally only once the device accepts it", () => {
        // A report the device sends after the local commit and before the write response is the device's own word
        // and outranks the response, whatever it says.  Without a subscription the injected reports are the only ones.

        const initialLabel = "Initial Label";
        const writtenLabel = "Written Label";
        const otherLabel = "Other Label";

        async function setup() {
            const site = new MockSite();
            const { controller, device } = await site.addUncommissionedPair();

            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            await controller.start();
            const { passcode, discriminator } = device.state.commissioning;
            await MockTime.resolve(
                controller.peers.commission({ passcode, discriminator, timeout: Seconds(90), autoSubscribe: false }),
                { macrotasks: true },
            );
            controllerCrypto.entropic = deviceCrypto.entropic = false;

            const peer1 = controller.peers.get("peer1")!;
            await MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: initialLabel }), {
                macrotasks: true,
            });
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(initialLabel);

            const transitions = new Array<[string, string]>();
            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on((value, oldValue) => {
                transitions.push([oldValue, value]);
            });

            return { site, controller, peer1, device, transitions };
        }

        /**
         * Writes {@link writtenLabel}; while the device processes the write, the controller receives {@link reports}
         * before the response.  The device declines the write when {@link decline} is set.
         */
        async function writeWithReports(reports: string[], decline: boolean) {
            const { site, peer1, device, transitions } = await setup();

            let inFlight: string | undefined;
            device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(async () => {
                inFlight = peer1.stateOf(BasicInformationClient).nodeLabel;
                for (const label of reports) {
                    await seedPeerCache(
                        peer1,
                        peer1,
                        BasicInformationClient,
                        new Map([[BasicInformation.attributes.nodeLabel.id, label]]),
                    );
                }
                if (decline) {
                    throw new StatusResponseError("nodeLabel write declined", Status.ConstraintError);
                }
            });

            const caught = await captureRejection(() =>
                MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                    macrotasks: true,
                }),
            );

            if (decline) {
                expect((caught as StatusResponseError).code).equals(Status.ConstraintError);
            } else {
                expect(caught).undefined;
            }
            expect(inFlight).equals(initialLabel);

            return { site, final: peer1.stateOf(BasicInformationClient).nodeLabel, transitions };
        }

        function cacheOf(peer: ClientNode) {
            const store = clientStructureOf(peer).storeForRemote(peer, BasicInformationClient);
            if (!(store instanceof DatasourceCache)) {
                expect.fail("BasicInformation is not cached in a DatasourceCache");
            }
            return store;
        }

        /** Every event is a real transition: it starts where the previous one ended and ends where the state is. */
        function expectRealTransitions(transitions: [string, string][], final: string) {
            let current = initialLabel;
            for (const [from, to] of transitions) {
                expect(from).equals(current);
                expect(to).not.equals(from);
                current = to;
            }
            expect(current).equals(final);
        }

        it("accepted, with no report", async () => {
            const { site, final, transitions } = await writeWithReports([], false);
            await using _site = site;

            expect(final).equals(writtenLabel);
            expect(transitions).deep.equals([[initialLabel, writtenLabel]]);
        });

        it("declined, with no report", async () => {
            const { site, final, transitions } = await writeWithReports([], true);
            await using _site = site;

            expect(final).equals(initialLabel);
            expect(transitions).deep.equals([]);
        });

        for (const decline of [false, true]) {
            const outcome = decline ? "declined" : "accepted";
            for (const [name, reported] of [
                ["the initial value", initialLabel],
                ["the written value", writtenLabel],
                ["another value", otherLabel],
            ]) {
                it(`${outcome}, reported ${name} in flight`, async () => {
                    const { site, final, transitions } = await writeWithReports([reported], decline);
                    await using _site = site;

                    expect(final).equals(reported);
                    expectRealTransitions(transitions, final);
                });
            }
        }

        for (const reports of [[otherLabel], [writtenLabel, otherLabel]]) {
            it(`accepted, another controller's write wins with ${reports.length} report(s)`, async () => {
                const { site, final, transitions } = await writeWithReports(reports, false);
                await using _site = site;

                expect(final).equals(otherLabel);
                expectRealTransitions(transitions, final);
            });
        }

        it("shows the transaction its own assignment and everyone else the old value until the device accepts", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            let inFlight: string | undefined;
            device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(() => {
                inFlight = peer1.stateOf(BasicInformationClient).nodeLabel;
            });

            let ownRead: string | undefined;
            await MockTime.resolve(
                peer1.act(agent => {
                    const state = agent.get(BasicInformationClient).state;
                    state.nodeLabel = writtenLabel;
                    ownRead = state.nodeLabel;
                }),
                { macrotasks: true },
            );

            expect(ownRead).equals(writtenLabel);
            expect(inFlight).equals(initialLabel);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
        });

        it("holds the accepted value when the writing transaction's post-commit reads it", async () => {
            const { site, controller, peer1 } = await setup();
            await using _site = site;

            let seen: string | undefined;
            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on((_value, _oldValue, context) => {
                if (context) {
                    seen = peer1.agentFor(context).get(BasicInformationClient).state.nodeLabel;
                }
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(seen).equals(writtenLabel);
        });

        it("keeps a later write of the same transaction over an earlier one", async () => {
            const { site, controller, peer1, device, transitions } = await setup();
            await using _site = site;

            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on((_value, _oldValue, context) => {
                if (context) {
                    peer1.agentFor(context).get(BasicInformationClient).state.nodeLabel = otherLabel;
                }
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(device.stateOf(BasicInformationServer).nodeLabel).equals(otherLabel);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(otherLabel);
            expect(transitions).deep.equals([
                [initialLabel, writtenLabel],
                [writtenLabel, otherLabel],
            ]);
        });

        it("announces a report that lands before the accepted value is announced after it", async () => {
            const { site, controller, peer1, transitions } = await setup();
            await using _site = site;

            // Post-commit reaches this observer before the participant that announces the accepted value
            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on(async () => {
                await seedPeerCache(
                    peer1,
                    peer1,
                    BasicInformationClient,
                    new Map([[BasicInformation.attributes.nodeLabel.id, otherLabel]]),
                );
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(otherLabel);
            expect(transitions).deep.equals([
                [initialLabel, writtenLabel],
                [writtenLabel, otherLabel],
            ]);
        });

        it("announces accepted values when the transaction concludes, after its local changes", async () => {
            const { site, controller, peer1 } = await setup();
            await using _site = site;

            const log = new Array<string>();
            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on(value => {
                log.push(`client ${value}`);
            });
            controller.eventsOf(BasicInformationServer).location$Changed.on(value => {
                log.push(`controller ${value}`);
            });
            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on((value, _oldValue, context) => {
                log.push(`controller ${value}`);
                if (context) {
                    peer1.agentFor(context).get(BasicInformationClient).state.nodeLabel = otherLabel;
                    controller.agentFor(context).get(BasicInformationServer).state.location = "YY";
                }
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(log).deep.equals([
                "controller Trigger",
                "controller YY",
                `client ${writtenLabel}`,
                `client ${otherLabel}`,
            ]);
        });

        it("does not resend an earlier cycle's write in a cascaded cycle of the same transaction", async () => {
            const { site, controller, peer1, device } = await setup();
            await using _site = site;

            const received = new Array<string>();
            device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(value => {
                received.push(value);
            });
            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on((_value, _oldValue, context) => {
                if (context) {
                    peer1.agentFor(context).get(BasicInformationClient).state.location = "XX";
                }
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(received).deep.equals([writtenLabel]);
            expect(device.stateOf(BasicInformationServer).location).equals("XX");
        });

        it("holds the accepted value when the next transaction takes the lock", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            // Starts while the write is in flight and so waits for the writing transaction's lock
            let read: MaybePromise<string> | undefined;
            device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(() => {
                read ??= peer1.act(async agent => {
                    const basicInformation = agent.get(BasicInformationClient);
                    await agent.context.transaction.addResources(basicInformation);
                    await agent.context.transaction.begin();
                    return basicInformation.state.nodeLabel;
                });
            });

            await MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                macrotasks: true,
            });
            expect(await MockTime.resolve(Promise.resolve(read), { macrotasks: true })).equals(writtenLabel);
        });

        it("lets an observer of the accepted value write a datasource a cascaded cycle of the writer held", async () => {
            const { site, controller, peer1 } = await setup();
            await using _site = site;

            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on((_value, _oldValue, context) => {
                if (context) {
                    controller.agentFor(context).get(BasicInformationServer).state.location = "YY";
                }
            });
            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on(async () => {
                await controller.setStateOf(BasicInformationServer, { location: "ZZ" });
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(controller.stateOf(BasicInformationServer).location).equals("ZZ");
        });

        it("rolls back a local change of the same transaction when the device declines the write", async () => {
            const { site, controller, peer1 } = await setup();
            await using _site = site;

            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            const originalLabel = controller.stateOf(BasicInformationServer).nodeLabel;

            const caught = await captureRejection(() =>
                MockTime.resolve(
                    peer1.act(agent => {
                        agent.get(BasicInformationClient).state.vendorName = "Overwritten Vendor";
                        controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                    }),
                    { macrotasks: true },
                ),
            );

            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
            expect(controller.stateOf(BasicInformationServer).nodeLabel).equals(originalLabel);
        });

        it("settles the accepted attributes of a partly declined write and rolls back the rest", async () => {
            const { site, controller, peer1, device, transitions } = await setup();
            await using _site = site;

            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            const originalControllerLabel = controller.stateOf(BasicInformationServer).nodeLabel;
            const locations = new Array<string>();
            peer1.eventsOf(BasicInformationClient).location$Changed.on(value => {
                locations.push(value);
            });

            // The device reports a location while it processes the write, so the written location loses
            device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(async () => {
                await seedPeerCache(
                    peer1,
                    peer1,
                    BasicInformationClient,
                    new Map([[BasicInformation.attributes.location.id, "RR"]]),
                );
            });

            const caught = await captureRejection(() =>
                MockTime.resolve(
                    peer1.act(agent => {
                        const state = agent.get(BasicInformationClient).state;
                        state.nodeLabel = writtenLabel;
                        state.vendorName = "Overwritten Vendor";
                        state.location = "XX";
                        controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                    }),
                    { macrotasks: true },
                ),
            );

            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
            expect(transitions).deep.equals([[initialLabel, writtenLabel]]);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
            expect(peer1.stateOf(BasicInformationClient).location).equals("RR");
            expect(locations).deep.equals(["RR"]);
            expect(device.stateOf(BasicInformationServer).location).equals("XX");
            expect(controller.stateOf(BasicInformationServer).nodeLabel).equals(originalControllerLabel);
        });

        it("sends only the last value of an attribute assigned twice", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            const received = new Array<string>();
            device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(value => {
                received.push(value);
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    const state = agent.get(BasicInformationClient).state;
                    state.nodeLabel = otherLabel;
                    state.nodeLabel = writtenLabel;
                }),
                { macrotasks: true },
            );

            expect(received).deep.equals([writtenLabel]);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
        });

        // There is no atomic commit across devices: each peer's write goes out in its own participant's phase one, and
        // all of them go out before any answer is known
        for (const declinedFirst of [false, true]) {
            it(`keeps what one peer accepted when another declines, ${declinedFirst ? "declining" : "accepting"} peer assigned first`, async () => {
                const { site, controller, peer1, device } = await setup();
                await using _site = site;

                const device2 = await site.addDevice({ commissioning: { discriminator: 999, passcode: 22223333 } });
                const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
                const device2Crypto = device2.env.get(Crypto) as MockCrypto;
                controllerCrypto.entropic = device2Crypto.entropic = true;
                await MockTime.resolve(
                    controller.peers.commission({
                        passcode: 22223333,
                        discriminator: 999,
                        timeout: Seconds(90),
                        autoSubscribe: false,
                    }),
                    { macrotasks: true },
                );
                controllerCrypto.entropic = device2Crypto.entropic = false;
                const peer2 = controller.peers.get("peer2")!;
                const originalVendorName = peer2.stateOf(BasicInformationClient).vendorName;

                const caught = await captureRejection(() =>
                    MockTime.resolve(
                        peer1.act(agent => {
                            const decline = () => {
                                peer2.agentFor(agent.context).get(BasicInformationClient).state.vendorName =
                                    "Overwritten Vendor";
                            };
                            if (declinedFirst) {
                                decline();
                            }
                            agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                            if (!declinedFirst) {
                                decline();
                            }
                        }),
                        { macrotasks: true },
                    ),
                );

                expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
                expect(device.stateOf(BasicInformationServer).nodeLabel).equals(writtenLabel);
                expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
                expect(peer2.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
            });
        }

        it("applies and announces an accepted value whose local persist failed", async () => {
            const { site, peer1, device, transitions } = await setup();
            await using _site = site;

            using _failing = failCachePersists(peer1);

            const warnings = await captureWarningsOf(() =>
                MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                    macrotasks: true,
                }),
            );

            expect(device.stateOf(BasicInformationServer).nodeLabel).equals(writtenLabel);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
            expect(transitions).deep.equals([[initialLabel, writtenLabel]]);
            expect(warnings.map(({ text }) => text).join("\n")).contains("persist failure");
        });

        it("applies a report whose local persist failed", async () => {
            const { site, peer1, transitions } = await setup();
            await using _site = site;

            using _failing = failCachePersists(peer1);

            const { persistFailure } = await seedPeerCache(
                peer1,
                peer1,
                BasicInformationClient,
                new Map([[BasicInformation.attributes.nodeLabel.id, otherLabel]]),
            );
            expect(persistFailure).instanceOf(Error);

            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(otherLabel);
            expect(transitions).deep.equals([[initialLabel, otherLabel]]);
        });

        it("lets a post-commit observer await a write of the same client cluster in another transaction", async () => {
            const { site, controller, peer1, transitions } = await setup();
            await using _site = site;

            controller.eventsOf(BasicInformationServer).nodeLabel$Changed.on(async () => {
                await peer1.setStateOf(BasicInformationClient, { nodeLabel: otherLabel });
            });

            await MockTime.resolve(
                peer1.act(agent => {
                    agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                    controller.agentFor(agent.context).get(BasicInformationServer).state.nodeLabel = "Trigger";
                }),
                { macrotasks: true },
            );

            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(otherLabel);
            expect(transitions).deep.equals([
                [initialLabel, writtenLabel],
                [writtenLabel, otherLabel],
            ]);
        });

        it("announces every cluster of a write when an observer of one throws", async () => {
            const { site, peer1, transitions } = await setup();
            await using _site = site;

            const ep1Client = peer1.parts.get("ep1")!;
            ep1Client.eventsOf(OnOffClient).startUpOnOff$Changed.on(() => {
                throw new Error("observer failure");
            });

            await captureWarningsOf(() =>
                MockTime.resolve(
                    peer1.act(agent => {
                        agent.get(BasicInformationClient).state.nodeLabel = writtenLabel;
                        ep1Client.agentFor(agent.context).get(OnOffClient).state.startUpOnOff =
                            OnOff.StartUpOnOff.Toggle;
                    }),
                    { macrotasks: true },
                ),
            );
            await seedPeerCache(
                peer1,
                peer1,
                BasicInformationClient,
                new Map([[BasicInformation.attributes.nodeLabel.id, otherLabel]]),
            );

            expect(ep1Client.stateOf(OnOffClient).startUpOnOff).equals(OnOff.StartUpOnOff.Toggle);
            expect(transitions).deep.equals([
                [initialLabel, writtenLabel],
                [writtenLabel, otherLabel],
            ]);
        });

        it("lets an observer of the accepted value write", async () => {
            const { site, peer1, device } = await setup();
            await using _site = site;

            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on(async value => {
                if (value === writtenLabel) {
                    await peer1.setStateOf(BasicInformationClient, { location: "XX" });
                }
            });

            await MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                macrotasks: true,
            });

            expect(peer1.stateOf(BasicInformationClient).location).equals("XX");
            expect(device.stateOf(BasicInformationServer).location).equals("XX");
        });

        it("logs an observer of the accepted value that fails and still resolves the write", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            peer1.eventsOf(BasicInformationClient).nodeLabel$Changed.on(() => {
                throw new Error("observer failure");
            });

            const warnings = await captureWarningsOf(() =>
                MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                    macrotasks: true,
                }),
            );

            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
            expect(warnings.map(({ text }) => text).join("\n")).contains("observer failure");
        });

        it("logs a failure to settle an accepted value and still resolves the write", async () => {
            const { site, peer1 } = await setup();
            await using _site = site;

            const cache = cacheOf(peer1);
            cache.settleAccepted = async () => {
                throw new Error("apply failure");
            };

            const warnings = await captureWarningsOf(() =>
                MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                    macrotasks: true,
                }),
            );

            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(initialLabel);
            const logged = warnings.map(({ text }) => text).join("\n");
            expect(logged).contains("in the local cache");
            expect(logged).contains("apply failure");
        });

        for (const [what, detach] of [
            ["erased", (cache: DatasourceCache) => cache.erase()],
            ["reclaimed", (cache: DatasourceCache) => cache.reclaimValues()],
        ] as const) {
            it(`applies nothing when the cache is ${what} while the write is in flight`, async () => {
                const { site, peer1, device, transitions } = await setup();
                await using _site = site;

                const cache = cacheOf(peer1);
                device.eventsOf(BasicInformationServer).nodeLabel$Changing.on(async () => {
                    await detach(cache);
                });

                const caught = await captureRejection(() =>
                    MockTime.resolve(peer1.setStateOf(BasicInformationClient, { nodeLabel: writtenLabel }), {
                        macrotasks: true,
                    }),
                );

                expect(caught).undefined;
                expect(device.stateOf(BasicInformationServer).nodeLabel).equals(writtenLabel);
                expect(transitions).deep.equals([]);
            });
        }

        it("applies and announces the attributes the device accepted when it declines another", async () => {
            const { site, peer1, device, transitions } = await setup();
            await using _site = site;

            const originalVendorName = peer1.stateOf(BasicInformationClient).vendorName;
            const vendorNames = new Array<string>();
            peer1.eventsOf(BasicInformationClient).vendorName$Changed.on(value => {
                vendorNames.push(value);
            });

            const caught = await captureRejection(() =>
                MockTime.resolve(
                    peer1.setStateOf(BasicInformationClient, {
                        nodeLabel: writtenLabel,
                        vendorName: "Overwritten Vendor",
                    }),
                    { macrotasks: true },
                ),
            );

            expect((caught as StatusResponseError).code).equals(Status.UnsupportedWrite);
            expect(device.stateOf(BasicInformationServer).nodeLabel).equals(writtenLabel);
            expect(peer1.stateOf(BasicInformationClient).nodeLabel).equals(writtenLabel);
            expect(transitions).deep.equals([[initialLabel, writtenLabel]]);
            expect(peer1.stateOf(BasicInformationClient).vendorName).equals(originalVendorName);
            expect(vendorNames).deep.equals([]);
        });
    });

    describe("writes a fabric-scoped struct attribute via setStateOf", () => {
        // Matter § 7.13.6: the device stores a written entry under the accessing fabric, so a client node caches its
        // own index for the OMIT_FABRIC placeholder

        it("accepts FabricIndex.OMIT_FABRIC as the mandatory placeholder", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const newSubject = NodeId(BigInt(0x55));

            await MockTime.resolve(
                peer1.setStateOf(AccessControlClient, {
                    acl: [
                        {
                            privilege: AccessControl.AccessControlEntryPrivilege.Administer,
                            authMode: AccessControl.AccessControlEntryAuthMode.Case,
                            subjects: [newSubject],
                            targets: null,
                            fabricIndex: FabricIndex.OMIT_FABRIC,
                        },
                    ],
                }),
            );

            const aclOnServer = device.state.accessControl.acl;
            const written = aclOnServer.find(entry => entry.subjects?.[0] === newSubject);
            expect(written, "server-side ACL entry written by peer is missing").to.be.ok;
            expect(written!.fabricIndex).greaterThan(0);
            expect(written!.fabricIndex).lessThan(255);

            const aclOnPeerCache = peer1.stateOf(AccessControlClient).acl;
            const cached = aclOnPeerCache.find(entry => entry.subjects?.[0] === newSubject);
            expect(cached, "local ClientNode cache is missing the written ACL entry").to.be.ok;
            expect(cached!.fabricIndex).equals(written!.fabricIndex);
        });

        async function commissionedWithoutSubscription() {
            const site = new MockSite();
            const { controller, device } = await site.addUncommissionedPair();
            await controller.start();
            const { passcode, discriminator } = device.state.commissioning;
            await MockTime.resolve(
                controller.peers.commission({
                    passcode,
                    discriminator,
                    timeout: Seconds(90),
                    autoSubscribe: false,
                }),
                { macrotasks: true },
            );
            return { site, device, peer1: controller.peers.get("peer1")! };
        }

        function aclEntry(subject: NodeId, fabricIndex: FabricIndex) {
            return {
                privilege: AccessControl.AccessControlEntryPrivilege.Administer,
                authMode: AccessControl.AccessControlEntryAuthMode.Case,
                subjects: [subject],
                targets: null,
                fabricIndex,
            };
        }

        // Characterization: the written value already equals the cached one.  The peer has no subscription, so no
        // report corrects the cached entry after the write
        it("caches an entry written with the peer's own fabric index", async () => {
            const { site, device, peer1 } = await commissionedWithoutSubscription();
            await using _site = site;
            const newSubject = NodeId(BigInt(0x56));
            const ownIndex = peer1.state.commissioning.fabricIndexOnPeer!;

            await MockTime.resolve(peer1.setStateOf(AccessControlClient, { acl: [aclEntry(newSubject, ownIndex)] }), {
                macrotasks: true,
            });

            const written = device.state.accessControl.acl.find(entry => entry.subjects?.[0] === newSubject);
            expect(written?.fabricIndex).equals(ownIndex);
            const cached = peer1.stateOf(AccessControlClient).acl.find(entry => entry.subjects?.[0] === newSubject);
            expect(cached?.fabricIndex).equals(ownIndex);
        });

        // Matter § 7.13.6: the server stores the entry under the accessing fabric whatever FabricIndex the client
        // wrote, so another value cannot mean what the caller intended
        for (const [label, fabricIndex] of [
            ["FabricIndex.NO_FABRIC (0)", FabricIndex.NO_FABRIC],
            ["another fabric's index", FabricIndex(7)],
        ] as const) {
            it(`refuses an entry written with ${label} without sending it`, async () => {
                const { site, device, peer1 } = await commissionedWithoutSubscription();
                await using _site = site;
                const newSubject = NodeId(BigInt(0x56));

                const caught = await captureRejection(() =>
                    peer1.setStateOf(AccessControlClient, {
                        acl: [...peer1.stateOf(AccessControlClient).acl, aclEntry(newSubject, fabricIndex)],
                    }),
                );

                if (!(caught instanceof WriteError)) {
                    expect.fail(`Expected a WriteError, got ${String(caught)}`);
                }
                expect(caught.code).equals(Status.ConstraintError);
                expect(caught.message).contains(
                    fabricIndex === FabricIndex.NO_FABRIC
                        ? "Cannot write an entry of no fabric (FabricIndex.NO_FABRIC)"
                        : `Cannot write an entry with fabricIndex ${fabricIndex}`,
                );
                expect(device.state.accessControl.acl.find(entry => entry.subjects?.[0] === newSubject)).undefined;
                expect(peer1.stateOf(AccessControlClient).acl.find(entry => entry.subjects?.[0] === newSubject))
                    .undefined;
            });
        }

        it("does not relax server-side fabricIndex validation", async () => {
            // OMIT_FABRIC is accepted only in a value sent to a remote node, never in the state of our own node

            await using site = new MockSite();
            const { device } = await site.addCommissionedPair();

            const caught = await captureRejection(() =>
                device.setStateOf("accessControl", {
                    acl: [
                        {
                            privilege: AccessControl.AccessControlEntryPrivilege.Administer,
                            authMode: AccessControl.AccessControlEntryAuthMode.Case,
                            subjects: [NodeId(BigInt(0x57))],
                            targets: null,
                            fabricIndex: FabricIndex.OMIT_FABRIC,
                        },
                    ],
                }),
            );

            expect((caught as Error)?.message).match(/Value -1 is below the uint8 minimum/);
        });
    });

    describe("captures and backfills the peer-assigned fabric index", () => {
        it("captures fabricIndexOnPeer at commissioning", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = controller.peers.get("peer1")!;

            const captured = peer1.state.commissioning.fabricIndexOnPeer;
            expect(captured).is.a("number");
            expect(captured).greaterThan(0);
            expect(captured).lessThan(255);
        });

        it("backfills fabricIndexOnPeer from operational credentials on reload when state was cleared", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const captured = peer1.state.commissioning.fabricIndexOnPeer;
            expect(captured).is.a("number");

            // Simulate a peer commissioned before this field existed: clear and persist.
            await peer1.setStateOf(CommissioningClient, { fabricIndexOnPeer: undefined });
            expect(peer1.state.commissioning.fabricIndexOnPeer).equals(undefined);

            // Close + reload — partsReady triggers backfill from OperationalCredentialsClient.currentFabricIndex.
            await site.close();
            const controllerB = await site.addNode(undefined, { id: "controller1", index: 1 });
            const peer1b = controllerB.peers.get("peer1")!;

            expect(peer1b.state.commissioning.fabricIndexOnPeer).equals(captured);
        });
    });

    it("emits Matter events", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;

        // *** TEST ***

        const startUp = new Promise(resolve =>
            peer1.eventsOf(BasicInformationBehavior).startUp.on(payload => {
                resolve(payload);
            }),
        );
        device.act(agent => agent.basicInformation.events.startUp.emit({ softwareVersion: 12 }, agent.context));
        const payload = await MockTime.resolve(startUp);

        // *** VALIDATE ***

        expect(payload).deep.equals({ softwareVersion: 12 });
    });

    it("handles endpoints that appear and disappear", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                parts: [
                    {
                        id: "aggregator",
                        type: AggregatorEndpoint,
                    },
                ],
            },
        });
        const peer1 = controller.peers.get("peer1")!;

        const aggregatorServer = device.parts.get("aggregator")!;
        expect(aggregatorServer).not.undefined;
        expect(aggregatorServer.parts.size).equals(0);

        const aggregatorClient = peer1.parts.get("ep1")!;
        expect(aggregatorClient).not.undefined;
        expect(aggregatorClient.type.deviceType).equals(AggregatorEndpoint.deviceType);
        expect(aggregatorClient.parts.size).equals(0);

        // *** ADD ENDPOINT ***

        const added = Promise.resolve(aggregatorClient.parts.added);
        const lightServer = new Endpoint(OnOffLightDevice);
        await aggregatorServer.add(lightServer);

        const lightClient = await MockTime.resolve(added);
        expect(lightClient.number).equals(lightServer.number);
        expect(lightClient.type.deviceType).equals(OnOffLightDevice.deviceType);

        // *** DELETE ENDPOINT ***

        const deleted = Promise.resolve(lightClient.lifecycle.destroyed);
        await lightServer.delete();
        await MockTime.resolve(deleted);
        expect(aggregatorClient.parts.size).equals(0);
    });

    it("erases node after leave event", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        // *** CONFIRM FABRIC IDENTITY ***

        const deviceFabric = device.env.get(FabricManager).fabrics[0];
        expect(deviceFabric).not.undefined;
        const controllerFabric = controller.env.get(FabricManager).fabrics[0];
        expect(controllerFabric).not.undefined;
        expect(deviceFabric.fabricId).equals(controllerFabric.fabricId);

        // *** LEAVE FABRIC ON PEER ***

        const deleted = Promise.resolve(peer1.lifecycle.destroyed);
        await MockTime.resolve(deviceFabric.leave());

        // *** NOTE DELETION ON CONTROLLER ***

        await MockTime.resolve(deleted);
        expect(controller.peers.size).equals(0);
    });

    it("invokes command on an undiscovered peer", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;

        const peerAddress = peer1.peerAddress;
        expect(peerAddress).not.undefined;

        await MockTime.resolve(controller.peers.get("peer1")!.delete());
        expect(controller.peers.size).equals(0);

        const peer = await controller.peers.forAddress(peerAddress!);
        const ep1 = peer.endpoints.require(1);
        ep1.behaviors.require(OnOffClient);

        // *** INVOCATION ***

        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());

        await MockTime.resolve(ep1.commandsOf(OnOffClient).offWithEffect({ effectIdentifier: 0, effectVariant: 0 }));
    });

    it("forAddress returns the same node for concurrent calls", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const peerAddress = controller.peers.get("peer1")!.peerAddress!;
        expect(peerAddress).not.undefined;

        await MockTime.resolve(controller.peers.get("peer1")!.delete());
        expect(controller.peers.size).equals(0);

        const [a, b] = await MockTime.resolve(
            Promise.all([controller.peers.forAddress(peerAddress), controller.peers.forAddress(peerAddress)]),
            { macrotasks: true },
        );

        expect(a).equals(b);
        expect(controller.peers.size).equals(1);
    });

    it("refuses to allocate a peer address whose NodeId is already in use", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        const { fabricIndex, nodeId } = controller.peers.get("peer1")!.peerAddress!;

        await expect(
            controller.act(agent => agent.get(ControllerBehavior).allocatePeerAddress(fabricIndex, nodeId)),
        ).rejectedWith(/already in use/i);
    });

    it("properly supports unknown clusters", async () => {
        // *** SETUP ***

        // Create a List attribute with 5x500byte data which will be transferred chunked in any case to ensure correct
        // decoding
        const crypto = MockCrypto();
        const optList = new Array<Bytes>();
        for (let i = 0; i < 5; i++) {
            optList.push(crypto.randomBytes(500));
        }

        await using site = new MockSite();
        let { controller } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint.with(MyBehavior),
                myCluster: {
                    optList,
                },
            },
        });

        // *** VERIFY STRUCTURE ***

        verifyStructure();

        // *** RECREATE CONTROLLER ***

        await MockTime.resolve(controller.close());
        controller = await site.addController({ index: 1 });

        // *** REVERIFY STRUCTURE ***

        verifyStructure();

        function verifyStructure() {
            const peer = controller.peers.get("peer1")!;

            const behavior = peer.behaviors.supported.cluster$1234fc01;
            expect(typeof behavior).equals("function");
            expect((behavior as ClusterBehavior.Type).schema.id).equals(0x1234_fc01);
            expect((behavior as ClusterBehavior.Type).cluster.id).equals(0x1234_fc01);

            const state = peer.maybeStateOf("cluster$1234fc01");
            expect(typeof state).equals("object");
            expect((state as Val.Struct)[1]).equals("hello");
            expect((state as Val.Struct).attr$1).equals("hello");
            expect((state as Val.Struct)[20]).deep.equals(optList); // by numeric attribute ID
            expect((state as Val.Struct).attr$14).deep.equals(optList); // by name (ID 20 = 0x14)

            const stateById = (peer.state as Record<number, Val.Struct>)[0x1234_fc01];
            expect(typeof stateById).equals("object");
            expect(stateById[20]).deep.equals(optList);
            expect(stateById.attr$14).deep.equals(optList);
        }
    });

    it("correctly replaces behavior", async () => {
        // *** SETUP ***

        const LiftWc = WindowCoveringServer.with("Lift", "PositionAwareLift").set({
            currentPositionLiftPercent100ths: 0,
        });

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                device: WindowCoveringDevice.with(LiftWc),
            },
        });

        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;

        const clientEp1 = peer1.parts.get("ep1")!;
        expect(clientEp1).not.undefined;

        const liftChanged = new Observable<[value: number | null]>();
        const lift$Changed = clientEp1.eventsOf(WindowCoveringClient).currentPositionLiftPercent100ths$Changed!;
        expect(lift$Changed).not.undefined;
        lift$Changed.on(value => liftChanged.emit(value));

        // *** VALIDATE SETUP ***

        const serverEp1 = device.parts.get("part0")!;
        expect(serverEp1).not.undefined;

        let sawChange = new Promise<number | null>(resolve => liftChanged.once(resolve));
        await serverEp1.setStateOf(WindowCoveringClient, { currentPositionLiftPercent100ths: 600 });

        let newValue = await MockTime.resolve(sawChange);
        expect(newValue).equals(600);

        // *** REPLACE CLUSTER ***

        await MockTime.resolve(device.stop());

        await serverEp1.delete();

        const LiftTiltWc = WindowCoveringServer.with("Lift", "PositionAwareLift", "Tilt", "PositionAwareTilt").set({
            type: WindowCovering.WindowCoveringType.Unknown,
            endProductType: WindowCovering.EndProductType.Unknown,
            currentPositionLiftPercent100ths: 0,
            currentPositionTiltPercent100ths: 0,
        });

        // Nudge so version number changes, otherwise new endpoint won't sync
        device.env.set(Entropy, MockCrypto(0x20));

        const serverEp1b = await device.add({
            type: WindowCoveringDevice.with(LiftTiltWc),
            number: 1,
            id: "part0b",
        });

        const replaced = new Promise(resolve => peer1.env.get(ClientStructureEvents).clusterReplaced.on(resolve));

        await MockTime.resolve(device.start());

        // *** VALIDATE ***

        await MockTime.resolve(replaced);

        expect(clientEp1.globalsOf(WindowCoveringClient).featureMap).deep.equals({
            lift: true,
            positionAwareLift: true,
            tilt: true,
            positionAwareTilt: true,
        });

        // featuresOf reflects the installed behavior's schema, so a stale rebuild seeded from the bind-time
        // snapshot would still report the old Lift-only feature set here even though the featureMap value updated.
        const features = clientEp1.featuresOf(WindowCoveringClient);
        expect(features.lift).equals(true);
        expect(features.positionAwareLift).equals(true);
        expect(features.tilt).equals(true);
        expect(features.positionAwareTilt).equals(true);

        sawChange = new Promise<number | null>(resolve => liftChanged.once(resolve));
        await serverEp1b.setStateOf(WindowCoveringClient, { currentPositionLiftPercent100ths: 1200 });

        newValue = await MockTime.resolve(sawChange);
        expect(newValue).equals(1200);
    });

    it("reads a changes-omitted attribute from the peer while subscribed", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;

        const cached = peer1.stateOf(GeneralDiagnosticsClient).upTime;
        await MockTime.advance(Seconds(100));

        const { upTime } = await MockTime.resolve(peer1.getStateOf(GeneralDiagnosticsClient));

        expect(Number(upTime)).greaterThanOrEqual(Number(cached) + 100);
    });

    it("omits version filters only for clusters in which the peer has a changes-omitted attribute", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint.with(
                    PowerSourceServer.with("Battery").set({
                        status: PowerSource.PowerSourceStatus.Active,
                        order: 0,
                        description: "Battery",
                        batChargeLevel: PowerSource.BatChargeLevel.Ok,
                        batReplacementNeeded: false,
                        batReplaceability: PowerSource.BatReplaceability.Unspecified,
                    }),
                ),
            },
        });
        const peer1 = controller.peers.get("peer1")!;
        const structure = clientStructureOf(peer1);
        const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

        const filteredClusters = (options?: { refreshChangesOmitted?: boolean }) =>
            (structure.injectVersionFilters(request, options).dataVersionFilters ?? [])
                .filter(({ path: { endpointId } }) => endpointId === 0)
                .map(({ path: { clusterId } }) => clusterId);

        expect(filteredClusters()).include.members([
            GeneralDiagnosticsClient.cluster.id,
            AccessControlClient.cluster.id,
        ]);
        expect(filteredClusters({ refreshChangesOmitted: true })).not.include(GeneralDiagnosticsClient.cluster.id);
        expect(filteredClusters({ refreshChangesOmitted: true })).include(PowerSourceServer.cluster.id);
    });

    it("omits version filters for a cluster with changes-omitted attributes when the peer reports no AttributeList", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const structure = clientStructureOf(peer1);
        const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

        // Time Synchronization with an empty AttributeList and without UTCTime, its changes-omitted attribute
        const timeSync = TimeSynchronizationClient.cluster.id;
        const attr = (attributeId: number, value: unknown): ReadResult.Report => ({
            kind: "attr-value",
            path: { endpointId: EndpointNumber(0), clusterId: timeSync, attributeId: attributeId as AttributeId },
            value,
            version: 7,
            tlv: TlvAny,
        });
        async function* report(): ReadResult {
            yield [
                attr(ClusterRevision.id, 2),
                attr(FeatureMap.id, {}),
                attr(AttributeList.id, []),
                attr(AcceptedCommandList.id, []),
                attr(GeneratedCommandList.id, []),
                attr(TimeSynchronizationClient.cluster.attributes.granularity.id, 0),
            ];
        }
        for await (const _chunk of structure.mutate(request, report()));

        const filteredClusters = (options?: { refreshChangesOmitted?: boolean }) =>
            (structure.injectVersionFilters(request, options).dataVersionFilters ?? [])
                .filter(({ path: { endpointId } }) => endpointId === 0)
                .map(({ path: { clusterId } }) => clusterId);

        expect(filteredClusters()).include(timeSync);
        expect(filteredClusters({ refreshChangesOmitted: true })).not.include(timeSync);
    });

    it("exposes attributes added by a behavior replace", async () => {
        // *** SETUP ***

        const LiftWc = WindowCoveringServer.with("Lift", "PositionAwareLift").set({
            currentPositionLiftPercent100ths: 0,
        });

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                device: WindowCoveringDevice.with(LiftWc),
            },
        });

        const peer1 = controller.peers.get("peer1")!;
        const clientEp1 = peer1.parts.get("ep1")!;
        expect(clientEp1).not.undefined;

        const serverEp1 = device.parts.get("part0")!;
        expect(serverEp1).not.undefined;

        // Tilt attribute is not part of the Lift-only schema, so reading it must fail before the replace
        await expect(
            MockTime.resolve(clientEp1.getStateOf(WindowCoveringClient, ["currentPositionTiltPercent100ths"])),
        ).rejectedWith(/currentPositionTiltPercent100ths/);

        // *** REPLACE CLUSTER ADDING TILT ***

        await MockTime.resolve(device.stop());
        await serverEp1.delete();

        const LiftTiltWc = WindowCoveringServer.with("Lift", "PositionAwareLift", "Tilt", "PositionAwareTilt").set({
            type: WindowCovering.WindowCoveringType.Unknown,
            endProductType: WindowCovering.EndProductType.Unknown,
            currentPositionLiftPercent100ths: 0,
            currentPositionTiltPercent100ths: 0,
        });

        // Nudge so version number changes, otherwise new endpoint won't sync
        device.env.set(Entropy, MockCrypto(0x20));

        await device.add({
            type: WindowCoveringDevice.with(LiftTiltWc),
            number: 1,
            id: "part0b",
        });

        const replaced = new Promise(resolve => peer1.env.get(ClientStructureEvents).clusterReplaced.on(resolve));

        await MockTime.resolve(device.start());
        await MockTime.resolve(replaced);

        // *** VALIDATE ***

        // The attribute added by the Tilt feature must now be readable rather than reported absent
        const tilt = await MockTime.resolve(
            clientEp1.getStateOf(WindowCoveringClient, ["currentPositionTiltPercent100ths"]),
        );
        expect(tilt).deep.equals({ currentPositionTiltPercent100ths: 0 });

        // The local featureMap view must reflect the new feature set, not the stale Lift-only one
        expect(clientEp1.globalsOf(WindowCoveringClient).featureMap).deep.equals({
            lift: true,
            positionAwareLift: true,
            tilt: true,
            positionAwareTilt: true,
        });

        // The local state view must include the attribute added by the Tilt feature
        expect(clientEp1.stateOf(WindowCoveringClient).currentPositionTiltPercent100ths).equals(0);
    });

    it("propagates global attribute changes to the change notification service", async () => {
        // *** SETUP ***

        const LiftWc = WindowCoveringServer.with("Lift", "PositionAwareLift").set({
            currentPositionLiftPercent100ths: 0,
        });

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                device: WindowCoveringDevice.with(LiftWc),
            },
        });

        const peer1 = controller.peers.get("peer1")!;
        const serverEp1 = device.parts.get("part0")!;

        const globalUpdates = new Array<{ properties?: string[] }>();
        const changeService = controller.env.get(ChangeNotificationService);
        changeService.change.on(change => {
            if (
                change.kind === "update" &&
                ClusterBehavior.is(change.behavior) &&
                change.behavior.cluster.id === WindowCoveringClient.cluster.id &&
                change.properties?.some(p => p === "featureMap" || p === "attributeList")
            ) {
                globalUpdates.push({ properties: change.properties });
            }
        });

        // *** REPLACE CLUSTER ADDING TILT ***

        await MockTime.resolve(device.stop());
        await serverEp1.delete();

        const LiftTiltWc = WindowCoveringServer.with("Lift", "PositionAwareLift", "Tilt", "PositionAwareTilt").set({
            type: WindowCovering.WindowCoveringType.Unknown,
            endProductType: WindowCovering.EndProductType.Unknown,
            currentPositionLiftPercent100ths: 0,
            currentPositionTiltPercent100ths: 0,
        });

        device.env.set(Entropy, MockCrypto(0x20));

        await device.add({
            type: WindowCoveringDevice.with(LiftTiltWc),
            number: 1,
            id: "part0b",
        });

        const replaced = new Promise(resolve => peer1.env.get(ClientStructureEvents).clusterReplaced.on(resolve));

        await MockTime.resolve(device.start());
        await MockTime.resolve(replaced);

        // *** VALIDATE ***

        expect(
            globalUpdates.length,
            "featureMap/attributeList change must reach the change notification service",
        ).not.equals(0);
    });

    it("correctly removes behavior", async () => {
        // *** SETUP ***

        const LiftWc = WindowCoveringServer.with("Lift", "PositionAwareLift").set({
            currentPositionLiftPercent100ths: 0,
        });

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                device: OnOffLightDevice.with(LiftWc),
            },
        });

        const peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;

        const clientEp1 = peer1.parts.get("ep1")!;
        expect(clientEp1).not.undefined;

        // *** VALIDATE SETUP ***

        const serverEp1 = device.parts.get("part0")!;
        expect(serverEp1).not.undefined;

        expect(clientEp1.stateOf(WindowCoveringClient).currentPositionLiftPercent100ths).equals(0);

        expect(Object.keys(clientEp1.state)).deep.equals([
            "identify",
            "groups",
            "scenesManagement",
            "onOff",
            "windowCovering",
            "descriptor",
        ]);
        expect(clientEp1.behaviors.active.map(b => b.id)).deep.equals([
            "identify",
            "groups",
            "scenesManagement",
            "onOff",
            "windowCovering",
            "descriptor",
        ]);

        expect(clientEp1.behaviors.supported["windowCovering"]).to.be.ok;
        // *** REMOVE CLUSTER ***

        await MockTime.resolve(device.stop());

        await serverEp1.delete();

        // Nudge so version number changes, otherwise new endpoint won't sync
        device.env.set(Entropy, MockCrypto(0x20));

        await device.add({
            type: OnOffLightDevice,
            number: 1,
            id: "part0b",
        });

        const deleted = new Promise(resolve => peer1.env.get(ClientStructureEvents).clusterDeleted.on(resolve));

        await MockTime.resolve(device.start());

        // *** VALIDATE ***

        await MockTime.resolve(deleted);

        expect(clientEp1.maybeStateOf(WindowCoveringClient)).equals(undefined);

        expect(clientEp1.stateOf(OnOffClient).onOff).false;

        expect(clientEp1.behaviors.active.map(b => b.id)).deep.equals([
            "identify",
            "groups",
            "scenesManagement",
            "onOff",
            "descriptor",
        ]);

        expect(clientEp1.behaviors.supported["windowCovering"]).to.be.undefined;

        expect(Object.keys(clientEp1.state)).deep.equals([
            "identify",
            "groups",
            "scenesManagement",
            "onOff",
            "descriptor",
        ]);
    });

    it("removes attributes when a behavior replace drops a feature", async () => {
        // *** SETUP ***

        const LiftTiltWc = WindowCoveringServer.with("Lift", "PositionAwareLift", "Tilt", "PositionAwareTilt").set({
            type: WindowCovering.WindowCoveringType.Unknown,
            endProductType: WindowCovering.EndProductType.Unknown,
            currentPositionLiftPercent100ths: 0,
            currentPositionTiltPercent100ths: 0,
        });

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                device: WindowCoveringDevice.with(LiftTiltWc),
            },
        });

        const peer1 = controller.peers.get("peer1")!;
        const clientEp1 = peer1.parts.get("ep1")!;
        const serverEp1 = device.parts.get("part0")!;

        // Tilt is present initially
        expect(clientEp1.globalsOf(WindowCoveringClient).featureMap.tilt).equals(true);
        expect(clientEp1.stateOf(WindowCoveringClient).currentPositionTiltPercent100ths).equals(0);

        // *** REPLACE CLUSTER DROPPING TILT ***

        await MockTime.resolve(device.stop());
        await serverEp1.delete();

        const LiftWc = WindowCoveringServer.with("Lift", "PositionAwareLift").set({
            currentPositionLiftPercent100ths: 0,
        });

        // Nudge so version number changes, otherwise new endpoint won't sync
        device.env.set(Entropy, MockCrypto(0x20));

        await device.add({
            type: WindowCoveringDevice.with(LiftWc),
            number: 1,
            id: "part0b",
        });

        const replaced = new Promise(resolve => peer1.env.get(ClientStructureEvents).clusterReplaced.on(resolve));

        await MockTime.resolve(device.start());
        await MockTime.resolve(replaced);

        // *** VALIDATE ***

        // featureMap and feature view reflect the shrunk feature set
        expect(clientEp1.globalsOf(WindowCoveringClient).featureMap.tilt).equals(false);
        expect(clientEp1.featuresOf(WindowCoveringClient).tilt).equals(false);

        // The schema-validated read path correctly rejects the dropped attribute
        await expect(
            MockTime.resolve(clientEp1.getStateOf(WindowCoveringClient, ["currentPositionTiltPercent100ths"])),
        ).rejectedWith(/not present on behavior/);

        // The raw state view must not retain the dropped attribute's stale value
        expect(clientEp1.stateOf(WindowCoveringClient).currentPositionTiltPercent100ths).equals(undefined);

        // Lift attribute survives the replace
        expect(clientEp1.stateOf(WindowCoveringClient).currentPositionLiftPercent100ths).equals(0);
    });

    it("re-installs a cluster the device drops and later restores", async () => {
        // *** SETUP ***

        const LiftWc = WindowCoveringServer.with("Lift", "PositionAwareLift").set({
            currentPositionLiftPercent100ths: 0,
        });

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair({
            device: {
                type: ServerNode.RootEndpoint,
                device: OnOffLightDevice.with(LiftWc),
            },
        });

        const peer1 = controller.peers.get("peer1")!;
        const clientEp1 = peer1.parts.get("ep1")!;

        expect(clientEp1.behaviors.supported["windowCovering"]).to.be.ok;

        // *** REMOVE THE CLUSTER ***

        await MockTime.resolve(device.stop());
        await device.parts.get("part0")!.delete();
        device.env.set(Entropy, MockCrypto(0x20));
        await device.add({ type: OnOffLightDevice, number: 1, id: "part0b" });

        const deleted = new Promise(resolve => peer1.env.get(ClientStructureEvents).clusterDeleted.on(resolve));
        await MockTime.resolve(device.start());
        await MockTime.resolve(deleted);

        expect(clientEp1.behaviors.supported["windowCovering"]).to.be.undefined;

        // *** RESTORE THE CLUSTER ***

        await MockTime.resolve(device.stop());
        await device.parts.get("part0b")!.delete();
        device.env.set(Entropy, MockCrypto(0x40));
        await device.add({ type: OnOffLightDevice.with(LiftWc), number: 1, id: "part0c" });

        const added = new Promise(resolve =>
            peer1.env.get(ClientStructureEvents).clusterInstalled(WindowCoveringClient).on(resolve),
        );
        await MockTime.resolve(device.start());
        await MockTime.resolve(added);

        // *** VALIDATE ***

        expect(clientEp1.behaviors.supported["windowCovering"]).to.be.ok;
        expect(clientEp1.stateOf(WindowCoveringClient).currentPositionLiftPercent100ths).equals(0);
        expect(clientEp1.globalsOf(WindowCoveringClient).featureMap.lift).equals(true);
    });

    describe("drops an optional attribute the device no longer supports", () => {
        const WithOnOffTransition = OnOffLightRequirements.LevelControlServer.set({
            onOffTransitionTime: 5,
            onTransitionTime: 10,
            offTransitionTime: 20,
        });

        const WithoutOnOffTransition = OnOffLightRequirements.LevelControlServer.set({
            onTransitionTime: 10,
            offTransitionTime: 20,
        });

        const onOffTransitionTimeId = LevelControl.attributes.onOffTransitionTime.id;

        async function commissionWithOnOffTransition(site: MockSite) {
            const { controller, device } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: OnOffLightDevice.with(WithOnOffTransition),
                },
            });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1 = peer1.parts.get("ep1")!;
            expect(ep1.globalsOf(LevelControlClient).attributeList).contains(onOffTransitionTimeId);
            expect(ep1.stateOf(LevelControlClient).onOffTransitionTime).equals(5);

            return { controller, device, peer1 };
        }

        async function replaceDeviceEndpointWithoutOnOffTransition(device: ServerNode) {
            await device.parts.get("part0")!.delete();

            // Nudge so version number changes, otherwise new endpoint won't sync
            device.env.set(Entropy, MockCrypto(0x20));

            await device.add({ type: OnOffLightDevice.with(WithoutOnOffTransition), number: 1, id: "part0b" });
        }

        function levelControlReplaced(peer: ClientNode) {
            return new Promise<void>(resolve => {
                const events = peer.env.get(ClientStructureEvents);
                const observer = (endpoint: Endpoint, type: ClusterBehavior.Type) => {
                    if (endpoint.number === 1 && type.cluster.id === LevelControl.id) {
                        events.clusterReplaced.off(observer);
                        resolve();
                    }
                };
                events.clusterReplaced.on(observer);
            });
        }

        /**
         * Persisted LevelControl keys of the peer's endpoint 1 that address OnOffTransitionTime by its ID.
         */
        function storedOnOffTransitionKeys(site: MockSite, controllerId: string) {
            const contexts = Object.entries(site.storageFor(controllerId)).filter(([context]) =>
                context.endsWith(`.1.${LevelControl.id}`),
            );
            expect(contexts.length, "LevelControl cache of endpoint 1 should be persisted").equals(1);

            return Object.keys(contexts[0][1]).filter(key => key === String(onOffTransitionTimeId));
        }

        function expectNoOnOffTransition(ep1: Endpoint) {
            expect(ep1.globalsOf(LevelControlClient).attributeList).not.contains(onOffTransitionTimeId);
            expect(ep1.stateOf(LevelControlClient).onOffTransitionTime).equals(undefined);
            expect(ep1.stateOf(LevelControlClient).onTransitionTime).equals(10);
            expect(ep1.stateOf(LevelControlClient).offTransitionTime).equals(20);
        }

        it("while the controller stays online", async () => {
            await using site = new MockSite();
            const { device, peer1 } = await commissionWithOnOffTransition(site);

            await MockTime.resolve(device.stop());
            await replaceDeviceEndpointWithoutOnOffTransition(device);

            const replaced = levelControlReplaced(peer1);
            await MockTime.resolve(device.start());
            await MockTime.resolve(replaced);

            expectNoOnOffTransition(peer1.parts.get("ep1")!);
        });

        it("while the controller is offline, and after the controller restarts again", async () => {
            await using site = new MockSite();
            const { controller, device } = await commissionWithOnOffTransition(site);
            const controllerId = controller.id;

            await MockTime.resolve(controller.close());
            await MockTime.resolve(device.stop());
            await replaceDeviceEndpointWithoutOnOffTransition(device);
            await MockTime.resolve(device.start());

            // *** CONTROLLER RESTARTS AND RESUBSCRIBES ***

            const controllerB = await site.addNode(undefined, { id: controllerId, index: 1, online: false });
            const peer1b = controllerB.peers.get("peer1")!;

            // Cached state from before the device change loads first
            expect(peer1b.parts.get("ep1")!.stateOf(LevelControlClient).onOffTransitionTime).equals(5);

            const replaced = levelControlReplaced(peer1b);
            await MockTime.resolve(controllerB.start());
            await MockTime.resolve(subscribedPeer(controllerB, "peer1"));
            await MockTime.resolve(replaced);

            expectNoOnOffTransition(peer1b.parts.get("ep1")!);

            // *** CONTROLLER RESTARTS FROM CACHE ***

            await MockTime.resolve(controllerB.close());
            const controllerC = await site.addNode(undefined, { id: controllerId, index: 1, online: false });

            expectNoOnOffTransition(controllerC.peers.get("peer1")!.parts.get("ep1")!);
        });

        it("when the cache already holds the shrunk attribute list next to a stale value", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: OnOffLightDevice.with(WithoutOnOffTransition),
                },
            });
            const controllerId = controller.id;

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1 = peer1.parts.get("ep1")!;
            expectNoOnOffTransition(ep1);

            // A cache written before the attribute list change was detected; the name key is legacy residue
            await seedPeerCache(
                peer1,
                ep1,
                LevelControlClient,
                new Map<string | number, Val>([
                    [onOffTransitionTimeId, 5],
                    ["onOffTransitionTime", 5],
                ]),
            );

            await MockTime.resolve(controller.close());
            const controllerB = await site.addNode(undefined, { id: controllerId, index: 1, online: false });

            // The value stays as last known state until the device confirms or drops it
            expect(
                controllerB.peers.get("peer1")!.parts.get("ep1")!.stateOf(LevelControlClient).onOffTransitionTime,
            ).equals(5);
            expect(storedOnOffTransitionKeys(site, controllerId)).not.empty;

            // The device's data version is unchanged, so only a forgotten version makes it resend the cluster
            await MockTime.resolve(controllerB.start());
            await MockTime.resolve(subscribedPeer(controllerB, "peer1"));
            expectNoOnOffTransition(controllerB.peers.get("peer1")!.parts.get("ep1")!);
            expect(storedOnOffTransitionKeys(site, controllerId)).empty;

            // The legacy name key stays in storage; it is hidden again but does not make the device resend
            await MockTime.resolve(controllerB.close());
            const controllerC = await site.addNode(undefined, { id: controllerId, index: 1, online: false });
            const peer1c = controllerC.peers.get("peer1")!;
            const ep1c = peer1c.parts.get("ep1")!;
            expectNoOnOffTransition(ep1c);
            expect(clientStructureOf(peer1c).storeForRemote(ep1c, LevelControlClient).version).not.equals(
                Datasource.UNKNOWN_VERSION,
            );
        });

        /**
         * Deliver one wildcard report for LevelControl on endpoint 1 with the given attribute list and values.
         */
        async function reportLevelControl(peer: ClientNode, attributeList: number[], values: Record<number, unknown>) {
            const structure = clientStructureOf(peer);

            const reports = [AttributeList.id, ...Object.keys(values).map(Number)].map(
                (attributeId): ReadResult.Report => ({
                    kind: "attr-value",
                    path: {
                        endpointId: EndpointNumber(1),
                        clusterId: LevelControl.id,
                        attributeId: AttributeId(attributeId),
                    },
                    value: attributeId === AttributeList.id ? attributeList : values[attributeId],
                    version: 0x1234,
                    tlv: TlvAny,
                }),
            );

            async function* result(): ReadResult {
                yield reports;
            }

            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });
            for await (const _chunk of structure.mutate(request, result())) {
                // Drain
            }
        }

        it("when the peer reports an unchanged attribute list", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair({
                device: {
                    type: ServerNode.RootEndpoint,
                    device: OnOffLightDevice.with(WithoutOnOffTransition),
                },
            });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1 = peer1.parts.get("ep1")!;
            await seedPeerCache(peer1, ep1, LevelControlClient, new Map([[onOffTransitionTimeId, 5]]));
            expect(ep1.stateOf(LevelControlClient).onOffTransitionTime).equals(5);

            const attributeList = [...ep1.globalsOf(LevelControlClient).attributeList];
            await MockTime.resolve(reportLevelControl(peer1, attributeList, {}));

            expectNoOnOffTransition(ep1);
            expect(storedOnOffTransitionKeys(site, controller.id)).empty;
        });

        it("but keeps a value the peer reports alongside a list that omits it", async () => {
            await using site = new MockSite();
            const { peer1 } = await commissionWithOnOffTransition(site);
            const ep1 = peer1.parts.get("ep1")!;

            const onTransitionTimeId = LevelControl.attributes.onTransitionTime.id;
            const attributeList = ep1
                .globalsOf(LevelControlClient)
                .attributeList.filter(id => id !== onOffTransitionTimeId && id !== onTransitionTimeId);

            await MockTime.resolve(reportLevelControl(peer1, attributeList, { [onOffTransitionTimeId]: 7 }));

            expect(ep1.stateOf(LevelControlClient).onOffTransitionTime).equals(7);
            expect(ep1.stateOf(LevelControlClient).onTransitionTime).equals(undefined);
        });

        it("but not when the peer reports an empty attribute list", async () => {
            await using site = new MockSite();
            const { controller, peer1 } = await commissionWithOnOffTransition(site);
            const controllerId = controller.id;

            await MockTime.resolve(reportLevelControl(peer1, [], {}));
            expect(peer1.parts.get("ep1")!.stateOf(LevelControlClient).onOffTransitionTime).equals(5);

            await MockTime.resolve(controller.close());
            const controllerB = await site.addNode(undefined, { id: controllerId, index: 1, online: false });
            expect(
                controllerB.peers.get("peer1")!.parts.get("ep1")!.stateOf(LevelControlClient).onOffTransitionTime,
            ).equals(5);
        });

        it("but keeps a global attribute a non-compliant list omits", async () => {
            await using site = new MockSite();
            const { peer1 } = await commissionWithOnOffTransition(site);
            const ep1 = peer1.parts.get("ep1")!;

            const attributeList = ep1.globalsOf(LevelControlClient).attributeList.filter(id => id !== FeatureMap.id);

            await MockTime.resolve(reportLevelControl(peer1, attributeList, {}));

            expect(ep1.globalsOf(LevelControlClient).featureMap.lighting).equals(true);
        });
    });

    it("handles shutdown event and reestablishes connection", () => {
        // TODO
    });

    it("disconnect from/disables the node", () => {
        // TODO
        // TODO Also include validation that the session is closed correctly on the device side on session close and
        //  all subscriptions ended and such
    });

    describe("orphaned peer cleanup", () => {
        it("uncommissioned node from incomplete commissioning persists across restart", async () => {
            // *** SETUP ***

            await using site = new MockSite();
            const { controller, device } = await site.addUncommissionedPair();
            const { discriminator } = device.state.commissioning;

            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            // *** DISCOVER WITHOUT COMMISSIONING ***

            // Discover device but do not commission it - this creates an uncommissioned peer node and
            // persists its discoveredAt to storage
            await MockTime.resolve(
                controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(90) }),
                { macrotasks: true },
            );

            controllerCrypto.entropic = deviceCrypto.entropic = false;

            expect(controller.peers.size).equals(1);
            const peer1 = controller.peers.get("peer1")!;
            expect(peer1).not.undefined;
            expect(peer1.state.commissioning.peerAddress).undefined; // Not commissioned
            expect(peer1.state.commissioning.discoveredAt).not.undefined; // Persisted

            // *** RESTART ***

            await site.close();

            // Recreate the controller with the same storage (same id + index)
            const controllerB = await site.addNode(undefined, { id: "controller1", index: 1 });

            // The uncommissioned node must have survived: its discoveredAt was written to persistent
            // storage during discovery, so it is restored exactly as an uncommissioned peer
            expect(controllerB.peers.size).equals(1);
            const peer1b = controllerB.peers.get("peer1")!;
            expect(peer1b).not.undefined;
            expect(peer1b.state.commissioning.peerAddress).undefined; // Still uncommissioned
            expect(peer1b.state.commissioning.discoveredAt).not.undefined;
        });

        it("culls uncommissioned nodes after TTL expires even when commissioned nodes are present", async () => {
            // *** SETUP ***

            await using site = new MockSite();

            // Commission first pair (peer1 - commissioned, 1 address with no discoveredAt on the
            // address record - this is the condition that triggered the early-return bug)
            const { controller } = await site.addCommissionedPair();

            // Add a second device to discover without commissioning
            const device2 = await site.addDevice({ index: 3 });

            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device2.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            const { discriminator } = device2.state.commissioning;
            const discovered = await MockTime.resolve(
                controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(90) }),
                { macrotasks: true },
            );

            controllerCrypto.entropic = deviceCrypto.entropic = false;

            expect(discovered.length).equals(1);
            const peer2 = discovered[0];
            expect(peer2.state.commissioning.peerAddress).undefined; // Uncommissioned
            expect(controller.peers.size).equals(2); // peer1 (commissioned) + peer2 (uncommissioned)

            // *** WAIT FOR EXPIRATION ***

            // The expiration timer fires every 1 minute and culls uncommissioned nodes whose TTL
            // has expired (default TTL = 15 min from discoveredAt).  Iterate until peer2 is gone.
            // Without the return→continue fix, peer1 (commissioned, 1 address) would cause the
            // expiration loop to exit early and peer2 would never be culled.
            const peer2Destroyed = new Promise<void>(resolve => peer2.lifecycle.destroyed.once(() => resolve()));
            await MockTime.resolve(peer2Destroyed);

            // *** VALIDATE ***

            expect(controller.peers.size).equals(1);
            expect(controller.peers.get("peer1")).not.undefined; // commissioned peer survives
            expect(controller.peers.get(peer2.id)).undefined; // uncommissioned peer was culled
        });

        it("does not cull an uncommissioned node while runCommissioning is in flight", async () => {
            // *** SETUP ***

            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const device2 = await site.addDevice({ index: 3 });
            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device2.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            const { discriminator } = device2.state.commissioning;
            const discovered = await MockTime.resolve(
                controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(90) }),
                { macrotasks: true },
            );
            controllerCrypto.entropic = deviceCrypto.entropic = false;

            const peer2 = discovered[0];
            expect(peer2.state.commissioning.peerAddress).undefined;
            expect(controller.peers.size).equals(2);

            // *** RUN COMMISSIONING + EXPIRE ***

            // Backdate discoveredAt so the cull sees peer2 as expired immediately.
            await peer2.set({
                commissioning: { discoveredAt: Timestamp(Time.nowMs - Minutes(20)) },
            });

            let resolveInner!: () => void;
            const innerDone = new Promise<void>(resolve => {
                resolveInner = resolve;
            });
            const commissioning = controller.peers.runCommissioning(peer2, () => innerDone);

            // Advance past one expiration interval so the cull timer fires.  With the busy registry
            // in place, peer2 must survive the cull pass.
            await MockTime.advance(Minutes(2));
            await MockTime.yield3();

            expect(controller.peers.get(peer2.id)).not.undefined; // not culled while busy

            // *** RELEASE + VERIFY CULL ***

            resolveInner();
            await commissioning;

            // Now that the busy flag is cleared, the next cull pass must delete peer2.
            const peer2Destroyed = new Promise<void>(resolve => peer2.lifecycle.destroyed.once(() => resolve()));
            await MockTime.resolve(peer2Destroyed);

            expect(controller.peers.get(peer2.id)).undefined;
        });

        it("rejects parallel runCommissioning on the same node", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const device2 = await site.addDevice({ index: 3 });
            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device2.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            const { discriminator } = device2.state.commissioning;
            const discovered = await MockTime.resolve(
                controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(90) }),
                { macrotasks: true },
            );
            controllerCrypto.entropic = deviceCrypto.entropic = false;

            const peer2 = discovered[0];

            // First attempt holds the busy slot.  Second attempt on the same node must reject before fn runs so the
            // device side isn't hit by two concurrent commissioning flows.
            let resolveInner!: () => void;
            const first = controller.peers.runCommissioning(peer2, () => new Promise<void>(r => (resolveInner = r)));
            let secondRan = false;
            await expect(
                controller.peers.runCommissioning(peer2, () => {
                    secondRan = true;
                }),
            ).rejectedWith(FabricOperationInProgressError, /already in progress/);
            expect(secondRan).false;

            // Once the first finishes the slot frees and another attempt is permitted.
            resolveInner();
            await first;
            await controller.peers.runCommissioning(peer2, () => Promise.resolve());
        });

        it("skips reuse of nodes whose construction is closed", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const device2 = await site.addDevice({ index: 3 });
            const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
            const deviceCrypto = device2.env.get(Crypto) as MockCrypto;
            controllerCrypto.entropic = deviceCrypto.entropic = true;

            const { discriminator } = device2.state.commissioning;
            const discovered = await MockTime.resolve(
                controller.peers.discover({ longDiscriminator: discriminator, timeout: Seconds(90) }),
                { macrotasks: true },
            );
            controllerCrypto.entropic = deviceCrypto.entropic = false;

            const peer2 = discovered[0];
            const descriptor = RemoteDescriptor.fromLongForm(peer2.state.commissioning);

            const factory = controller.env.get(ClientNodeFactory);
            expect(factory.find(descriptor)).equals(peer2); // sanity: alive node is reused

            // Tear the node down.  After close completes the node is fully Destroyed and removed from the Peers
            // container, so factory.find must no longer return it.
            await peer2.delete();
            expect(factory.find(descriptor)).undefined;
        });

        it("prunes expired addresses from commissioned nodes", async () => {
            // *** SETUP ***

            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const peer1 = controller.peers.get("peer1")!;
            expect(peer1).not.undefined;

            const originalAddresses = peer1.state.commissioning.addresses!;
            expect(originalAddresses.length).equals(1);

            // *** ADD STALE ADDRESS ***

            // Add a second address with an expired TTL (discoveredAt 20 min ago, no explicit ttl so
            // DEFAULT_TTL of 15 min is used → already expired).
            const staleAddress = {
                type: "udp" as const,
                ip: "192.168.99.99",
                port: 5678,
                peripheralAddress: undefined,
                ttl: undefined,
                discoveredAt: Timestamp(Time.nowMs - Minutes(20)), // 20 min ago → past DEFAULT_TTL
            };

            await peer1.set({
                commissioning: {
                    addresses: [...originalAddresses, staleAddress],
                },
            });

            expect(peer1.state.commissioning.addresses!.length).equals(2);

            // *** WAIT FOR PRUNING ***

            // Advance time past one expiration interval so the timer fires and prunes the expired
            // address.  Without the { addresses } → { addresses: newAddresses } fix, the old full
            // list would be written back and no pruning would occur.
            await MockTime.advance(Minutes(2));
            // Allow async state update to complete
            await MockTime.yield3();

            // *** VALIDATE ***

            const updatedAddresses = peer1.state.commissioning.addresses!;
            expect(updatedAddresses.length).equals(1);
            const remainingAddress = updatedAddresses[0];
            expect(ServerAddress.isIp(remainingAddress) && remainingAddress.ip).equals(
                ServerAddress.isIp(originalAddresses[0]) && originalAddresses[0].ip,
            );
        });
    });

    describe("peer address allocation", () => {
        it("skips the controller's own node ID", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const fabric = controller.env.get(FabricAuthority).fabrics[0];
            const controllerNodeId = fabric.nodeId;

            // The commissioned device already got a node ID, so nextNodeId has advanced.
            // Reset it to the controller's own node ID to force a collision
            await controller.act(agent => {
                agent.get(ControllerBehavior).state.nextNodeId = controllerNodeId;
            });

            const address = await MockTime.resolve(
                controller.act(agent => agent.get(ControllerBehavior).allocatePeerAddress(fabric.fabricIndex)),
            );

            // Allocation must skip the controller's own node ID and also the commissioned device's
            expect(address.fabricIndex).equals(fabric.fabricIndex);
            expect(address.nodeId).not.equals(controllerNodeId);
            const peerNodeId = controller.peers.get("peer1")!.state.commissioning.peerAddress!.nodeId;
            expect(address.nodeId).not.equals(peerNodeId);
        });

        it("skips a previously allocated node ID", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();

            const fabric = controller.env.get(FabricAuthority).fabrics[0];

            const address1 = await MockTime.resolve(
                controller.act(agent => agent.get(ControllerBehavior).allocatePeerAddress(fabric.fabricIndex)),
            );

            const address2 = await MockTime.resolve(
                controller.act(agent => agent.get(ControllerBehavior).allocatePeerAddress(fabric.fabricIndex)),
            );

            // Successive allocations must produce distinct node IDs
            expect(address1.fabricIndex).equals(fabric.fabricIndex);
            expect(address2.fabricIndex).equals(fabric.fabricIndex);
            expect(address1.nodeId).not.equals(address2.nodeId);
            // And neither should be the controller's own node ID
            expect(address1.nodeId).not.equals(fabric.nodeId);
            expect(address2.nodeId).not.equals(fabric.nodeId);
        });
    });

    describe("peerAddress resilience", () => {
        // Closing a ServerNode transitions ServerNodeStore.construction to "Closing" before the destructor releases
        // child stores.  Pre-fix, peerAddress fell back to the storage layer via this.store, which would assert
        // through to clientStores and throw [destroyed-dependency].  toString() (used in error message construction
        // throughout Behaviors and Endpoint) then re-threw, masking the original cause.
        it("peerAddress survives ServerNode shutdown via cache", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = controller.peers.get("peer1")!;
            expect(peer1).not.undefined;

            const cachedAddress = peer1.peerAddress;
            expect(cachedAddress).not.undefined;

            await MockTime.resolve(controller.close(), { macrotasks: true });

            expect(() => peer1.peerAddress).not.throws();
            expect(peer1.peerAddress).deep.equals(cachedAddress);
            expect(() => peer1.toString()).not.throws();
        });

        // Behaviors.close() leaves the augmented endpoint.state[id] descriptors in place so that paths reusing the
        // Behaviors instance (e.g. factory reset) can re-activate.  Post-close access must therefore not re-enter
        // #backingFor and throw BehaviorInitializationError - the getter checks the construction status and returns
        // undefined once the endpoint is tearing down.
        it("endpoint.state[behaviorId] returns undefined after close", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = controller.peers.get("peer1")!;

            expect(peer1.state.commissioning).not.undefined;

            await MockTime.resolve(controller.close(), { macrotasks: true });

            expect(() => peer1.state.commissioning).not.throws();
            expect(peer1.state.commissioning).to.be.undefined;
        });
    });

    describe("Schrödinger's cluster", () => {
        // A manufacturer-specific cluster the peer serves attribute data for but omits from its descriptor serverList.
        const NEO = 0x125dfc11 as ClusterId;
        const EP1 = EndpointNumber(1);

        // EP1's real serverList from EP1_STATE (identify, groups, onOff, scenesManagement, descriptor) - notably
        // without NEO.
        const EP1_SERVER_LIST = [3, 4, 6, 0x62, 0x1d];

        function attr(clusterId: ClusterId, attributeId: number, value: unknown, version: number): ReadResult.Report {
            return {
                kind: "attr-value",
                path: { endpointId: EP1, clusterId, attributeId: attributeId as AttributeId },
                value,
                version,
                tlv: TlvAny,
            };
        }

        function neoReports(version: number): ReadResult.Report[] {
            return [
                attr(NEO, ClusterRevision.id, 1, version),
                attr(NEO, FeatureMap.id, {}, version),
                attr(
                    NEO,
                    AttributeList.id,
                    [
                        0,
                        GeneratedCommandList.id,
                        AcceptedCommandList.id,
                        AttributeList.id,
                        FeatureMap.id,
                        ClusterRevision.id,
                    ],
                    version,
                ),
                attr(NEO, AcceptedCommandList.id, [], version),
                attr(NEO, GeneratedCommandList.id, [], version),
                attr(NEO, 0, 1234, version),
            ];
        }

        function descriptorServerListReport(version: number): ReadResult.Report[] {
            return [attr(Descriptor.id, Descriptor.attributes.serverList.id, EP1_SERVER_LIST, version)];
        }

        function descriptorServerListWithNeoReport(version: number): ReadResult.Report[] {
            return [attr(Descriptor.id, Descriptor.attributes.serverList.id, [...EP1_SERVER_LIST, NEO], version)];
        }

        // Like neoReports but with attribute 2 present in both the attribute list and the data — same featureMap.
        function neoReportsWithExtraAttr(version: number): ReadResult.Report[] {
            return [
                attr(NEO, ClusterRevision.id, 1, version),
                attr(NEO, FeatureMap.id, {}, version),
                attr(
                    NEO,
                    AttributeList.id,
                    [
                        0,
                        2,
                        GeneratedCommandList.id,
                        AcceptedCommandList.id,
                        AttributeList.id,
                        FeatureMap.id,
                        ClusterRevision.id,
                    ],
                    version,
                ),
                attr(NEO, AcceptedCommandList.id, [], version),
                attr(NEO, GeneratedCommandList.id, [], version),
                attr(NEO, 0, 1234, version),
                attr(NEO, 2, 5678, version),
            ];
        }

        // Like neoReports but at revision 2 — same featureMap, attribute list and command lists.
        function neoReportsAtRevision2(version: number): ReadResult.Report[] {
            return neoReports(version).map(report =>
                report.kind === "attr-value" && report.path.attributeId === ClusterRevision.id
                    ? { ...report, value: 2 }
                    : report,
            );
        }

        // Like neoReports but with an accepted command (1) added — same featureMap and attribute list.
        function neoReportsWithExtraCommand(version: number): ReadResult.Report[] {
            return [
                attr(NEO, ClusterRevision.id, 1, version),
                attr(NEO, FeatureMap.id, {}, version),
                attr(
                    NEO,
                    AttributeList.id,
                    [
                        0,
                        GeneratedCommandList.id,
                        AcceptedCommandList.id,
                        AttributeList.id,
                        FeatureMap.id,
                        ClusterRevision.id,
                    ],
                    version,
                ),
                attr(NEO, AcceptedCommandList.id, [1], version),
                attr(NEO, GeneratedCommandList.id, [], version),
                attr(NEO, 0, 1234, version),
            ];
        }

        async function* readResult(...chunks: ReadResult.Report[][]): ReadResult {
            for (const chunk of chunks) {
                yield chunk;
            }
        }

        async function drain(updates: AsyncGenerator<unknown>) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            for await (const _ of updates) {
            }
        }

        it("survives a re-interview where the descriptor precedes the absent cluster's data", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const structure = clientStructureOf(peer1);

            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoBehaviorId = () => {
                const endpoint = structure.endpointFor(EP1);
                return endpoint === undefined
                    ? undefined
                    : Object.values(endpoint.behaviors.supported).find(
                          type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                      )?.id;
            };

            // *** ESTABLISH SCHRÖDINGER STATE ***

            // First interaction delivers data for NEO while the descriptor omits it.  Because NEO isn't yet an active
            // behavior, it is kept (matches the startup loadCache path).
            await drain(structure.mutate(request, readResult(neoReports(10), descriptorServerListReport(10))));

            expect(neoBehaviorId(), "NEO should be active after the initial interaction").not.undefined;

            // *** RE-INTERVIEW ***

            // Full wildcard read where the descriptor chunk (serverList without NEO) arrives before NEO's attribute
            // data.  NEO must survive because the peer still serves its data.
            await drain(structure.mutate(request, readResult(descriptorServerListReport(11), neoReports(11))));

            expect(neoBehaviorId(), "NEO must survive a re-interview that serves its data").not.undefined;
        });

        it("survives a read that runs while the report carrying its data is still arriving", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoActive = () => {
                const endpoint = structure.endpointFor(EP1);
                return (
                    endpoint !== undefined &&
                    Object.values(endpoint.behaviors.supported).some(
                        type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                    )
                );
            };

            await drain(structure.mutate(request, readResult(neoReports(10), descriptorServerListReport(10))));
            expect(neoActive(), "NEO should be active after the initial interaction").true;

            // NEO's data, then OnOff's so NEO's update starts before the report pauses
            const neoApplied = createPromise<void>();
            const reportOpen = createPromise<void>();
            async function* report(): ReadResult {
                yield [...neoReports(11), attr(OnOff.id, OnOff.attributes.onOff.id, true, 11)];
                neoApplied.resolver();
                await reportOpen.promise;
                yield descriptorServerListReport(11);
            }

            const reporting = drain(structure.mutate(request, report()));
            await MockTime.resolve(neoApplied.promise);

            await drain(structure.mutate(request, readResult([])));

            reportOpen.resolver();
            await MockTime.resolve(reporting);

            expect(neoActive(), "the report carried NEO's data, so its descriptor must not delete NEO").true;
        });

        it("erases persisted storage when the peer genuinely drops the cluster", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoStorageKeys = () =>
                Object.keys(site.storageFor("controller1")).filter(key => key.includes(NEO.toString()));

            const neoActive = () => {
                const endpoint = structure.endpointFor(EP1);
                return (
                    endpoint !== undefined &&
                    Object.values(endpoint.behaviors.supported).some(
                        type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                    )
                );
            };

            // *** ESTABLISH AND PERSIST NEO ***

            await drain(structure.mutate(request, readResult(neoReports(10), descriptorServerListReport(10))));
            expect(neoActive(), "NEO should be active").true;
            expect(neoStorageKeys(), "NEO data should be persisted").not.empty;

            // *** PEER DROPS NEO ***

            // The descriptor still omits NEO and no attribute data is served this interaction, so NEO is genuinely
            // gone and must be removed from both memory and storage.
            await drain(structure.mutate(request, readResult(descriptorServerListReport(11))));

            expect(neoActive(), "NEO behavior should be dropped").false;
            expect(neoStorageKeys(), "NEO storage should be erased").empty;
        });

        it("drops a cluster whose store ended without a warning", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });
            await drain(structure.mutate(request, readResult(neoReports(10), descriptorServerListReport(10))));

            const nodeStore = controller.env.get(ServerNodeStore).clientStores.storeOf(peer1.id);
            await nodeStore?.storeForEndpointNumber(EP1).close();
            const warnings = await captureWarningsOf(() =>
                drain(structure.mutate(request, readResult(descriptorServerListReport(11)))),
            );

            expect(warnings.map(({ text }) => text)).deep.equals([]);
        });

        it("drops data of a new cluster on an endpoint whose store ended without a warning", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const nodeStore = controller.env.get(ServerNodeStore).clientStores.storeOf(peer1.id);
            await nodeStore?.storeForEndpointNumber(EP1).close();
            const warnings = await captureWarningsOf(() =>
                drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10)))),
            );

            expect(warnings.map(({ text }) => text)).deep.equals([]);
        });

        it("re-installs a cluster the peer drops and later serves again", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoActive = () => {
                const endpoint = structure.endpointFor(EP1);
                return (
                    endpoint !== undefined &&
                    Object.values(endpoint.behaviors.supported).some(
                        type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                    )
                );
            };

            // NEO present in serverList and serving data.
            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10))));
            expect(neoActive(), "NEO should be active initially").true;

            // Peer drops NEO: descriptor omits it and no data is served.
            await drain(structure.mutate(request, readResult(descriptorServerListReport(11))));
            expect(neoActive(), "NEO should be dropped").false;

            // Peer serves NEO again and lists it in the descriptor.  It must come back.
            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(12), neoReports(12))));
            expect(neoActive(), "NEO must be re-installed after the peer serves it again").true;
        });

        it("keeps the values of a cluster the peer serves again while the dropped behavior leaves", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10))));

            const behaviors = structure.endpointFor(EP1)!.behaviors;
            const drop = behaviors.drop.bind(behaviors);
            const dropping = createPromise<void>();
            const dropReleased = createPromise<void>();
            behaviors.drop = async (id: string) => {
                dropping.resolver();
                await dropReleased.promise;
                await drop(id);
            };

            const dropped = drain(structure.mutate(request, readResult(descriptorServerListReport(11))));
            await MockTime.resolve(dropping.promise);
            const served = drain(
                structure.mutate(request, readResult(descriptorServerListWithNeoReport(12), neoReports(12))),
            );
            await MockTime.resolve(Time.sleep("report runs", Seconds(1)), { macrotasks: true });
            dropReleased.resolver();
            await MockTime.resolve(dropped, { macrotasks: true });
            await MockTime.resolve(served, { macrotasks: true });

            const neoStorage = Object.entries(site.storageFor("controller1")).find(([key]) =>
                key.endsWith(`.${EP1}.${NEO}`),
            )?.[1];
            expect(neoStorage?.[0]).equals(1234);
        });

        it("keeps a cluster the peer serves again while the erase of the dropped cluster waits", async () => {
            await using site = new MockSite({ createStorageDriver: store => new BufferingStorageDriver(store) });
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });
            const buffer = controller.env.get(ClientCacheBuffer);

            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10))));

            const queueReleased = createPromise<void>();
            const queueHeld = buffer.clear(() => queueReleased.promise);
            const dropped = drain(structure.mutate(request, readResult(descriptorServerListReport(11))));
            await MockTime.resolve(Time.sleep("drop reaches the erase", Seconds(1)), { macrotasks: true });
            const served = drain(
                structure.mutate(request, readResult(descriptorServerListWithNeoReport(12), neoReports(12))),
            );
            await MockTime.resolve(Time.sleep("report runs", Seconds(1)), { macrotasks: true });
            queueReleased.resolver();
            await MockTime.resolve(Promise.all([queueHeld, dropped, served]), { macrotasks: true });
            await MockTime.resolve(buffer.flush());

            const behaviors = structure.endpointFor(EP1)!.behaviors;
            const neo = Object.values(behaviors.supported).find(
                type => (type as ClusterBehavior.Type).cluster?.id === NEO,
            );
            expect(neo !== undefined && behaviors.isActive(neo.id), "NEO must be active").true;
            const neoStorage = Object.entries(site.storageFor("controller1")).find(([key]) =>
                key.endsWith(`.${EP1}.${NEO}`),
            )?.[1];
            expect(neoStorage?.[0]).equals(1234);
        });

        it("rebuilds a cluster when the peer changes its attribute list without a feature change", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoType = () => {
                const endpoint = structure.endpointFor(EP1);
                return endpoint === undefined
                    ? undefined
                    : Object.values(endpoint.behaviors.supported).find(
                          type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                      );
            };

            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10))));
            const before = neoType();
            expect(before, "NEO should be active initially").not.undefined;
            const attributesBefore = structure.endpointFor(EP1)!.behaviors.elementsOf(before!).attributes.size;

            // Same featureMap, but the attribute list (and data) now include attribute 2.
            await drain(
                structure.mutate(
                    request,
                    readResult(descriptorServerListWithNeoReport(11), neoReportsWithExtraAttr(11)),
                ),
            );
            const after = neoType();
            expect(after, "NEO should remain active").not.undefined;
            expect(after, "behavior must be rebuilt to reflect the new attribute set").not.equals(before);
            expect(structure.endpointFor(EP1)!.behaviors.elementsOf(after!).attributes.size).equals(
                attributesBefore + 1,
            );
        });

        it("rebuilds a cluster when the peer changes its revision without a feature change", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoType = () => {
                const endpoint = structure.endpointFor(EP1);
                return endpoint === undefined
                    ? undefined
                    : (Object.values(endpoint.behaviors.supported).find(
                          type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                      ) as ClusterBehavior.Type | undefined);
            };

            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10))));
            const before = neoType();
            expect(before?.cluster.revision, "NEO should report the revision the peer sent").equals(1);

            // Same featureMap, attribute list and command lists, but the peer now reports revision 2.
            await drain(
                structure.mutate(request, readResult(descriptorServerListWithNeoReport(11), neoReportsAtRevision2(11))),
            );
            const after = neoType();
            expect(after, "behavior must be rebuilt to reflect the new revision").not.equals(before);
            expect(after?.cluster.revision, "NEO must report the new revision").equals(2);
        });

        it("keeps a cluster a wire batch carries data for though its descriptor omits it", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            await drain(structure.mutate(request, readResult(descriptorServerListReport(10))));

            const levelControlActive = () => {
                const endpoint = structure.endpointFor(EP1);
                return (
                    endpoint !== undefined &&
                    Object.values(endpoint.behaviors.supported).some(
                        type => (type as ClusterBehavior.Type).cluster?.id === LevelControl.id,
                    )
                );
            };

            const levelControl = (version: number) => ({
                kind: "update" as const,
                node: peer1.id,
                endpoint: EP1,
                version,
                behavior: "levelControl",
                changes: {
                    clusterRevision: 5,
                    featureMap: {},
                    attributeList: [0, 65528, 65529, 65531, 65532, 65533],
                    acceptedCommandList: [],
                    generatedCommandList: [],
                    currentLevel: 42,
                },
            });
            const descriptor = (version: number) => ({
                kind: "update" as const,
                node: peer1.id,
                endpoint: EP1,
                version,
                behavior: "descriptor",
                changes: { serverList: EP1_SERVER_LIST },
            });

            await structure.applyWireChanges([levelControl(11)]);
            expect(levelControlActive(), "the wire change installs LevelControl").true;

            await structure.applyWireChanges([levelControl(12), descriptor(12)]);
            expect(levelControlActive(), "the batch carried LevelControl's data").true;

            // The same descriptor without the data does delete it, so the batch above kept it for its data
            await structure.applyWireChanges([descriptor(13)]);
            expect(levelControlActive(), "a descriptor alone deletes LevelControl").false;
        });

        it("rebuilds a cluster when a wire change alters its revision", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            await drain(structure.mutate(request, readResult(descriptorServerListReport(10))));

            // LevelControl is absent from EP1's server list, so no protocol update seeds its store: the wire changes
            // below are its only input, as they are for a mirroring node
            const levelControlType = () => {
                const endpoint = structure.endpointFor(EP1);
                return endpoint === undefined
                    ? undefined
                    : (Object.values(endpoint.behaviors.supported).find(
                          type => (type as ClusterBehavior.Type).cluster?.id === 0x8,
                      ) as ClusterBehavior.Type | undefined);
            };

            const wireUpdate = (version: number, clusterRevision: number) => [
                {
                    kind: "update" as const,
                    node: peer1.id,
                    endpoint: EP1,
                    version,
                    behavior: "levelControl",
                    changes: {
                        clusterRevision,
                        featureMap: {},
                        attributeList: [0, 65528, 65529, 65531, 65532, 65533],
                        acceptedCommandList: [],
                        generatedCommandList: [],
                        currentLevel: clusterRevision === 5 ? 42 : 43,
                    },
                },
            ];

            await structure.applyWireChanges(wireUpdate(11, 5));
            const before = levelControlType();
            expect(before?.cluster.revision, "LevelControl should report the revision the wire change carried").equals(
                5,
            );

            await structure.applyWireChanges(wireUpdate(12, 6));
            const after = levelControlType();
            expect(after, "behavior must be rebuilt to reflect the new revision").not.equals(before);
            expect(after?.cluster.revision, "LevelControl must report the new revision").equals(6);

            // The value a wire change names must be the value that reads back
            const endpoint = structure.endpointFor(EP1)!;
            expect((endpoint.stateOf(after!) as { currentLevel?: number }).currentLevel).equals(43);
        });

        it("rebuilds a cluster when the peer changes its accepted command list without a feature change", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const structure = clientStructureOf(peer1);
            const request = Read({ attributes: [{}], fabricFilter: structure.cacheFabricFiltered });

            const neoType = () => {
                const endpoint = structure.endpointFor(EP1);
                return endpoint === undefined
                    ? undefined
                    : Object.values(endpoint.behaviors.supported).find(
                          type => (type as ClusterBehavior.Type).cluster?.id === NEO,
                      );
            };

            await drain(structure.mutate(request, readResult(descriptorServerListWithNeoReport(10), neoReports(10))));
            const before = neoType();
            expect(before, "NEO should be active initially").not.undefined;
            const commandsBefore = structure.endpointFor(EP1)!.behaviors.elementsOf(before!).commands.size;

            // Same featureMap and attribute list, but a new accepted command appears.
            await drain(
                structure.mutate(
                    request,
                    readResult(descriptorServerListWithNeoReport(11), neoReportsWithExtraCommand(11)),
                ),
            );
            const after = neoType();
            expect(after, "NEO should remain active").not.undefined;
            expect(after, "behavior must be rebuilt to reflect the new command set").not.equals(before);
            expect(structure.endpointFor(EP1)!.behaviors.elementsOf(after!).commands.size).equals(commandsBefore + 1);
        });
    });

    describe("endpoint numbers", () => {
        // Characterization
        it("accepts a peer endpoint whose number a local endpoint holds", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            await controller.add(OnOffLightDevice, { id: "local9", number: 9 });
            const peer1 = controller.peers.get("peer1")!;

            const peerEp9 = peer1.endpoints.require(9);

            expect(peer1.endpoints.for(9)).equals(peerEp9);
            expect(controller.endpoints.for(9)).not.equals(peerEp9);
        });

        it("builds the structure of a reported endpoint whose values it fails to persist, and warns once", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");

            using _failing = failCachePersists(peer1);

            const installed = new Promise<Endpoint>(resolve =>
                peer1.env
                    .get(ClientStructureEvents)
                    .clusterInstalled(OnOffClient)
                    .on(endpoint => {
                        if (endpoint.number === 5) {
                            resolve(endpoint);
                        }
                    }),
            );
            const warnings = await captureWarningsOf(async () => {
                await device.add(OnOffLightDevice, { id: "late5", number: 5 });
                await MockTime.resolve(installed);
            });

            expect(peer1.endpoints.for(5)?.stateOf(OnOffClient).onOff).equals(false);
            expect(warnings.filter(({ text }) => text.includes("failed locally"))).length(1);
            expect(warnings.filter(({ text }) => text.includes("Cache flush failed"))).length(0);
        });

        it("adopts an endpoint created by require() when the peer reports it", async () => {
            await using site = new MockSite();
            const { controller, device } = await site.addCommissionedPair();
            const peer1 = await subscribedPeer(controller, "peer1");
            const sizeBefore = peer1.parts.size;

            const required = peer1.endpoints.require(5);

            const installed = new Promise<Endpoint>(resolve =>
                peer1.env
                    .get(ClientStructureEvents)
                    .clusterInstalled(OnOffClient)
                    .on(endpoint => {
                        if (endpoint.number === 5) {
                            resolve(endpoint);
                        }
                    }),
            );
            await device.add(OnOffLightDevice, { id: "late5", number: 5 });
            const adopted = await MockTime.resolve(installed);

            expect(adopted).equals(required);
            expect(peer1.endpoints.for(5)).equals(required);
            expect(peer1.parts.size).equals(sizeBefore + 1);
            expect(required.stateOf(OnOffClient).onOff).equals(false);
        });

        it("requires the node itself for endpoint 0", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = controller.peers.get("peer1")!;

            expect(peer1.endpoints.require(0)).equals(peer1);
        });

        it("refuses a duplicate number in a hand-built peer structure", async () => {
            await using site = new MockSite();
            const { controller } = await site.addCommissionedPair();
            const peer1 = controller.peers.get("peer1")!;
            const peerEp7 = peer1.endpoints.require(7);

            const duplicate = new Endpoint({ id: "duplicate7", number: 7, type: peerEp7.type });

            expect(() => peer1.parts.add(duplicate)).throws(IdentityConflictError);
            expect(peer1.endpoints.for(7)).equals(peerEp7);
        });
    });
});

const GLOBAL_ATTRS = [0xfff8, 0xfff9, 0xfffb, 0xfffc, 0xfffd];

const PEER1_STATE = {
    parts: {},
    index: {},
    commissioning: {
        longIdleTimeOperatingMode: undefined,
        peerAddress: { fabricIndex: 1, nodeId: expect.BIGINT },
        addresses: [
            {
                type: "udp",
                ip: "abcd::2",
                port: 0x15a4,
                peripheralAddress: undefined,
                discoveredAt: undefined,
                ttl: undefined,
            },
            // {
            //     type: "udp",
            //     ip: "10.10.10.2",
            //     port: 0x15a4,
            //     peripheralAddress: undefined,
            //     discoveredAt: undefined,
            //     ttl: undefined,
            // },
        ],
        caseAuthenticatedTags: undefined,
        commissionedAt: expect.NUMBER,
        fabricIndexOnPeer: expect.NUMBER,
        discoveredAt: expect.NUMBER,
        onlineAt: undefined,
        offlineAt: undefined,
        ttl: undefined,
        deviceIdentifier: expect.STRING,
        hostname: expect.STRING,
        discriminator: 0x202,
        commissioningMode: 1,
        vendorId: 0xfff1,
        productId: 0x8000,
        deviceType: 0x100,
        deviceName: "Matter.js Test Product",
        rotatingIdentifier: undefined,
        pairingHint: 0x21,
        pairingInstructions: undefined,
        advertisedIntervals: undefined,
        tcpUnsupported: undefined,
        reportedSessionParameters: {
            activeInterval: 300,
            activeThreshold: 4000,
            dataModelRevision: Specification.DATA_MODEL_REVISION,
            idleInterval: 500,
            interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
            maxPathsPerInvoke: 10,
            maxTcpMessageSize: undefined,
            specificationVersion: Specification.SPECIFICATION_VERSION,
            supportedTransports: {
                tcpClient: false,
                tcpServer: false,
            },
        },
        tcpSupport: undefined,
    },
    network: {
        autoSubscribe: true,
        autoStateInitialize: undefined,
        isDisabled: false,
        port: undefined,
        operationalPort: -1,
        defaultSubscription: undefined,
        maxEventNumber: 3n,
        transportPreference: undefined,
    },
    basicInformation: {
        clusterRevision: 6,
        configurationVersion: 1,
        dataModelRevision: Specification.DATA_MODEL_REVISION,
        vendorName: "Matter.js Test Vendor",
        vendorId: 0xfff1,
        productName: "Matter.js Test Product",
        productId: 0x8000,
        nodeLabel: "Matter.js Test Product",
        location: "XX",
        hardwareVersion: 0,
        hardwareVersionString: "0",
        softwareVersion: 0,
        softwareVersionString: "0",
        manufacturingDate: undefined,
        partNumber: undefined,
        productUrl: undefined,
        productLabel: "Matter.js Test Product",
        serialNumber: undefined,
        localConfigDisabled: undefined,
        reachable: undefined,
        uniqueId: expect.STRING,
        capabilityMinima: {
            caseSessionsPerFabric: 3,
            subscriptionsPerFabric: 3,
            simultaneousInvocationsSupported: 20,
            simultaneousWritesSupported: 20,
            readPathsSupported: 20,
            subscribePathsSupported: 20,
        },
        productAppearance: undefined,
        specificationVersion: Specification.SPECIFICATION_VERSION,
        maxPathsPerInvoke: 10,
        featureMap: {},
        attributeList: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0xe, 0x12, 0x13, 0x15, 0x16, 0x18, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [],
        generatedCommandList: [],
    },
    accessControl: {
        clusterRevision: 3,
        featureMap: { extension: true, managedDevice: false, auxiliary: true },
        acl: [
            {
                privilege: 5,
                authMode: 2,
                subjects: [expect.BIGINT],
                targets: null,
                auxiliaryType: undefined,
                fabricIndex: 1,
            },
        ],
        extension: [],
        auxiliaryAcl: [],
        subjectsPerAccessControlEntry: 4,
        targetsPerAccessControlEntry: 4,
        accessControlEntriesPerFabric: 4,
        commissioningArl: undefined,
        arl: undefined,
        attributeList: [0, 1, 2, 3, 4, 7, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [],
        generatedCommandList: [],
    },
    groupKeyManagement: {
        clusterRevision: 4,
        featureMap: { cacheAndSync: false, groupcast: false },
        groupKeyMap: [],
        groupTable: [],
        maxGroupsPerFabric: 0x16,
        maxGroupKeysPerFabric: 0x14,
        groupcastAdoption: undefined,
        attributeList: [0, 1, 2, 3, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 1, 3, 4],
        generatedCommandList: [2, 5],
    },
    groupcast: {
        clusterRevision: 1,
        featureMap: { listener: true, sender: true, perGroup: true },
        membership: [],
        maxMembershipCount: 44,
        maxMcastAddrCount: 44,
        usedMcastAddrCount: 0,
        fabricUnderTest: 0,
        attributeList: [0, 1, 2, 3, 4, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 1, 3, 4, 5],
        generatedCommandList: [2],
    },
    generalCommissioning: {
        clusterRevision: 2,
        featureMap: { termsAndConditions: false, networkRecovery: false },
        breadcrumb: 0,
        basicCommissioningInfo: { failSafeExpiryLengthSeconds: 0x3c, maxCumulativeFailsafeSeconds: 0x384 },
        regulatoryConfig: 2,
        locationCapability: 2,
        supportsConcurrentConnection: true,
        isCommissioningWithoutPower: undefined,
        networkRecoveryReason: undefined,
        recoveryIdentifier: undefined,
        tcAcceptedVersion: undefined,
        tcMinRequiredVersion: undefined,
        tcAcknowledgements: undefined,
        tcAcknowledgementsRequired: undefined,
        tcUpdateDeadline: undefined,
        attributeList: [0, 1, 2, 3, 4, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 2, 4],
        generatedCommandList: [1, 3, 5],
    },
    administratorCommissioning: {
        clusterRevision: 1,
        featureMap: { basic: false },
        windowStatus: 0,
        adminFabricIndex: null,
        adminVendorId: null,
        attributeList: [0, 1, 2, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 2],
        generatedCommandList: [],
    },
    operationalCredentials: {
        clusterRevision: 2,
        nocs: [
            {
                noc: expect.BYTES,
                icac: null,
                fabricIndex: 1,
                vvsc: undefined,
            },
        ],
        fabrics: [
            {
                rootPublicKey: expect.BYTES,
                vendorId: 0xfff1,
                vidVerificationStatement: undefined,
                fabricId: 0x1n,
                nodeId: expect.BIGINT,
                label: "matter.js",
                fabricIndex: 1,
            },
        ],
        supportedFabrics: 0xfe,
        commissionedFabrics: 1,
        trustedRootCertificates: [expect.BYTES],
        currentFabricIndex: 1,
        featureMap: {},
        attributeList: [0, 1, 2, 3, 4, 5, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 2, 4, 6, 7, 9, 10, 0xb, 0xc, 0xd],
        generatedCommandList: [1, 3, 5, 8, 0xe],
    },
    generalDiagnostics: {
        clusterRevision: 3,
        featureMap: { dataModelTest: true },
        networkInterfaces: [
            {
                name: "fake0",
                isOperational: true,
                offPremiseServicesReachableIPv4: null,
                offPremiseServicesReachableIPv6: null,
                hardwareAddress: b$`001122334402`,
                iPv4Addresses: [b$`0a0a0a02`],
                iPv6Addresses: [b$`abcd0000000000000000000000000002`],
                type: 2,
            },
        ],
        rebootCount: 1,
        upTime: expect.NUMBER,
        totalOperationalHours: 0,
        bootReason: undefined,
        activeHardwareFaults: undefined,
        activeRadioFaults: undefined,
        activeNetworkFaults: undefined,
        testEventTriggersEnabled: false,
        doNotUse: undefined,
        deviceLoadStatus: expect.IGNORE,
        attributeList: [0, 1, 2, 3, 8, 10, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 1, 3],
        generatedCommandList: [2, 4],
    },
    descriptor: {
        clusterRevision: 3,
        endpointUniqueId: undefined,
        featureMap: { tagList: false },
        deviceTypeList: [{ deviceType: 0x16, revision: 5 }],
        serverList: [0x1f, 0x28, 0x30, 0x33, 0x3c, 0x3e, 0x3f, 0x65, 0x1d],
        clientList: [],
        partsList: [1],
        tagList: undefined,
        attributeList: [0, 1, 2, 3, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [],
        generatedCommandList: [],
    },
};

const EP1_STATE = {
    identify: {
        clusterRevision: 6,
        identifyTime: 0,
        identifyType: 0,
        featureMap: {},
        attributeList: [0, 1, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 0x40],
        generatedCommandList: [],
    },
    groups: {
        clusterRevision: 4,
        featureMap: { groupNames: true },
        nameSupport: { groupNames: true },
        attributeList: [0, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 1, 2, 3, 4, 5],
        generatedCommandList: [0, 1, 2, 3],
    },
    onOff: {
        clusterRevision: 6,
        featureMap: { lighting: true, deadFrontBehavior: false, offOnly: false },
        onOff: false,
        globalSceneControl: false,
        onTime: 0,
        offWaitTime: 0,
        startUpOnOff: null,
        attributeList: [0, 0x4000, 0x4001, 0x4002, 0x4003, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [0, 1, 2, 0x40, 0x41, 0x42],
        generatedCommandList: [],
    },
    descriptor: {
        clusterRevision: 3,
        featureMap: { tagList: false },
        deviceTypeList: [{ deviceType: 0x100, revision: 4 }],
        endpointUniqueId: undefined,
        serverList: [3, 4, 6, 0x62, 0x1d],
        clientList: [],
        partsList: [],
        tagList: undefined,
        attributeList: [0, 1, 2, 3, ...GLOBAL_ATTRS],
        eventList: undefined,
        acceptedCommandList: [],
        generatedCommandList: [],
    },
    scenesManagement: {
        acceptedCommandList: [0, 1, 2, 3, 4, 5, 6, 64],
        attributeList: [1, 2, ...GLOBAL_ATTRS],
        clusterRevision: 1,
        fabricSceneInfo: [],
        featureMap: {
            sceneNames: true,
        },
        generatedCommandList: [0, 1, 2, 3, 4, 6, 64],
        sceneTableSize: 128,
        doNotUse: undefined,
        eventList: undefined,
    },
};
