/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClusterBehavior } from "#behavior/cluster/ClusterBehavior.js";
import { IcdManagementServer } from "#behaviors/icd-management";
import { NetworkCommissioningServer } from "#behaviors/network-commissioning";
import { PowerSourceServer } from "#behaviors/power-source";
import { SwitchServer } from "#behaviors/switch";
import { ThreadNetworkDiagnosticsServer } from "#behaviors/thread-network-diagnostics";
import { WiFiNetworkDiagnosticsServer } from "#behaviors/wi-fi-network-diagnostics";
import { GenericSwitchDevice } from "#devices/generic-switch";
import { Endpoint } from "#endpoint/Endpoint.js";
import type { EndpointType } from "#endpoint/type/EndpointType.js";
import { AggregatorEndpoint } from "#endpoints/aggregator";
import { PowerSourceEndpoint } from "#endpoints/power-source";
import { SecondaryNetworkInterfaceEndpoint } from "#endpoints/secondary-network-interface";
import type { Node } from "#node/Node.js";
import { NodePhysicalProperties } from "#node/NodePhysicalProperties.js";
import { ServerNode } from "#node/ServerNode.js";
import { Bytes, Instant, Minutes, Seconds } from "@matter/general";
import { MockServerNode } from "@matter/node/testing";
import { PhysicalDeviceProperties, type Subscribe } from "@matter/protocol";
import { PowerSource } from "@matter/types/clusters/power-source";
import { Switch } from "@matter/types/clusters/switch";
import { ThreadNetworkDiagnostics } from "@matter/types/clusters/thread-network-diagnostics";

class EthernetCommissioningServer extends NetworkCommissioningServer.with("EthernetNetworkInterface") {
    override initialize() {
        this.state.maxNetworks = 1;
        this.state.interfaceEnabled = true;
        this.state.networks = [{ networkId: Bytes.fromHex("00"), connected: true }];
    }
}

describe("NodePhysicalProperties", () => {
    it("chooses correct default intervals", async () => {
        await using node = await MockServerNode.create();
        expectParams(node, {
            minIntervalFloor: Instant,
            maxIntervalCeiling: Minutes(1),
        });
    });

    it("accepts request intervals", async () => {
        const request = {
            minIntervalFloor: Seconds(2),
            maxIntervalCeiling: Minutes(2),
        };
        await using node = await MockServerNode.create();
        expectParams(node, request, request);
    });

    it("overrides ICD floor", async () => {
        const IcdServer = IcdManagementServer.set({ idleModeDuration: 60, maximumCheckInBackoff: 60 });
        await using node = await MockServerNode.create(ServerNode.RootEndpoint.with(IcdServer));
        const props = NodePhysicalProperties(node);
        expect(props.isIntermittentlyConnected).true;
        expect(props.idleModeDuration).to.equal(Seconds(60));
        expectParams(
            node,
            {
                minIntervalFloor: Seconds(0),
                maxIntervalCeiling: Minutes(1),
            },
            {
                minIntervalFloor: Seconds(10),
            },
        );
    });

    it("chooses correct intervals for battery", async () => {
        const BatteryServer = PowerSourceServer.with("Battery").set({ status: PowerSource.PowerSourceStatus.Active });
        const BatteryEndpoint = PowerSourceEndpoint.with(BatteryServer);
        await expectParamsWithCluster(BatteryServer, BatteryEndpoint, {
            maxIntervalCeiling: Minutes(10),
            minIntervalFloor: Instant,
        });
    });

    it("chooses correct intervals for mains + battery", async () => {
        const MainsServer = PowerSourceServer.with("Wired").set({
            status: PowerSource.PowerSourceStatus.Active,
        });
        const MainsEndpoint = PowerSourceEndpoint.with(MainsServer);
        const BatteryServer = PowerSourceServer.with("Battery").set({
            status: PowerSource.PowerSourceStatus.Active,
        });
        const BatteryEndpoint = PowerSourceEndpoint.with(BatteryServer);

        await using node = await MockServerNode.create({
            parts: [MainsEndpoint, BatteryEndpoint],
        });
        expectParams(node, {
            maxIntervalCeiling: Minutes(1),
            minIntervalFloor: Instant,
        });
    });

    it("chooses correct intervals for wifi", async () => {
        const WifiEndpoint = SecondaryNetworkInterfaceEndpoint.with(WiFiNetworkDiagnosticsServer);
        await expectParamsWithCluster(WiFiNetworkDiagnosticsServer, WifiEndpoint, {
            maxIntervalCeiling: Minutes(1),
            minIntervalFloor: Instant,
        });
    });

    it("chooses correct intervals for sleepy thread", async () => {
        const ThreadServer = ThreadNetworkDiagnosticsServer.set({
            routingRole: ThreadNetworkDiagnostics.RoutingRole.SleepyEndDevice,
        });
        const ThreadEndpoint = SecondaryNetworkInterfaceEndpoint.with(ThreadServer);
        await expectParamsWithCluster(ThreadServer, ThreadEndpoint, {
            maxIntervalCeiling: Minutes(3),
            minIntervalFloor: Instant,
        });
    });

    it("chooses correct intervals for caffeinated thread", async () => {
        const ThreadEndpoint = SecondaryNetworkInterfaceEndpoint.with(ThreadNetworkDiagnosticsServer);
        await expectParamsWithCluster(ThreadNetworkDiagnosticsServer, ThreadEndpoint, {
            maxIntervalCeiling: Minutes(1),
            minIntervalFloor: Instant,
        });
    });

    it("infers wifi from root endpoint diagnostics when Network Commissioning is absent", async () => {
        const WifiServer = WiFiNetworkDiagnosticsServer.set({ bssid: Bytes.fromHex("847848cc0bde") });
        await using node = await MockServerNode.create(ServerNode.RootEndpoint.with(WifiServer));
        const props = NodePhysicalProperties(node);

        expect(props.supportsWifi).true;
        expect(props.supportsThread).false;
        expect(props.supportsEthernet).false;
    });

    it("does not infer wifi from an unassociated interface", async () => {
        await using node = await MockServerNode.create(ServerNode.RootEndpoint.with(WiFiNetworkDiagnosticsServer));
        const props = NodePhysicalProperties(node);

        expect(props.supportsWifi).false;
    });

    it("infers thread from root endpoint diagnostics when Network Commissioning is absent", async () => {
        const ThreadServer = ThreadNetworkDiagnosticsServer.set({ channel: 15, panId: 0x1234 });
        await using node = await MockServerNode.create(ServerNode.RootEndpoint.with(ThreadServer));
        const props = NodePhysicalProperties(node);

        expect(props.supportsThread).true;
        expect(props.supportsWifi).false;
        expect(props.threadActive).true;
        expect(props.threadChannel).equals(15);
    });

    it("does not infer thread from an unjoined interface", async () => {
        await using node = await MockServerNode.create(ServerNode.RootEndpoint.with(ThreadNetworkDiagnosticsServer));
        const props = NodePhysicalProperties(node);

        expect(props.supportsThread).false;
        expect(props.threadActive).false;
    });

    it("does not infer a medium from diagnostics on a non-root endpoint", async () => {
        const WifiServer = WiFiNetworkDiagnosticsServer.set({ bssid: Bytes.fromHex("847848cc0bde") });
        await using node = await MockServerNode.create({
            parts: [new Endpoint(SecondaryNetworkInterfaceEndpoint.with(WifiServer))],
        });
        const props = NodePhysicalProperties(node);

        expect(props.supportsWifi).false;
    });

    it("does not infer a medium when Network Commissioning reports one", async () => {
        const WifiServer = WiFiNetworkDiagnosticsServer.set({ bssid: Bytes.fromHex("847848cc0bde") });
        const ThreadServer = ThreadNetworkDiagnosticsServer.set({ channel: 15, panId: 0x1234 });
        await using node = await MockServerNode.create(
            ServerNode.RootEndpoint.with(EthernetCommissioningServer, WifiServer, ThreadServer),
        );
        const props = NodePhysicalProperties(node);

        expect(props.supportsEthernet).true;
        expect(props.supportsWifi).false;
        expect(props.supportsThread).false;
    });

    it("reports the specification version and no Generic Switch by default", async () => {
        await using node = await MockServerNode.create();
        const props = NodePhysicalProperties(node);

        // A mock node reports the current (>= 1.3) specification version, which is why Thread devices above still
        // receive a 0s floor.
        expect(props.specificationVersion).to.be.at.least(0x0103_0000);
        expect(props.deviceTypes).to.not.include(GenericSwitchDevice.deviceType);
    });

    it("collects the device types present on endpoints", async () => {
        await using node = await MockServerNode.create({
            parts: [new Endpoint(GenericSwitchDevice.with(SwitchServer.with(Switch.Feature.MomentarySwitch)))],
        });
        const props = NodePhysicalProperties(node);

        expect(props.deviceTypes).to.include(GenericSwitchDevice.deviceType);
    });

    it("collects device types behind an aggregator", async () => {
        await using node = await MockServerNode.create({
            parts: [
                new Endpoint(AggregatorEndpoint, {
                    parts: [new Endpoint(GenericSwitchDevice.with(SwitchServer.with(Switch.Feature.MomentarySwitch)))],
                }),
            ],
        });
        const props = NodePhysicalProperties(node);

        expect(props.deviceTypes).to.include(GenericSwitchDevice.deviceType);
    });
});

async function expectParamsWithCluster(
    cluster: ClusterBehavior.Type,
    utility: EndpointType,
    expected: Partial<Subscribe>,
) {
    // Cluster on root endpoint should affect default
    await using rootNode = await MockServerNode.create(
        ServerNode.RootEndpoint.with(cluster) as unknown as typeof ServerNode.RootEndpoint,
    );
    expectParams(rootNode, expected);

    // Cluster from utility endpoint should affect default
    await using utilityNode = await MockServerNode.create({
        parts: [new Endpoint(utility)],
    });
    expectParams(utilityNode, expected);

    // Cluster from application endpoint should not affect default
    await using applicationNode = await MockServerNode.create({
        parts: [
            new Endpoint(AggregatorEndpoint, {
                parts: [new Endpoint(utility)],
            }),
        ],
    });
    expectParams(applicationNode, {
        minIntervalFloor: Instant,
        maxIntervalCeiling: Minutes(1),
    });
}

function expectParams(node: Node, expected: Partial<Subscribe>, request?: Partial<Subscribe>) {
    const properties = NodePhysicalProperties(node);
    const params = PhysicalDeviceProperties.subscriptionIntervalBoundsFor({ properties, request });
    if (expected.minIntervalFloor !== undefined) {
        expect(params.minIntervalFloor).to.equal(expected.minIntervalFloor);
    }
    if (expected.maxIntervalCeiling !== undefined) {
        // Up to +max(10%, 10s) one-sided jitter is always applied to the ceiling, floored to whole seconds.
        const baseSeconds = Seconds.of(expected.maxIntervalCeiling);
        const window = Math.max(baseSeconds * 0.1, 10);
        expect(params.maxIntervalCeiling).to.be.at.least(Seconds(baseSeconds));
        expect(params.maxIntervalCeiling).to.be.at.most(Seconds(Math.floor(baseSeconds + window)));
    }
}
