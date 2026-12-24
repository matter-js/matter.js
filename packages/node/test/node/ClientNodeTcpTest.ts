/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { OnOffClient } from "#behaviors/on-off";
import type { ServerNode } from "#node/ServerNode.js";
import {
    Bytes,
    ChannelType,
    Crypto,
    DnsRecordClass,
    DnsRecordType,
    type MockCrypto,
    Network,
    Seconds,
    ServerAddress,
} from "@matter/general";
import { MockSite, subscribedPeer } from "@matter/node/testing";
import { ExchangeManager, type Peer, PeerSet, SessionManager } from "@matter/protocol";

/**
 * TCP transport variant tests for ClientNode integration.
 *
 * These tests verify:
 * - TCP interface availability when tcp is enabled on nodes
 * - Transport preference wiring from controller config to protocol-level Peer
 * - Commissioning always uses UDP regardless of TCP availability
 * - Default (UDP-only) behavior is preserved when TCP is enabled but not preferred
 *
 * Note: Full end-to-end TCP session tests (invoke/subscribe over TCP) are not included here
 * because mock TCP connections currently don't survive past CASE session establishment.
 * The TCP connection management behavior is tested separately in TcpChannelTest and
 * TcpSessionBindingTest.
 */
describe("ClientNodeTcp", () => {
    before(() => {
        MockTime.init();
    });

    /**
     * Helper: commission a pair with optional network config.
     * Avoids setting transportPreference to "tcp" on the controller to prevent the
     * auto-subscribe loop from trying TCP connections (which break in mock).
     */
    async function commissionPair(
        site: MockSite,
        controllerNetwork?: Record<string, unknown>,
        deviceNetwork?: Record<string, unknown>,
    ) {
        const controller = await site.addController({
            network: controllerNetwork,
        });
        const device = await site.addDevice({
            network: deviceNetwork,
        });

        const controllerCrypto = controller.env.get(Crypto) as MockCrypto;
        const deviceCrypto = device.env.get(Crypto) as MockCrypto;
        controllerCrypto.entropic = deviceCrypto.entropic = true;

        await controller.start();
        const { passcode, discriminator } = device.state.commissioning;
        await MockTime.resolve(controller.peers.commission({ passcode, discriminator, timeout: Seconds(90) }), {
            macrotasks: true,
        });

        controllerCrypto.entropic = deviceCrypto.entropic = false;

        return { controller, device };
    }

    /**
     * Get the protocol-level Peer from the PeerSet.
     */
    function protocolPeer(controller: { env: { get: (key: any) => any } }): Peer {
        const peerSet = controller.env.get(PeerSet);
        const peers = [...peerSet];
        expect(peers).length.greaterThan(0);
        return peers[0];
    }

    describe("TCP interface availability", () => {
        it("registers TCP interface on controller when tcp is enabled", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const exchanges = controller.env.get(ExchangeManager);
            expect(exchanges.hasInterfaceFor(ChannelType.TCP)).true;
            expect(exchanges.hasInterfaceFor(ChannelType.UDP)).true;
        });

        it("does not register TCP interface when tcp is disabled", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site);

            const exchanges = controller.env.get(ExchangeManager);
            expect(exchanges.hasInterfaceFor(ChannelType.TCP)).false;
            expect(exchanges.hasInterfaceFor(ChannelType.UDP)).true;
        });

        it("registers TCP interface on device when tcp is enabled", async () => {
            await using site = new MockSite();
            const { device } = await commissionPair(site, undefined, { tcp: true });

            const exchanges = device.env.get(ExchangeManager);
            expect(exchanges.hasInterfaceFor(ChannelType.TCP)).true;
        });

        it("accepts and announces the configured TCP maxMessageSize", async () => {
            await using site = new MockSite();
            const device = await site.addDevice({
                network: { tcp: { incoming: true, outgoing: true, maxMessageSize: 100_000 } },
            });

            expect(device.env.get(SessionManager).sessionParameters.maxTcpMessageSize).equal(100_000);
            expect(await tcpFrameClosesConnection(device, 100)).false;
            expect(await tcpFrameClosesConnection(device, 70_000)).false;
            expect(await tcpFrameClosesConnection(device, 100_001)).true;
        });

        it("refuses to start with a TCP maxMessageSize below the UDP message size", async () => {
            await using site = new MockSite();
            const device = await site.addDevice({
                network: { tcp: { incoming: true, maxMessageSize: 0 } },
                online: false,
            });

            await expect(device.start()).rejectedWith("network.tcp.maxMessageSize of 0");
        });

        it("refuses to start with a TCP maxMessageSize above the uint32 range", async () => {
            await using site = new MockSite();
            const device = await site.addDevice({
                network: { tcp: { incoming: true, maxMessageSize: 2 ** 32 } },
                online: false,
            });

            await expect(device.start()).rejectedWith("network.tcp.maxMessageSize of 4294967296");
        });

        it("ignores the TCP maxMessageSize while TCP is disabled", async () => {
            await using site = new MockSite();
            const device = await site.addDevice({ network: { tcp: { maxMessageSize: 0 } } });

            expect(device.env.get(SessionManager).sessionParameters.maxTcpMessageSize).undefined;
        });

        it("stops announcing TCP after a restart with TCP disabled", async () => {
            await using site = new MockSite();
            const device = await site.addDevice({ network: { tcp: true } });
            expect(device.env.get(SessionManager).sessionParameters.supportedTransports.tcpServer).true;

            await device.stop();
            await device.set({ network: { tcp: false } });
            await device.start();

            const { supportedTransports, maxTcpMessageSize } = device.env.get(SessionManager).sessionParameters;
            expect(supportedTransports).deep.equal({ tcpClient: false, tcpServer: false });
            expect(maxTcpMessageSize).undefined;
        });

        it("enables TCP on controller only (outgoing)", async () => {
            await using site = new MockSite();
            const { controller, device } = await commissionPair(site, { tcp: { outgoing: true } }, undefined);

            const controllerExchanges = controller.env.get(ExchangeManager);
            expect(controllerExchanges.hasInterfaceFor(ChannelType.TCP)).true;

            const deviceExchanges = device.env.get(ExchangeManager);
            expect(deviceExchanges.hasInterfaceFor(ChannelType.TCP)).false;
        });
    });

    describe("transport preference wiring", () => {
        it("propagates UDP preference (default) — peer has no TCP preference", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true, transportPreference: "udp" }, { tcp: true });

            const peer = protocolPeer(controller);
            // "udp" preference should leave peer.transportPreference as undefined (the default)
            expect(peer.transportPreference).undefined;
        });

        it("leaves peer preference undefined when no preference is configured", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site);

            const peer = protocolPeer(controller);
            expect(peer.transportPreference).undefined;
        });

        it("allows setting TCP preference directly on protocol peer", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            expect(peer.transportPreference).undefined;

            // Direct assignment should work (this is how NetworkClient sets it)
            peer.transportPreference = ChannelType.TCP;
            expect(peer.transportPreference).equals(ChannelType.TCP);

            // And can be cleared
            peer.transportPreference = undefined;
            expect(peer.transportPreference).undefined;
        });
    });

    describe("commissioning transport", () => {
        it("commissions over UDP when TCP is enabled on both sides", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            // After commissioning, the operational CASE session should be UDP
            const peer = protocolPeer(controller);
            const session = peer.newestSession();
            expect(session).not.undefined;
            expect(session!.channel.transportChannel.type).equals(ChannelType.UDP);
        });

        it("stores UDP addresses after commissioning with TCP enabled", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer1 = controller.peers.get("peer1")!;
            expect(peer1).not.undefined;

            const addresses = peer1.state.commissioning.addresses;
            expect(addresses).not.undefined;
            const ipAddresses = addresses!.filter(a => ServerAddress.isIp(a));
            expect(ipAddresses.length).greaterThan(0);
        });
    });

    describe("UDP operational behavior", () => {
        it("invokes over UDP with default (no TCP) config", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site);

            expect(controller.peers.size).equals(1);

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1 = peer1.parts.get("ep1")!;
            expect(ep1).not.undefined;

            await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());

            const peer = protocolPeer(controller);
            const session = peer.newestSession();
            expect(session).not.undefined;
            expect(session!.channel.transportChannel.type).equals(ChannelType.UDP);
        });

        it("invokes over UDP when TCP is enabled but not preferred", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true, transportPreference: "udp" }, { tcp: true });

            expect(controller.peers.size).equals(1);

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1 = peer1.parts.get("ep1")!;
            expect(ep1).not.undefined;

            await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());

            const peer = protocolPeer(controller);
            const session = peer.newestSession();
            expect(session).not.undefined;
            expect(session!.channel.transportChannel.type).equals(ChannelType.UDP);
        });

        it("subscribes and receives updates over UDP when TCP is enabled but not preferred", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true, transportPreference: "udp" }, { tcp: true });

            const peer1 = await subscribedPeer(controller, "peer1");
            const ep1 = peer1.parts.get("ep1")!;
            expect(ep1).not.undefined;

            // Trigger a state change via invoke and verify the subscription delivers it
            const receivedUpdate = new Promise<boolean>(resolve => ep1.eventsOf(OnOffClient).onOff$Changed.on(resolve));

            await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());
            await MockTime.resolve(receivedUpdate);

            // Session remains UDP
            const peer = protocolPeer(controller);
            const session = peer.newestSession();
            expect(session).not.undefined;
            expect(session!.channel.transportChannel.type).equals(ChannelType.UDP);
        });
    });

    describe("soft TCP preference fallback", () => {
        it("connects via UDP when transportPreference=TCP but device does not advertise TCP server", async () => {
            await using site = new MockSite();
            // Controller has TCP enabled, device does not — so the device mDNS will not advertise the
            // TCP server bit and the soft preference must be suppressed at the connect path.
            const { controller } = await commissionPair(site, { tcp: true }, /* deviceNetwork: */ undefined);

            const peer = protocolPeer(controller);
            expect(peer.descriptor.discoveryData?.T?.tcpServer).not.true;

            // Opt the peer into TCP preference. Without the soft-fallback fix this would lock the
            // connect process to TCP-only and never establish a session.
            peer.transportPreference = ChannelType.TCP;

            // Force a fresh connect by closing the existing session, then asking for one again.
            const oldSession = peer.newestSession();
            expect(oldSession).not.undefined;
            await oldSession!.initiateClose();

            const newSession = await MockTime.resolve(peer.connect(), { macrotasks: true });
            expect(newSession).not.undefined;
            expect(newSession!.channel.transportChannel.type).equals(ChannelType.UDP);
        });
    });

    describe("session-parameter TCP gate", () => {
        it("honors TCP when the peer's session parameters report TCP server support", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            expect(peer.sessionParameters.supportedTransports?.tcpServer).true;
            expect(peer.resolveTransports(undefined, ChannelType.TCP)).deep.equals([ChannelType.TCP, ChannelType.UDP]);
        });

        it("falls back to UDP when the peer's session parameters do not report TCP server support", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            peer.descriptor.reportedSessionParameters = {
                ...peer.sessionParameters,
                supportedTransports: { tcpClient: false, tcpServer: false },
            };

            expect(peer.resolveTransports(undefined, ChannelType.TCP)).undefined;
        });

        it("attempts TCP when session parameters omit TCP support but mDNS advertises a TCP server", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            // Some 1.5+ peers omit SUPPORTED_TRANSPORTS (tag 8) yet serve TCP; mDNS T must then decide.
            peer.descriptor.reportedSessionParameters = { ...peer.sessionParameters, supportedTransports: {} };
            expect(peer.sessionParameters.supportedTransports?.tcpServer).undefined;
            expect(peer.descriptor.discoveryData?.T?.tcpServer).true;

            expect(peer.resolveTransports(undefined, ChannelType.TCP)).deep.equals([ChannelType.TCP, ChannelType.UDP]);
        });

        it("falls back to UDP as soon as the live TXT record drops the TCP server", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            peer.descriptor.reportedSessionParameters = { ...peer.sessionParameters, supportedTransports: {} };
            const { name } = peer.service;
            for (const record of [...name.records]) {
                if (record.recordType === DnsRecordType.TXT) {
                    name.deleteRecord(record);
                }
            }
            name.installRecord({
                name: name.qname,
                recordType: DnsRecordType.TXT,
                recordClass: DnsRecordClass.IN,
                flushCache: true,
                ttl: Seconds(120),
                value: [Bytes.fromString("SII=5000")],
            });

            // The descriptor still holds the T the device advertised before
            expect(peer.descriptor.discoveryData?.T?.tcpServer).true;
            expect(peer.resolveTransports(undefined, ChannelType.TCP)).undefined;
        });

        it("falls back to UDP when session parameters omit TCP support and mDNS does not advertise a TCP server", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, /* deviceNetwork: */ undefined);

            const peer = protocolPeer(controller);
            peer.descriptor.reportedSessionParameters = { ...peer.sessionParameters, supportedTransports: {} };
            expect(peer.sessionParameters.supportedTransports?.tcpServer).undefined;
            expect(peer.descriptor.discoveryData?.T?.tcpServer).not.true;

            expect(peer.resolveTransports(undefined, ChannelType.TCP)).undefined;
        });
    });

    describe("tcp-unsupported flag", () => {
        it("falls back to UDP after a peer is flagged TCP-unsupported", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            expect(peer.resolveTransports(undefined, ChannelType.TCP)).deep.equals([ChannelType.TCP, ChannelType.UDP]);

            peer.markTcpUnsupported();
            expect(peer.resolveTransports(undefined, ChannelType.TCP)).undefined;
        });

        it("clears the flag when a later session reports TCP server support", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            peer.markTcpUnsupported();

            for (const session of [...peer.sessions]) {
                await MockTime.resolve(session.initiateClose(), { macrotasks: true });
            }
            await MockTime.resolve(peer.connect(), { macrotasks: true });

            expect(peer.descriptor.tcpUnsupported).undefined;
            expect(peer.resolveTransports(undefined, ChannelType.TCP)).deep.equals([ChannelType.TCP, ChannelType.UDP]);
        });
    });

    describe("session parameter TCP support", () => {
        it("reports TCP server support in session parameters when incoming TCP is enabled", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, { tcp: true });

            const peer = protocolPeer(controller);
            expect(peer.sessionParameters.supportedTransports?.tcpServer).true;
        });

        it("does not report TCP server support when the device has no TCP", async () => {
            await using site = new MockSite();
            const { controller } = await commissionPair(site, { tcp: true }, /* deviceNetwork: */ undefined);

            const peer = protocolPeer(controller);
            expect(peer.sessionParameters.supportedTransports?.tcpServer).to.not.equal(true);
        });
    });
});

/**
 * Opens a raw TCP connection to the node and sends a frame header announcing a message of {@link length} bytes.
 */
async function tcpFrameClosesConnection(node: ServerNode, length: number) {
    const network = node.env.get(Network);
    const details = await network.getIpMac("fake0");
    const ip = details?.ipV6[0];
    expect(ip).not.undefined;
    if (ip === undefined) {
        return false;
    }
    const connection = await network.connectTcp(ip, node.state.network.operationalPort);
    let closed = false;
    connection.onClose(() => {
        closed = true;
    });

    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, length, true);
    await connection.send(header);
    await MockTime.yield3();

    const closedByNode = closed;
    await connection.close();
    return closedByNode;
}
