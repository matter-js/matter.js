/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Bytes, ImplementationError, Logger, Seconds } from "@matter/general";
import { type NodeId, Observable, type ServerAddressUdp } from "@matter/main";
import { GeneralCommissioning, GroupKeyManagement } from "@matter/main/clusters";
import {
    Certificate,
    CertificateAuthority,
    ChannelStatusResponseError,
    ExchangeManager,
    IPK_DEFAULT_EPOCH_START_TIME,
    PeerAddress,
    PeerSet,
    type SecureSession,
    SessionManager,
    TlvCertSigningRequest,
} from "@matter/main/protocol";
import {
    ClusterType,
    GroupId,
    ManualPairingCodeCodec,
    QrPairingCodeCodec,
    SecureChannelStatusCode,
    VendorId,
} from "@matter/main/types";
import { AttributeModel, CommandModel, Matter } from "@matter/model";
import type { CommissioningController, NodeCommissioningOptions } from "@project-chip/matter.js";
import { type InteractionClient, NodeDiscoveryType } from "@project-chip/matter.js/cluster";
import { CustomCommissioningFlow } from "../CustomCommissioningFlow.js";
import {
    CommandHandler,
    type DelayRequest,
    type DiscoveryRequest,
    type DiscoveryResponse,
    type InitialPairingRequest,
    type InvokeByIdRequest,
    type InvokeRequest,
    type IssueNocChainRequest,
    type IssueNocChainResponse,
    type ReadAttributeRequest,
    type ReadAttributeResponse,
    type ReadEventRequest,
    type ReadEventResponse,
    type RootCertificateResponse,
    type SubscribeAttributeRequest,
    type SubscribeAttributeResponse,
    type SubscribeEventRequest,
    type SubscribeEventResponse,
    type WriteAttributeByIdRequest,
    type WriteAttributeRequest,
} from "./CommandHandler.js";

const logger = Logger.get("LegacyControllerCommandHandler");

export class LegacyControllerCommandHandler extends CommandHandler {
    #identity: string;
    #controllerInstance: CommissioningController;
    #started = false;
    #starting?: Promise<void>;
    #paseSession?: SecureSession;

    constructor(identity: string, controllerInstance: CommissioningController) {
        super();
        this.#identity = identity;
        this.#controllerInstance = controllerInstance;
    }

    get started() {
        return this.#started;
    }

    async start() {
        if (this.#started) return;

        // A start that threw must not leave the handler claiming to be started: every later command
        // would then run against a controller that never came up.
        this.#starting ??= this.#startController()
            .then(() => {
                this.#started = true;
            })
            .finally(() => (this.#starting = undefined));

        return this.#starting;
    }

    async #startController() {
        try {
            await this.#controllerInstance.start();
            logger.info(`-----> Controller ${this.#identity} started`);

            this.#controllerInstance.node.env.get(PeerSet).handleError = error => {
                const csre = ChannelStatusResponseError.of(error);
                if (csre?.protocolStatusCode === SecureChannelStatusCode.NoSharedTrustRoots) {
                    throw error;
                }
            };

            // Add Default Group configuration as also used in Chip:
            // https://github.com/project-chip/connectedhomeip/blob/master/src/lib/support/TestGroupData.h
            // Start times here are formally epoch since 2020-01-01. We use 1970 base, but the used values are that
            // small that they are all irrelevant anyway
            await this.#controllerInstance.groups.setFromGroupKeySet({
                groupKeySetId: 0x01a1,
                epochKey0: Bytes.fromHex("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf"),
                epochStartTime0: IPK_DEFAULT_EPOCH_START_TIME + BigInt(1110000),
                epochKey1: Bytes.fromHex("b0b1b2b3b4b5b6b7b8b9babbbcbdbebf"),
                epochStartTime1: IPK_DEFAULT_EPOCH_START_TIME + BigInt(1110001),
                epochKey2: Bytes.fromHex("c0c1c2c3c4c5c6c7c8c9cacbcccdcecf"),
                epochStartTime2: IPK_DEFAULT_EPOCH_START_TIME + BigInt(1110002),
                groupKeySecurityPolicy: GroupKeyManagement.GroupKeySecurityPolicy.CacheAndSync,
                groupKeyMulticastPolicy: GroupKeyManagement.GroupKeyMulticastPolicy.PerGroupId,
            });
            await this.#controllerInstance.groups.setFromGroupKeySet({
                groupKeySetId: 0x01a2,
                epochKey0: Bytes.fromHex("d0d1d2d3d4d5d6d7d8d9dadbdcdddedf"),
                epochStartTime0: IPK_DEFAULT_EPOCH_START_TIME + BigInt(2220000),
                epochKey1: Bytes.fromHex("e0e1e2e3e4e5e6e7e8e9eaebecedeeef"),
                epochStartTime1: IPK_DEFAULT_EPOCH_START_TIME + BigInt(2220001),
                epochKey2: Bytes.fromHex("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff"),
                epochStartTime2: IPK_DEFAULT_EPOCH_START_TIME + BigInt(2220002),
                groupKeySecurityPolicy: GroupKeyManagement.GroupKeySecurityPolicy.CacheAndSync,
                groupKeyMulticastPolicy: GroupKeyManagement.GroupKeyMulticastPolicy.PerGroupId,
            });
            await this.#controllerInstance.groups.setFromGroupKeySet({
                groupKeySetId: 0x01a3,
                epochKey0: Bytes.fromHex("d0d1d2d3d4d5d6d7d8d9dadbdcdddedf"),
                epochStartTime0: IPK_DEFAULT_EPOCH_START_TIME + BigInt(2220000),
                epochKey1: Bytes.fromHex("d1d1d2d3d4d5d6d7d8d9dadbdcdddedf"),
                epochStartTime1: IPK_DEFAULT_EPOCH_START_TIME + BigInt(2220001),
                epochKey2: Bytes.fromHex("d2d1d2d3d4d5d6d7d8d9dadbdcdddedf"),
                epochStartTime2: IPK_DEFAULT_EPOCH_START_TIME + BigInt(2220002),
                groupKeySecurityPolicy: GroupKeyManagement.GroupKeySecurityPolicy.CacheAndSync,
                groupKeyMulticastPolicy: GroupKeyManagement.GroupKeyMulticastPolicy.PerGroupId,
            });
            this.#controllerInstance.groups.groupKeyIdMap = new Map<GroupId, number>([
                [GroupId(0x0101), 0x1a1], // "Group #1"
                [GroupId(0x0102), 0x1a2], // "Group #2"
                [GroupId(0x0103), 0x1a3], // "Group #3"
            ]);
        } catch (error) {
            // Catch and log error, else the test framework hides issues here
            logger.error(error);
            throw error;
        }
    }

    close() {
        return this.#controllerInstance.close();
    }

    disconnectNode(nodeId: NodeId) {
        return this.#controllerInstance.disconnectNode(nodeId, true);
    }

    async handleReadAttribute(data: ReadAttributeRequest): Promise<ReadAttributeResponse> {
        const { nodeId, endpointId, clusterId, attributeId, fabricFiltered = true, abort } = data;
        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();

        const { attributeData, attributeStatus } = await client.getMultipleAttributesAndStatus({
            abort,
            attributes: [
                {
                    endpointId,
                    clusterId,
                    attributeId,
                },
            ],
            isFabricFiltered: fabricFiltered,
        });

        return {
            values: attributeData.map(
                ({ path: { endpointId, clusterId, attributeId }, value, version: dataVersion }) => ({
                    attributeId,
                    clusterId,
                    dataVersion,
                    endpointId,
                    value,
                }),
            ),
            status: attributeStatus?.map(({ path: { endpointId, clusterId, attributeId }, status, clusterStatus }) => ({
                attributeId,
                clusterId,
                endpointId,
                status,
                clusterStatus,
            })),
        };
    }

    async handleReadEvent(data: ReadEventRequest): Promise<ReadEventResponse> {
        const { nodeId, endpointId, clusterId, eventId, eventMin, abort } = data;
        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();
        const { eventData, eventStatus } = await client.getMultipleEventsAndStatus({
            abort,
            events: [
                {
                    endpointId,
                    clusterId,
                    eventId,
                },
            ],
            eventFilters: eventMin ? [{ eventMin }] : undefined,
        });

        return {
            values: eventData.flatMap(({ path: { endpointId, clusterId, eventId }, events }) =>
                events.map(({ eventNumber, data }) => ({
                    eventId,
                    clusterId,
                    endpointId,
                    eventNumber,
                    value: data,
                })),
            ),
            status: eventStatus?.map(({ path: { endpointId, clusterId, eventId }, status, clusterStatus }) => ({
                clusterId,
                endpointId,
                eventId,
                status,
                clusterStatus,
            })),
        };
    }

    async handleSubscribeAttribute(data: SubscribeAttributeRequest): Promise<SubscribeAttributeResponse> {
        const { nodeId, endpointId, clusterId, attributeId, minInterval, maxInterval, changeListener, abort } = data;
        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();
        const updated = Observable<[void]>();
        let ignoreData = true; // We ignore data coming in during initial seeding
        const { attributeReports = [] } = await client.subscribeMultipleAttributesAndEvents({
            abort,
            attributes: [
                {
                    endpointId,
                    clusterId,
                    attributeId,
                },
            ],
            minIntervalFloorSeconds: minInterval,
            maxIntervalCeilingSeconds: maxInterval,
            attributeListener: data => {
                if (ignoreData) return;
                changeListener({
                    attributeId: data.path.attributeId,
                    clusterId: data.path.clusterId,
                    endpointId: data.path.endpointId,
                    dataVersion: data.version,
                    value: data.value,
                });
            },
            updateReceived: () => {
                updated.emit();
            },
            keepSubscriptions: false,
        });
        ignoreData = false;

        return {
            values: attributeReports.map(
                ({ path: { endpointId, clusterId, attributeId }, value, version: dataVersion }) => ({
                    attributeId,
                    clusterId,
                    endpointId,
                    dataVersion,
                    value,
                }),
            ),
            updated,
        };
    }

    async handleSubscribeEvent(data: SubscribeEventRequest): Promise<SubscribeEventResponse> {
        const { nodeId, endpointId, clusterId, eventId, minInterval, maxInterval, changeListener, abort } = data;
        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();
        const updated = Observable<[void]>();
        let ignoreData = true; // We ignore data coming in during initial seeding
        const { eventReports = [] } = await client.subscribeMultipleAttributesAndEvents({
            abort,
            events: [
                {
                    endpointId,
                    clusterId,
                    eventId,
                },
            ],
            minIntervalFloorSeconds: minInterval,
            maxIntervalCeilingSeconds: maxInterval,
            eventListener: data => {
                if (ignoreData) return;
                data.events.forEach(event =>
                    changeListener({
                        eventId: data.path.eventId,
                        clusterId: data.path.clusterId,
                        endpointId: data.path.endpointId,
                        eventNumber: event.eventNumber,
                        value: event.data,
                    }),
                );
            },
            updateReceived: () => {
                updated.emit();
            },
            keepSubscriptions: false,
        });
        ignoreData = false;

        return {
            values: eventReports.flatMap(({ path: { endpointId, clusterId, eventId }, events }) =>
                events.map(({ eventNumber, data }) => ({
                    eventId,
                    clusterId,
                    endpointId,
                    eventNumber,
                    value: data,
                })),
            ),
            updated,
        };
    }

    async handleWriteAttribute(data: WriteAttributeRequest): Promise<void> {
        const { nodeId, endpointId, clusterId, attributeName, value, timedInteractionTimeout, abort } = data;

        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();
        const clusterModel = Matter.clusters(clusterId);
        if (clusterModel === undefined) {
            throw new ImplementationError(`Unknown cluster ${clusterId}`);
        }
        const ns = ClusterType(clusterModel) as ClusterType.Concrete;
        const nsAttr = ns.attributes?.[attributeName];
        if (nsAttr === undefined) {
            throw new ImplementationError(`Unknown attribute ${attributeName} on cluster ${clusterId}`);
        }

        logger.info("Writing attribute", attributeName, "with value", value);
        await client.setAttribute({
            abort,
            attributeData: {
                endpointId,
                clusterId,
                attribute: nsAttr,
                value,
            },
            asTimedRequest: timedInteractionTimeout !== undefined,
            timedRequestTimeout: timedInteractionTimeout,
        });
    }

    async handleInvoke(data: InvokeRequest): Promise<any> {
        const {
            nodeId,
            endpointId,
            clusterId,
            commandId,
            data: commandData,
            timedInteractionTimeout,
            suppressResponse,
            abort,
        } = data;
        let client: InteractionClient;
        if (this.#paseSession) {
            logger.info("Force reuse of PASE connection", this.#paseSession.via);
            client = await this.#controllerInstance.createInteractionClient(
                this.#paseSession,
                NodeDiscoveryType.TimedDiscovery,
                {
                    discoveryTimeout: Seconds(10),
                    forcedConnection: true,
                },
            );
        } else if (GroupId.isGroupNodeId(nodeId)) {
            const env = this.#controllerInstance.node.env;
            const fabric = this.#controllerInstance.fabric;
            const address = PeerAddress({ fabricIndex: fabric.fabricIndex, nodeId });
            const groupSession = await env
                .get(SessionManager)
                .groupSessionForAddress(address, env.get(ExchangeManager));
            client = await this.#controllerInstance.createInteractionClient(groupSession);
        } else {
            const node = await this.#controllerInstance.getNode(nodeId, true);
            client = node.isConnected
                ? await (await this.#controllerInstance.getNode(nodeId, true)).getInteractionClient()
                : await this.#controllerInstance.createInteractionClient(nodeId, NodeDiscoveryType.TimedDiscovery, {
                      discoveryTimeout: Seconds(10),
                      forcedConnection: true,
                  });
        }
        const clusterModel = Matter.clusters(clusterId);
        if (clusterModel === undefined) {
            throw new ImplementationError("Cluster not found");
        }
        const ns = ClusterType(clusterModel) as ClusterType.Concrete;
        const nsCmd = ns.commands
            ? Object.values(ns.commands).find((cmd: ClusterType.Command) => cmd.id === commandId)
            : undefined;
        if (!nsCmd) {
            throw new ImplementationError("Command for Cluster not found");
        }
        // Skip client-side validation because we're proxying commands from the CHIP test framework, which
        // intentionally sends invalid values to test server-side error handling
        if (suppressResponse) {
            return await client.invokeWithSuppressedResponse({
                abort,
                endpointId,
                clusterId,
                command: nsCmd,
                request: commandData,
                skipValidation: true,
            });
        }
        return await client.invoke({
            abort,
            endpointId,
            clusterId,
            command: nsCmd,
            request: commandData,
            asTimedRequest: timedInteractionTimeout !== undefined,
            timedRequestTimeout: timedInteractionTimeout,
            skipValidation: true,
        });
    }

    /** InvokeById minimalistic handler because only used for error testing */
    async handleInvokeById(data: InvokeByIdRequest): Promise<void> {
        const { nodeId, endpointId, clusterId, commandId, data: commandData, timedInteractionTimeout, abort } = data;
        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();

        // Try to look up the real model for proper encoding
        const realCmd = Matter.clusters(clusterId)?.commands(commandId);
        const cmdModel =
            realCmd ??
            new CommandModel({
                id: commandId,
                name: `command_${commandId}`,
                direction: "request",
                access: timedInteractionTimeout !== undefined ? "T" : undefined,
            });

        await client.invoke({
            abort,
            endpointId,
            clusterId: clusterId,
            command: { id: commandId, name: cmdModel.name, schema: cmdModel },
            request: commandData,
            asTimedRequest: timedInteractionTimeout !== undefined,
            timedRequestTimeout: timedInteractionTimeout,
        });
    }

    async handleWriteAttributeById(data: WriteAttributeByIdRequest): Promise<void> {
        const { nodeId, endpointId, clusterId, attributeId, value, timedInteractionTimeout, abort } = data;

        const client = await (await this.#controllerInstance.getNode(nodeId)).getInteractionClient();

        logger.info("Writing attribute", attributeId, "with value", value);

        const realAttr = Matter.clusters(clusterId)?.attributes(attributeId);
        const attrModel = realAttr ?? inferAttrModel(attributeId, value);

        await client.setAttribute({
            abort,
            attributeData: {
                endpointId,
                clusterId,
                attribute: { id: attributeId, name: attrModel.name, schema: attrModel },
                value,
            },
            asTimedRequest: timedInteractionTimeout !== undefined,
            timedRequestTimeout: timedInteractionTimeout,
        });
    }

    #determineCommissionOptions(data: InitialPairingRequest): NodeCommissioningOptions {
        let passcode: number | undefined = undefined;
        let shortDiscriminator: number | undefined = undefined;
        let longDiscriminator: number | undefined = undefined;
        let productId: number | undefined = undefined;
        let vendorId: VendorId | undefined = undefined;
        let knownAddress: ServerAddressUdp | undefined = undefined;

        if ("manualCode" in data && data.manualCode.length > 0) {
            const pairingCodeCodec = ManualPairingCodeCodec.decode(data.manualCode);
            shortDiscriminator = pairingCodeCodec.shortDiscriminator;
            longDiscriminator = undefined;
            passcode = pairingCodeCodec.passcode;
        } else if ("qrCode" in data && data.qrCode.length > 0) {
            const pairingCodeCodec = QrPairingCodeCodec.decode(data.qrCode);
            // TODO handle the case where multiple devices are included
            longDiscriminator = pairingCodeCodec[0].discriminator;
            shortDiscriminator = undefined;
            passcode = pairingCodeCodec[0].passcode;
        } else if ("passcode" in data) {
            passcode = data.passcode;
            vendorId = VendorId(data.vendorId);
            productId = data.productId;
        } else {
            throw new ImplementationError("No pairing code provided");
        }

        if (data.knownAddress !== undefined) {
            const { ip, port } = data.knownAddress;
            knownAddress = {
                type: "udp",
                ip,
                port,
            };
        }

        if (passcode == undefined) {
            throw new ImplementationError("No passcode provided");
        }

        return {
            commissioning: {
                nodeId: data.nodeId,
                regulatoryLocation: GeneralCommissioning.RegulatoryLocationType.IndoorOutdoor,
                regulatoryCountryCode: "XX",
                onAttestationFailure: true, // Test controller always accepts attestation findings
            },
            discovery: {
                knownAddress,
                identifierData:
                    longDiscriminator !== undefined
                        ? { longDiscriminator }
                        : shortDiscriminator !== undefined
                          ? { shortDiscriminator }
                          : vendorId !== undefined
                            ? { vendorId, productId }
                            : {},
                timeout: Seconds(15),
            },
            passcode,
        };
    }

    async handlePaseConnection(data: InitialPairingRequest): Promise<void> {
        await this.disconnectNode(data.nodeId);
        this.#paseSession = await this.#controllerInstance.connectPaseChannel(this.#determineCommissionOptions(data));
    }

    async handleInitialPairing(data: InitialPairingRequest): Promise<void> {
        const { nodeId } = data;
        if (nodeId !== undefined) {
            if (this.#controllerInstance.isNodeCommissioned(nodeId)) {
                await this.#controllerInstance.removeNode(nodeId, false);
            }
        }
        await this.#controllerInstance.commissionNode(this.#determineCommissionOptions(data), {
            connectNodeAfterCommissioning: false,
            commissioningFlowImpl: CustomCommissioningFlow,
        });
    }

    getCommissionerNodeId() {
        return this.#controllerInstance.nodeId;
    }

    getCommissionerRootCertificate(): RootCertificateResponse {
        const {
            caConfig: { rootCertBytes },
        } = this.#controllerInstance.paseCommissionerConfig;
        return {
            RCAC: rootCertBytes,
        };
    }

    async commissionerIssueNocChain(data: IssueNocChainRequest): Promise<IssueNocChainResponse> {
        const { nodeId, elements } = data;
        const {
            caConfig,
            fabricData: { fabricId, identityProtectionKey },
        } = this.#controllerInstance.paseCommissionerConfig;
        const { rootCertBytes } = caConfig;
        const ca = await CertificateAuthority.create(this.#controllerInstance.crypto, caConfig);

        const { certSigningRequest } = TlvCertSigningRequest.decode(elements);
        const operationalPublicKey = await Certificate.getPublicKeyFromCsr(
            this.#controllerInstance.crypto,
            certSigningRequest,
        );

        const { noc, icac } = await ca.issueNoc({ publicKey: operationalPublicKey, fabricId, nodeId });
        return {
            IPK: identityProtectionKey,
            NOC: noc,
            ICAC: icac,
            RCAC: rootCertBytes,
        };
    }

    async handleDelay({ nodeId, expireExistingSession = true }: DelayRequest): Promise<void> {
        if (nodeId === undefined) {
            throw new ImplementationError("No nodeId provided");
        }
        if (expireExistingSession) {
            try {
                await this.#controllerInstance.disconnectNode(nodeId, true);
            } catch {
                // ignore
            }
        }
        await this.#controllerInstance.createInteractionClient(nodeId, NodeDiscoveryType.TimedDiscovery, {
            discoveryTimeout: Seconds(10),
            forcedConnection: expireExistingSession,
        });
    }

    /** Discover commissionable devices */
    async handleDiscovery({ findBy, abort }: DiscoveryRequest): Promise<DiscoveryResponse> {
        // A signal that already aborted never fires an event, so the window would run in full before
        // anyone noticed.
        abort?.throwIfAborted();

        // Discovery resolves when its own window closes or when cancelled, so the step's deadline is
        // honoured by cancelling rather than by abandoning the wait.
        const onAbort = () =>
            this.#controllerInstance.cancelCommissionableDeviceDiscovery(findBy, { onIpNetwork: true });
        abort?.addEventListener("abort", onAbort, { once: true });

        let result;
        try {
            result = await this.#controllerInstance.discoverCommissionableDevices(
                findBy,
                { onIpNetwork: true },
                undefined,
                Seconds(3),
            );
        } finally {
            abort?.removeEventListener("abort", onAbort);
        }

        abort?.throwIfAborted();
        logger.info("Discovered result", result);
        // Chip is not removing old discoveries when being stopped, so we still have old and new devices in the result
        // but the expectation is that it was reset and only new devices are in the result
        const latestDiscovery = result[result.length - 1];
        if (latestDiscovery === undefined) {
            return [];
        }
        return [latestDiscovery].map(({ DT, DN, CM, D, RI, PH, PI, T, VP, deviceIdentifier, addresses, hostname }) => {
            const { tcpClient: supportsTcpClient, tcpServer: supportsTcpServer } = T ?? {
                tcpClient: false,
                tcpServer: false,
            };
            const vendorId = VP === undefined ? -1 : VP.includes("+") ? parseInt(VP.split("+")[0]) : parseInt(VP);
            const productId = VP === undefined ? -1 : VP.includes("+") ? parseInt(VP.split("+")[1]) : -1;
            const port = addresses.length ? (addresses[0] as ServerAddressUdp).port : 0;
            const numIPs = addresses.length;
            return {
                value: {
                    commissioningMode: CM,
                    deviceName: DN ?? "",
                    deviceType: DT ?? 0,
                    hostName: hostname ?? "",
                    instanceName: deviceIdentifier,
                    longDiscriminator: D,
                    numIPs,
                    pairingHint: PH ?? -1,
                    pairingInstruction: PI ?? "",
                    port,
                    productId,
                    rotatingId: RI ?? "",
                    rotatingIdLen: RI?.length ?? 0,
                    shortDiscriminator: (D >> 8) & 0x0f,
                    vendorId,
                    supportsTcpServer,
                    supportsTcpClient,
                },
            };
        });
    }
}

function inferAttrModel(id: number, value: unknown): AttributeModel {
    let type: string;
    if (Bytes.isBytes(value)) type = "octstr";
    else if (typeof value === "bigint") type = "uint64";
    else if (typeof value === "string") type = "string";
    else if (typeof value === "boolean") type = "bool";
    else if (typeof value === "number" || value === null) type = "int32";
    else
        throw new ImplementationError(
            `Cannot infer TLV type for unknown attribute ${id} from value of type ${typeof value}`,
        );
    return new AttributeModel({
        id,
        name: `attr_${id}`,
        type,
        quality: value === null ? "X" : undefined,
        access: "RW",
    });
}
