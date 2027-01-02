/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type InteractionClient, NodeDiscoveryType } from "#cluster/client/InteractionClient.js";
import {
    type ClassExtends,
    Crypto,
    type Duration,
    Environment,
    ImplementationError,
    Logger,
    MatterAggregateError,
    MatterError,
    Minutes,
    Observable,
    ObserverGroup,
    Seconds,
    type ServerAddress,
    UnexpectedDataError,
    nextEmitOf,
} from "@matter/general";
import {
    ChangeNotificationService,
    ContinuousDiscovery,
    type Endpoint,
    NetworkClient,
    Node,
    RemoteDescriptor,
    type ServerNode,
    SoftwareUpdateManager,
} from "@matter/node";
import { OperationalCredentialsClient } from "@matter/node/behaviors/operational-credentials";
import type { OtaProviderEndpoint } from "@matter/node/endpoints/ota-provider";
import {
    type ActiveSessionInformation,
    Ble,
    type CertificateAuthority,
    type CommissionableDevice,
    type CommissionableDeviceIdentifiers,
    type CommissioningOptions,
    type ControllerCommissioningFlow,
    type DiscoveryData,
    type Fabric,
    type FabricGroups,
    FabricLabelConflictError,
    type NodeSession,
    PeerSet,
    type SecureSession,
    Session,
    SessionManager,
} from "@matter/protocol";
import {
    type CaseAuthenticatedTag,
    type DiscoveryCapabilitiesBitmap,
    type FabricId,
    type FabricIndex,
    type NodeId,
    StatusResponseError,
    type TypeFromPartialBitSchema,
    type VendorId,
} from "@matter/types";
import type { BasicInformation } from "@matter/types/clusters/basic-information";
import { OperationalCredentials } from "@matter/types/clusters/operational-credentials";
import { type CommissioningControllerNodeOptions, NodeStates, PairedNode } from "./device/PairedNode.js";
import { MatterController, type PairedNodeDetails } from "./MatterController.js";

const logger = new Logger("CommissioningController");

// Shared helpers used by both CommissioningController and PaseCommissioner.

function discoveryKey(
    identifierData: CommissionableDeviceIdentifiers,
    discoveryCapabilities: TypeFromPartialBitSchema<typeof DiscoveryCapabilitiesBitmap> | undefined,
) {
    return JSON.stringify({ id: identifierData, caps: discoveryCapabilities });
}

/**
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export async function runDiscoverCommissionableDevices(
    node: ServerNode,
    identifierData: CommissionableDeviceIdentifiers,
    discoveryCapabilities: TypeFromPartialBitSchema<typeof DiscoveryCapabilitiesBitmap> | undefined,
    discoveredCallback: ((device: CommissionableDevice) => void) | undefined,
    timeout: Duration,
    activeDiscoveries: Map<string, ContinuousDiscovery>,
): Promise<CommissionableDevice[]> {
    const key = discoveryKey(identifierData, discoveryCapabilities);
    const discovery = new ContinuousDiscovery(node, {
        ...identifierData,
        timeout,
        discoveryCapabilities,
    });
    const results = Array<CommissionableDevice>();
    const seen = new Set<string>();
    discovery.discovered.on(discoveredNode => {
        const device = RemoteDescriptor.fromLongForm(discoveredNode.state.commissioning) as CommissionableDevice;
        const id = device.deviceIdentifier ?? JSON.stringify(discoveredNode.state.commissioning.addresses ?? []);
        if (!seen.has(id)) {
            seen.add(id);
            results.push(device);
            discoveredCallback?.(device);
        }
    });
    activeDiscoveries.set(key, discovery);
    try {
        await discovery;
        return results;
    } finally {
        activeDiscoveries.delete(key);
    }
}

/**
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export function cancelDiscoverCommissionableDevices(
    identifierData: CommissionableDeviceIdentifiers,
    discoveryCapabilities: TypeFromPartialBitSchema<typeof DiscoveryCapabilitiesBitmap> | undefined,
    activeDiscoveries: Map<string, ContinuousDiscovery>,
) {
    activeDiscoveries.get(discoveryKey(identifierData, discoveryCapabilities))?.stop();
}

// TODO how to enhance "getting devices" as API? Or is getDevices() enough?
// TODO decline using setRoot*Cluster
// TODO Decline cluster access after announced/paired

/**
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export type ControllerEnvironmentOptions = {
    /**
     * Environment to register the node with on start()
     */
    readonly environment: Environment;

    /**
     * Unique id to register to node.
     */
    readonly id: string;
};

/**
 * Constructor options for the CommissioningController class
 *
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export type CommissioningControllerOptions = CommissioningControllerNodeOptions & {
    /**
     * Local port number to use for the UDP interface. By default, a random port number will be generated
     * (strongly recommended!).
     */
    readonly localPort?: number;

    /** Listening address for IPv4. By default, the interface will listen on all IPv4 addresses. */
    readonly listeningAddressIpv4?: string;

    /** Listening address for IPv6. By default, the interface will listen on all IPv6 addresses. */
    readonly listeningAddressIpv6?: string;

    /**
     * If set to false, the controller will not connect to any device on startup. You need to use connectNode() or
     * connect() to connect to the relevant nodes in this case. Else all nodes are connected on startup.
     * */
    readonly autoConnect?: boolean;

    /** Admin Vendor ID used for all commissioning operations. Cannot be changed afterward. Default: 0xFFF1 */
    readonly adminVendorId?: VendorId;

    /**
     * Controller own Fabric ID used to initialize the Controller the first time and to generate the Root certificate.
     * Cannot be changed afterward.
     * Default: 1
     */
    readonly adminFabricId?: FabricId;

    /**
     * Fabric Index used to initialize the Controller the first time. Cannot be changed afterward.
     * Default: 1
     */
    readonly adminFabricIndex?: FabricIndex;

    /**
     * CASE Authenticated Tags used to initialize the Controller the first time. Cannot be changed afterward.
     * Maximum 3 tags are supported.
     *
     * They are written into the controller's own NOC. The same value is also the default for the per-node
     * `caseAuthenticatedTags` option, which is stored but not applied yet; the CATs of a peer come from its NOC.
     */
    readonly caseAuthenticatedTags?: CaseAuthenticatedTag[];

    /**
     * The Fabric Label to set for the commissioned devices. The #label is used for users to identify the admin.
     * The maximum length is 32 bytes in UTF-8.
     * The value will automatically be checked on connection to a node and updated if necessary.
     */
    readonly adminFabricLabel: string;

    /**
     * When used with the new API Environment set the environment here and the CommissioningServer will self-register
     * on the environment when you call start().
     */
    readonly environment: ControllerEnvironmentOptions;

    /**
     * The NodeId of the root node to use for the controller. This is only needed if a special NodeId needs to be used
     * but certificates should be self-generated. By default, a random operational ID is generated.
     */
    readonly rootNodeId?: NodeId;

    /**
     * If provided this Certificate Authority instance is used to fetch or get all relevant certificates for the
     * Controller. If not provided a new Certificate Authority instance is created and certificates will be self-generated.
     */
    readonly rootCertificateAuthority?: CertificateAuthority;

    /**
     * If provided this Fabric instance is used for this controller. The instance need to be in sync with the provided
     * or stored certificate authority. If provided then rootFabricId, rootFabricIndex and rootFabricLabel are ignored.
     */
    readonly rootFabric?: Fabric;

    /**
     * Enable the OTA provider endpoint on the controller node. This enabled OTA management and allows connected nodes
     * to download OTA updates.
     */
    readonly enableOtaProvider?: boolean;

    /**
     * Enable TCP transport. true = both incoming+outgoing. Default: false (UDP only).
     */
    readonly tcp?: boolean | { incoming?: boolean; outgoing?: boolean };

    /**
     * Preferred transport for outgoing connections. Default: "udp".
     */
    readonly transportPreference?: "tcp" | "udp";

    /**
     * Interval at which state cached for commissioned nodes is flushed to storage. Defaults to the interval the
     * storage driver asks for. Set to `Instant` to disable buffering and persist every change immediately.
     */
    readonly clientCacheFlushInterval?: Duration;

    /**
     * Options for the BasicInformation cluster of the Controller node.
     * The vendorId is determined by the adminVendorId!
     */
    readonly basicInformation?: Partial<Omit<BasicInformation.Attributes, "vendorId">>;
};

/**
 * Configuration for performing discovery + commissioning in one step.
 * Kept in the legacy matter.js package; new code uses {@link CommissioningDiscovery.Options} directly.
 *
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export interface DiscoveryAndCommissioningOptions extends CommissioningOptions {
    /** Discovery related options. */
    discovery: (
        | {
              /**
               * Device identifiers (Short or Long Discriminator, Product/Vendor-Ids, Device-type or a pre-discovered
               * instance Id, or "nothing" to discover all commissionable matter devices) to use for discovery.
               * If the property commissionableDevice is provided this property is ignored.
               */
              identifierData: CommissionableDeviceIdentifiers;
          }
        | {
              /**
               * Commissionable device object returned by a discovery run.
               * If this property is provided then identifierData and knownAddress are ignored.
               */
              commissionableDevice: CommissionableDevice;
          }
    ) & {
        /**
         * Discovery capabilities to use for discovery. These are included in the QR code normally and defined if BLE
         * is supported for initial commissioning.
         */
        discoveryCapabilities?: TypeFromPartialBitSchema<typeof DiscoveryCapabilitiesBitmap>;

        /**
         * Known address of the device to use for discovery. if this is set this will be tried first before discovering
         * the device.
         */
        knownAddress?: ServerAddress;

        /** Timeout in seconds for the discovery process. Default: 30 seconds */
        timeout?: Duration;
    };
}

/**
 * Options needed to commission a new node
 *
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export type NodeCommissioningOptions = CommissioningControllerNodeOptions & {
    commissioning: Omit<DiscoveryAndCommissioningOptions, "fabric" | "discovery" | "passcode">;
    discovery: DiscoveryAndCommissioningOptions["discovery"];
    passcode: number;
};

/**
 * Controller class to commission and connect multiple nodes into one fabric.
 *
 * @deprecated Scheduled for removal in 0.19.  Part of the legacy controller API superseded by `ClientNode` in `@matter/node`.
 */
export class CommissioningController {
    #crypto: Crypto;
    #started = false;
    #ipv4Disabled?: boolean;
    readonly #listeningAddressIpv4?: string;
    readonly #listeningAddressIpv6?: string;

    readonly #options: CommissioningControllerOptions;
    #id: string;

    #environment: Environment; // Set when the new API was initialized correctly

    #controllerInstance?: MatterController;
    readonly #initializedNodes = new Map<string, PairedNode>();
    readonly #nodeChangeObservers = new Map<string, Observable<[changes: ChangeNotificationService.Change]>>();
    readonly #nodeUpdateLabelHandlers = new Map<NodeId, (nodeState: NodeStates) => Promise<void>>();
    readonly #observers = new ObserverGroup();
    readonly #endpointsToPeers = new WeakMap<Endpoint, string>();
    // Keyed by JSON-stringified identifier so cancelCommissionableDeviceDiscovery() can look up active discoveries.
    readonly #activeDiscoveries = new Map<string, ContinuousDiscovery>();

    /**
     * Creates a new CommissioningController instance
     *
     * @param options The options for the CommissioningController
     */
    constructor(options: CommissioningControllerOptions) {
        if (options.environment === undefined) {
            throw new ImplementationError("Initialization not done. Add the controller to the MatterServer first.");
        }

        const { environment, id } = options.environment;
        this.#environment = new Environment(id, environment);
        this.#id = id;

        this.#options = options;
        this.#crypto = this.#environment.get(Crypto);
        this.#crypto.reportUsage();
    }

    /** Returns the controller node instance. Throws an error when called before start() or after close(). */
    get node(): ServerNode {
        return this.#assertControllerIsStarted().node;
    }

    /**
     * Returns the OTA provider endpoint on the controller node, if enabled and controller node was started.
     * Else throws an error.
     */
    get otaProvider(): Endpoint<OtaProviderEndpoint> {
        return this.#assertControllerIsStarted().node.endpoints.for("ota-provider") as Endpoint<OtaProviderEndpoint>;
    }

    get crypto() {
        return this.#crypto;
    }

    get nodeId() {
        return this.#controllerInstance?.nodeId;
    }

    /** Returns the configuration data needed to create a PASE commissioner, e.g. in a mobile app. */
    get paseCommissionerConfig() {
        const controller = this.#assertControllerIsStarted(
            "The CommissioningController needs to be started to get the PASE commissioner data.",
        );
        const { caConfig, fabricConfig: fabricData } = controller;
        return {
            caConfig,
            fabricData,
        };
    }

    #assertControllerIsStarted(errorText?: string) {
        if (this.#controllerInstance === undefined) {
            throw new ImplementationError(
                errorText ?? "Controller instance not yet started. Please call start() first.",
            );
        }
        return this.#controllerInstance;
    }

    /** Internal method to initialize a MatterController instance. */
    async #initializeController() {
        if (this.#controllerInstance !== undefined) {
            return this.#controllerInstance;
        }
        const {
            localPort,
            adminFabricId,
            adminVendorId,
            adminFabricIndex,
            caseAuthenticatedTags,
            adminFabricLabel,
            rootNodeId,
            rootCertificateAuthority,
            rootFabric,
            enableOtaProvider,
            basicInformation = {},
            clientCacheFlushInterval,
        } = this.#options;

        // Initialize the Storage in a compatible way for the legacy API and new style for new API
        // TODO: clean this up when we really implement ControllerNode/ClientNode concepts in new API
        const controller = await MatterController.create({
            id: this.#id,
            adminVendorId,
            adminFabricId,
            adminFabricIndex,
            caseAuthenticatedTags,
            adminFabricLabel,
            rootNodeId,
            rootCertificateAuthority,
            rootFabric,
            ble: !!(this.#environment.maybeGet(Ble) ?? Environment.default.maybeGet(Ble)),
            tcp: this.#options.tcp,
            transportPreference: this.#options.transportPreference,
            ipv4: !this.#ipv4Disabled,
            listeningAddressIpv4: this.#listeningAddressIpv4,
            listeningAddressIpv6: this.#listeningAddressIpv6,
            localPort,
            environment: this.#environment,
            enableOtaProvider,
            basicInformation,
            clientCacheFlushInterval,
        });

        // Sync state for all peers before start
        for (const peer of controller.node.peers) {
            if (!peer.lifecycle.isCommissioned) {
                continue;
            }
            const autoSubscribe = !!this.#options.autoSubscribe;
            try {
                await MatterAggregateError.settleSeries(
                    [
                        () => (this.#options.autoConnect === false ? peer.disable() : undefined),
                        () =>
                            autoSubscribe === peer.stateOf(NetworkClient).autoSubscribe
                                ? undefined
                                : peer.set({ network: { autoSubscribe } }),
                    ],
                    `Error applying the connection options to ${peer}`,
                );
            } catch (error) {
                logger.warn(error);
            }
        }

        return controller;
    }

    /**
     * Commissions/Pairs a new device into the controller fabric. The method returns the NodeId of the commissioned
     * node on success.
     */
    async commissionNode(
        nodeOptions: NodeCommissioningOptions,
        commissionOptions?: {
            connectNodeAfterCommissioning?: boolean;
            commissioningFlowImpl?: ClassExtends<ControllerCommissioningFlow>;
        },
    ) {
        const controller = this.#assertControllerIsStarted();

        const { connectNodeAfterCommissioning = true, commissioningFlowImpl } = commissionOptions ?? {};

        // If OTA is enabled on the controller and no custom OTA provider location is provided, set it to the controller node
        if (
            this.#options.enableOtaProvider &&
            nodeOptions.commissioning.otaUpdateProviderLocation === undefined &&
            this.otaProvider.stateOf(SoftwareUpdateManager).announceAsDefaultProvider
        ) {
            nodeOptions.commissioning.otaUpdateProviderLocation = {
                nodeId: this.fabric.rootNodeId,
                endpoint: this.otaProvider.number,
            };
        }

        // Apply controller-level caseAuthenticatedTags default when not specified per-node
        const nodeOptionsWithDefaults: NodeCommissioningOptions = {
            caseAuthenticatedTags: this.#options.caseAuthenticatedTags,
            ...nodeOptions,
        };

        const nodeId = await controller.commission(nodeOptionsWithDefaults, { commissioningFlowImpl });

        if (connectNodeAfterCommissioning) {
            const node = await this.#createPairedNode(nodeId, {
                ...nodeOptions,
                autoSubscribe: nodeOptions.autoSubscribe ?? this.#options.autoSubscribe,
                subscribeMinIntervalFloorSeconds:
                    nodeOptions.subscribeMinIntervalFloorSeconds ?? this.#options.subscribeMinIntervalFloorSeconds,
                subscribeMaxIntervalCeilingSeconds:
                    nodeOptions.subscribeMaxIntervalCeilingSeconds ?? this.#options.subscribeMaxIntervalCeilingSeconds,
            });
            if (!node.initialized) {
                await nextEmitOf(node.events.initialized);
            }
        }

        return nodeId;
    }

    connectPaseChannel(nodeOptions: NodeCommissioningOptions): Promise<NodeSession> {
        const controller = this.#assertControllerIsStarted();

        return controller.connectPaseChannel(nodeOptions);
    }

    /**
     * Completes the commissioning process for a node when the initial commissioning process was done by a PASE
     * commissioner. This method should be called to discover the device operational and complete the commissioning
     * process.
     */
    completeCommissioningForNode(peerNodeId: NodeId, discoveryData?: DiscoveryData) {
        const controller = this.#assertControllerIsStarted();
        return controller.completeCommissioning(peerNodeId, discoveryData);
    }

    /** Check if a given node id is commissioned on this controller. */
    isNodeCommissioned(nodeId: NodeId) {
        const controller = this.#assertControllerIsStarted();
        return controller.getCommissionedNodes().includes(nodeId) ?? false;
    }

    #pairedNodeForNodeId(nodeId: NodeId) {
        const controller = this.#assertControllerIsStarted();
        const peerId = controller.node.peers.get(controller.fabric.addressOf(nodeId))?.id;
        if (peerId === undefined) {
            return undefined;
        }
        const node = this.#initializedNodes.get(peerId);
        if (node?.isClosed) {
            this.#initializedNodes.delete(peerId);
            this.#nodeChangeObservers.delete(peerId);
            return undefined;
        }
        return node;
    }

    /**
     * Remove a Node id from the controller. This method should only be used if the decommission method on the
     * PairedNode instance returns an error. By default, it tries to decommission the node from the controller but will
     * remove it also in case of an error during decommissioning. Ideally try to decommission the node before and only
     * use this in case of an error as last option.
     * If this method is used the state of the PairedNode instance might be out of sync, so the PairedNode instance
     * should be disconnected first.
     */
    async removeNode(nodeId: NodeId, tryDecommissioning = true) {
        const controller = this.#assertControllerIsStarted();
        const node = this.#pairedNodeForNodeId(nodeId);

        // If we have a node already remove the endpoints, they are lazily re-added if decommissioning fails
        if (node !== undefined) {
            try {
                for (const ep of node.node.endpoints) {
                    this.#endpointsToPeers.delete(ep);
                }
            } catch (error) {
                MatterError.accept(error);
            }
        }

        let decommissionSuccess = false;
        if (tryDecommissioning) {
            try {
                if (node === undefined) {
                    throw new ImplementationError(`Node ${nodeId} is not initialized.`);
                }
                await node.decommission();
                decommissionSuccess = true;
            } catch (error) {
                logger.warn(`Decommissioning node ${nodeId} failed with error, remove node anyway: ${error}`);
            }
        }
        try {
            await MatterAggregateError.settleSeries(
                [() => node?.close(!decommissionSuccess), () => controller.removeNode(nodeId)],
                `Error removing node ${nodeId}`,
            );
        } finally {
            if (node !== undefined) {
                this.#initializedNodes.delete(node.id);
                this.#nodeChangeObservers.delete(node.id);
            }
        }
    }

    /** @deprecated Scheduled for removal in 0.19.  Use PairedNode.disconnect() instead */
    async disconnectNode(nodeId: NodeId, force = false) {
        const node = this.#pairedNodeForNodeId(nodeId);
        if (node === undefined && !force) {
            throw new ImplementationError(`Node ${nodeId} is not connected!`);
        }
        await this.#controllerInstance?.disconnect(nodeId);
        if (force) {
            const address = this.fabric.addressOf(nodeId);
            const peer = this.node.env.get(PeerSet).for(address);
            await peer.disconnect();
            for (const session of [...this.node.env.get(SessionManager).sessionsFor(address)]) {
                await session.initiateClose();
            }
        }
    }

    /**
     * Returns the PairedNode instance for a given NodeId. The instance is initialized without auto-connect if not yet
     * created.
     */
    async getNode(nodeId: NodeId, allowUnknownNode = false) {
        const existingNode = this.#pairedNodeForNodeId(nodeId);
        if (existingNode !== undefined) {
            return existingNode;
        }
        return await this.#createPairedNode(nodeId, { autoConnect: false }, allowUnknownNode);
    }

    /**
     * Connect to an already paired Node.
     * After connection the endpoint data of the device is analyzed and an object structure is created.
     * This call is not blocking and returns an initialized PairedNode instance. The connection or reconnection
     * happens in the background. Please monitor the state of the node to see if the connection was successful.
     *
     * @deprecated Scheduled for removal in 0.19.  Use getNode() instead and call PairedNode.connect() or PairedNode.disconnect() as needed.
     */
    connectNode(nodeId: NodeId, connectOptions?: CommissioningControllerNodeOptions, allowUnknownNode = false) {
        return this.#createPairedNode(nodeId, connectOptions, allowUnknownNode);
    }

    async #createPairedNode(
        nodeId: NodeId,
        connectOptions?: CommissioningControllerNodeOptions,
        allowUnknownNode = false,
    ) {
        const controller = this.#assertControllerIsStarted();

        const nodeIsCommissioned = controller.getCommissionedNodes().includes(nodeId);
        if (!nodeIsCommissioned && !allowUnknownNode) {
            throw new ImplementationError(`Node ${nodeId} is not commissioned!`);
        }

        const existingNode = this.#pairedNodeForNodeId(nodeId);
        if (existingNode !== undefined) {
            if (!existingNode.initialized) {
                existingNode.connect(connectOptions);
            }
            return existingNode;
        }

        const peerAddress = controller.fabric.addressOf(nodeId);
        logger.info("Connecting to node", peerAddress, "...");

        let peerNode = this.node.peers.get(peerAddress);
        if (peerNode === undefined) {
            if (allowUnknownNode) {
                peerNode = await this.node.peers.forAddress(peerAddress, {
                    commissioning: {
                        caseAuthenticatedTags:
                            connectOptions?.caseAuthenticatedTags ?? this.#options.caseAuthenticatedTags,
                    },
                    network: {
                        autoSubscribe: false,
                    },
                });
            } else {
                throw new ImplementationError(`Node ${nodeId} is no known peer to the controller`);
            }
        }

        await peerNode.enable();

        // Configure NetworkClient subscription parameters from connectOptions so that when
        // PairedNode later activates autoSubscribe, NetworkClient uses the right intervals
        const { subscribeMinIntervalFloorSeconds, subscribeMaxIntervalCeilingSeconds } = connectOptions ?? {};
        if (subscribeMinIntervalFloorSeconds !== undefined || subscribeMaxIntervalCeilingSeconds !== undefined) {
            const subscriptionOptions: Record<string, unknown> = {};
            if (subscribeMinIntervalFloorSeconds !== undefined) {
                subscriptionOptions.minIntervalFloor = Seconds(subscribeMinIntervalFloorSeconds);
            }
            if (subscribeMaxIntervalCeilingSeconds !== undefined) {
                subscriptionOptions.maxIntervalCeiling = Seconds(subscribeMaxIntervalCeilingSeconds);
            }
            await peerNode.set({ network: { defaultSubscription: subscriptionOptions } });
        }

        const changeObserver = new Observable<[changes: ChangeNotificationService.Change]>();
        const { caseAuthenticatedTags = this.#options.caseAuthenticatedTags } = connectOptions ?? {};
        const pairedNode = await PairedNode.create(
            nodeId,
            this,
            connectOptions,
            peerNode,
            await this.createInteractionClient(nodeId, NodeDiscoveryType.None, {
                forcedConnection: false,
                caseAuthenticatedTags,
            }), // First, connect without discovery to the last known address
            controller.peers.for(peerAddress),
            this.#crypto,
            changeObserver,
        );
        this.#initializedNodes.set(peerNode.id, pairedNode);
        this.#nodeChangeObservers.set(peerNode.id, changeObserver);

        return pairedNode;
    }

    /**
     * Connects to all paired nodes.
     * After connection the endpoint data of the device is analyzed and an object structure is created.
     *
     * @deprecated Scheduled for removal in 0.19.  Use getCommissionedNodes() to get the list of nodes and getNode(nodeId) instead and call PairedNode.connect() or PairedNode.disconnect() as needed.
     */
    async connect(connectOptions?: CommissioningControllerNodeOptions) {
        const controller = this.#assertControllerIsStarted();

        if (!controller.isCommissioned()) {
            throw new ImplementationError(
                "Controller instance not yet paired with any device, so nothing to connect to.",
            );
        }

        for (const nodeId of controller.getCommissionedNodes()) {
            await this.#createPairedNode(nodeId, connectOptions);
        }
        return Array.from(this.#initializedNodes.values());
    }

    /** Returns true if t least one node is commissioned/paired with this controller instance. */
    isCommissioned() {
        const controller = this.#assertControllerIsStarted();

        return controller.isCommissioned();
    }

    /**
     * Creates and Return a new InteractionClient to communicate with a node. This is mainly used internally and should
     * not be used directly. See the PairedNode class for the public API.
     */
    async createInteractionClient(
        nodeIdOrSession: NodeId | SecureSession,
        discoveryType?: NodeDiscoveryType,
        options?: {
            discoveryTimeout?: Duration;
            forcedConnection?: boolean;
            /**
             * Stored, but not applied yet. Sessions present the CATs of this node's own NOC in the fabric
             * (`ControllerBehavior.caseAuthenticatedTags`). The CATs of the peer come from its NOC.
             */
            caseAuthenticatedTags?: CaseAuthenticatedTag[];
        },
    ): Promise<InteractionClient> {
        const controller = this.#assertControllerIsStarted();
        const {
            forcedConnection,
            caseAuthenticatedTags = this.#options.caseAuthenticatedTags,
            discoveryTimeout,
        } = options ?? {};
        if (nodeIdOrSession instanceof Session || !forcedConnection) {
            return controller.createInteractionClient(nodeIdOrSession, {
                discoveryOptions: { discoveryType, timeout: discoveryTimeout },
                caseAuthenticatedTags,
            });
        }
        return controller.connect(nodeIdOrSession, {
            discoveryOptions: { discoveryType, timeout: discoveryTimeout },
            allowUnknownPeer: forcedConnection,
            caseAuthenticatedTags,
        });
    }

    /**
     * Returns the PairedNode instance for a given node id, if this node is connected.
     * @deprecated Scheduled for removal in 0.19.  Use getNode() instead
     */
    getPairedNode(nodeId: NodeId) {
        return this.#pairedNodeForNodeId(nodeId);
    }

    /**
     * Returns an array with the NodeIds of all commissioned nodes.
     *
     * Lists only nodes whose state is readable.  A node that is still initializing, resetting, crashed or being
     * deleted is left out until its state is readable again.
     */
    getCommissionedNodes() {
        const controller = this.#assertControllerIsStarted();

        return controller.getCommissionedNodes() ?? [];
    }

    /** Returns the metadata of the nodes {@link getCommissionedNodes} lists. */
    getCommissionedNodesDetails(): PairedNodeDetails[] {
        const controller = this.#assertControllerIsStarted();

        return controller.getCommissionedNodesDetails() ?? [];
    }

    /**
     * Disconnects all connected nodes and closes the network connections and other resources of the controller.
     * You can use "start()" to restart the controller after closing it.
     */
    async close() {
        this.#observers.close();
        try {
            await MatterAggregateError.settleSeries(
                [
                    ...[...this.#initializedNodes.values()].map(node => () => node.close()),
                    () => this.#controllerInstance?.close(),
                ],
                "Error closing commissioning controller",
            );
        } finally {
            this.#controllerInstance = undefined;
            this.#initializedNodes.clear();
            this.#nodeChangeObservers.clear();
            this.#ipv4Disabled = undefined;
            this.#started = false;
        }
    }

    /** Return the port used by the controller for the UDP interface. */
    getPort(): number | undefined {
        return this.#options.localPort;
    }

    /** @private */
    initialize(ipv4Disabled: boolean) {
        if (this.#started) {
            throw new ImplementationError("Controller instance already started.");
        }
        if (this.#ipv4Disabled !== undefined && this.#ipv4Disabled !== ipv4Disabled) {
            throw new ImplementationError(
                "Changing the IPv4 disabled flag after starting the controller is not supported.",
            );
        }
        this.#ipv4Disabled = ipv4Disabled;
    }

    get env() {
        return this.#environment;
    }

    /**
     * Initialize the controller and initialize and connect to all commissioned nodes if autoConnect is not set to false.
     */
    async start() {
        if (this.#ipv4Disabled === undefined) {
            const env = this.#environment;

            this.#environment = env;
            const runtime = env.runtime;
            runtime.add(this);
        }

        this.#started = true;
        if (this.#controllerInstance === undefined) {
            this.#controllerInstance = await this.#initializeController();
        }

        await this.#controllerInstance.start();

        if (this.#options.autoConnect !== false) {
            await this.#enablePeers(this.#controllerInstance);
        }

        const changeNotifications = this.#controllerInstance.node.env.get(ChangeNotificationService);
        this.#observers.on(changeNotifications.change, this.#handleNodeChange.bind(this));

        if (this.#options.autoConnect !== false && this.#controllerInstance.isCommissioned()) {
            await this.connect();
        }
    }

    /**
     * Enable every commissioned peer that is disabled, such as by an earlier start with `autoConnect: false`.  A peer
     * that fails to enable is logged and stays as it is.
     */
    async #enablePeers(controller: MatterController) {
        for (const peer of controller.node.peers) {
            if (!peer.lifecycle.isCommissioned || !peer.isDisabled) {
                continue;
            }
            try {
                await peer.enable();
            } catch (error) {
                logger.warn(`Error enabling ${peer}:`, error);
            }
        }
    }

    #handleNodeChange(changes: ChangeNotificationService.Change) {
        const { endpoint } = changes;
        let peerNodeId = this.#endpointsToPeers.get(endpoint);
        if (peerNodeId === undefined) {
            try {
                peerNodeId = Node.forEndpoint(endpoint).id;
                this.#endpointsToPeers.set(endpoint, peerNodeId);
            } catch (error) {
                // If the node cannot be determined for any reason, accept the error and ignore the change
                ImplementationError.accept(error);
                return;
            }
        }
        const changeHandler = this.#nodeChangeObservers.get(peerNodeId);
        if (changeHandler === undefined) {
            return;
        }
        changeHandler.emit(changes);
    }

    /**
     * Cancels the discovery process for commissionable devices started with discoverCommissionableDevices().
     */
    cancelCommissionableDeviceDiscovery(
        identifierData: CommissionableDeviceIdentifiers,
        discoveryCapabilities?: TypeFromPartialBitSchema<typeof DiscoveryCapabilitiesBitmap>,
    ) {
        cancelDiscoverCommissionableDevices(identifierData, discoveryCapabilities, this.#activeDiscoveries);
    }

    /**
     * Starts to discover commissionable devices.
     * The promise will be fulfilled after the provided timeout or when the discovery is stopped via
     * cancelCommissionableDeviceDiscovery(). The discoveredCallback will be called for each discovered device.
     */
    async discoverCommissionableDevices(
        identifierData: CommissionableDeviceIdentifiers,
        discoveryCapabilities?: TypeFromPartialBitSchema<typeof DiscoveryCapabilitiesBitmap>,
        discoveredCallback?: (device: CommissionableDevice) => void,
        timeout = Minutes(15),
    ) {
        return runDiscoverCommissionableDevices(
            this.node as ServerNode,
            identifierData,
            discoveryCapabilities,
            discoveredCallback,
            timeout,
            this.#activeDiscoveries,
        );
    }

    /**
     * Use this method to reset the Controller storage. The method can only be called if the controller is stopped and
     * will remove all commissioning data and paired nodes from the controller.
     */
    async resetStorage() {
        if (this.#started) {
            throw new ImplementationError(
                "Storage cannot be reset while the controller is operating! Please close the controller first.",
            );
        }
        await this.node.erase(); // TODO check if that's correct
    }

    /** Returns active session information for all connected nodes. */
    getActiveSessionInformation(): ActiveSessionInformation[] {
        return this.#controllerInstance?.getActiveSessionInformation() ?? [];
    }

    /** @private */
    async validateAndUpdateFabricLabel(nodeId: NodeId) {
        const controller = this.#assertControllerIsStarted();
        const node = this.#pairedNodeForNodeId(nodeId);
        if (node === undefined) {
            throw new ImplementationError(`Node ${nodeId} is not connected!`);
        }
        if (!node.node.behaviors.has(OperationalCredentialsClient)) {
            throw new UnexpectedDataError(`Node ${nodeId}: Operational Credentials Cluster not available!`);
        }
        let fabrics = node.node.stateOf(OperationalCredentialsClient).fabrics;
        if (fabrics.length !== 1) {
            const ownFabricId = node.node.stateOf(OperationalCredentialsClient).currentFabricIndex;
            fabrics = fabrics.filter(fabric => fabric.fabricIndex === ownFabricId);
            if (fabrics.length !== 1) {
                logger.info(`Invalid fabrics returned from node ${nodeId}.`, fabrics);
                return;
            }
        }
        const label = controller.fabricConfig.label;
        const fabric = fabrics[0];
        if (fabric.label !== label) {
            logger.info(
                this.fabric.addressOf(nodeId),
                `Fabric label "${fabric.label}" does not match requested admin fabric Label "${label}". Updating...`,
            );
            try {
                await node.node.commandsOf(OperationalCredentialsClient).updateFabricLabel({
                    label,
                });
            } catch (error) {
                const sre = StatusResponseError.of(error);
                if (sre?.clusterCode === OperationalCredentials.NodeOperationalCertStatus.LabelConflict) {
                    throw new FabricLabelConflictError(
                        `Cannot set fabric label to "${label}" because another fabric on this device already uses this name. Please adjust fabric labels to be unique.`,
                    );
                }
                throw error;
            }
        }
    }

    /**
     * Updates the fabric label for the controller and all connected nodes.
     * The label is used to identify the controller and all connected nodes in the fabric.
     */
    async updateFabricLabel(label: string) {
        const controller = this.#assertControllerIsStarted();
        if (controller.fabricConfig.label === label) {
            return;
        }
        await controller.updateFabricLabel(label);

        for (const node of this.#initializedNodes.values()) {
            if (node.isConnected) {
                // When Node is connected, update the fabric label on the node directly
                try {
                    await this.validateAndUpdateFabricLabel(node.nodeId);
                    return;
                } catch (error) {
                    logger.warn(`Error updating fabric label on node ${node.nodeId}:`, error);
                }
            }
            if (!node.remoteInitializationDone) {
                // Node not online and was also not yet initialized, means update happens
                // automatically when the node connects
                logger.info(
                    this.fabric.addressOf(node.nodeId),
                    `Node is offline. Fabric label will be updated on next connection.`,
                );
                return;
            }
            logger.info(
                this.fabric.addressOf(node.nodeId),
                `Node is reconnecting. Delaying fabric label update to when node is back online.`,
            );

            // If no update handler is registered, register one
            // TODO: Convert this next to a task system for node tasks and also better handle error cases
            if (!this.#nodeUpdateLabelHandlers.has(node.nodeId)) {
                const updateOnReconnect = (nodeState: NodeStates) => {
                    if (nodeState === NodeStates.Connected) {
                        this.validateAndUpdateFabricLabel(node.nodeId)
                            .catch(error => logger.warn(`Error updating fabric label on node ${node.nodeId}:`, error))
                            .finally(() => {
                                node.events.stateChanged.off(updateOnReconnect);
                                this.#nodeUpdateLabelHandlers.delete(node.nodeId);
                            });
                    }
                };
                node.events.stateChanged.on(updateOnReconnect);
            }
        }
    }

    get groups(): FabricGroups {
        const controllerInstance = this.#assertControllerIsStarted();
        return controllerInstance.fabric.groups;
    }

    get fabric(): Fabric {
        const controllerInstance = this.#assertControllerIsStarted();
        return controllerInstance.fabric;
    }
}
