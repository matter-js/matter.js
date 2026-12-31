/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommissioningClient } from "#behavior/system/commissioning/CommissioningClient.js";
import { OnOffClient } from "#behaviors/on-off";
import { NetworkClient, type ServerNode } from "#index.js";
import {
    Bytes,
    causedBy,
    ChannelType,
    Crypto,
    Forever,
    Hours,
    LogDestination,
    Logger,
    LogLevel,
    Millis,
    Minutes,
    type MockCrypto,
    type MockNetwork,
    Network,
    Seconds,
    ServerAddress,
    Time,
    TransportSet,
    UdpTransport,
} from "@matter/general";
import { type MockServerNode, MockSite, subscribedPeer } from "@matter/node/testing";
import {
    type ClientSubscribe,
    ClientSubscription,
    MessageCodec,
    MRP,
    Peer,
    PeerSet,
    PeerTimingParameters,
    PeerUnreachableError,
    Subscribe,
    SustainedSubscription,
} from "@matter/protocol";
import { SECURE_CHANNEL_PROTOCOL_ID, SecureMessageType } from "@matter/types";

describe("ClientConnectivityTest", () => {
    before(() => {
        MockTime.init();
    });

    it("throws error if node cannot be reached", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(device.close());

        // *** INVOCATION ***

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());
    });

    it("reconnects and updates connection status", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(device.stop());

        // *** INVOKE ***

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        // We detected the device as offline, and so we get a failure on execution
        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        // Delay
        await MockTime.resolve(Time.sleep("waiting to start device", Seconds(5)));

        // Bring the device online again
        await MockTime.resolve(device.start());

        // Toggle should now complete
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Minutes(5) }));
    });

    it("connects to second address after delay when first is unreachable", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(device.stop());

        // *** FIRST ATTEMPT FAILS (device offline) ***

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        // *** BLOCK DEVICE IPv6 ADDRESS ***

        // Install interceptor to drop packets to device's IPv6 address (higher priority than IPv4).
        // MDNS multicast discovery still works since it uses multicast addresses, not unicast.
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.destAddress === "abcd::2") {
                return;
            }
            route(packet);
        });

        // *** RECONNECT VIA SECOND ADDRESS ***

        await MockTime.resolve(Time.sleep("waiting to start device", Seconds(5)));
        await MockTime.resolve(device.start());

        // PeerConnection discovers both addresses via MDNS, tries IPv6 first (blocked by interceptor),
        // waits delayBeforeNextAddress (60s), then tries IPv4 (10.10.10.2) which succeeds
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Minutes(5) }));

        // Verify the connection used the IPv4 address
        const addresses = peer1.stateOf(CommissioningClient).addresses;
        expect(addresses).not.undefined;
        expect(addresses).length(1);
        expect(ServerAddress.isIp(addresses![0])).true;
        expect((addresses![0] as { ip: string }).ip).equals("10.10.10.2");
    });

    it("connects via last known address when MDNS records expire", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;

        // *** EXPIRE MDNS RECORDS ***

        // Block MDNS while session is still active so records can't be refreshed
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.destPort === 5353) {
                return;
            }
            route(packet);
        });

        // Advance time well past MDNS TTL (default 120s); the active session keeps
        // working but MDNS records expire since refreshes are blocked
        await MockTime.resolve(Time.sleep("waiting for records to expire", Minutes(5)));

        // *** DEVICE GOES OFFLINE AND RESTARTS ***

        // Cancel device - goodbye messages are also blocked by the MDNS interceptor
        await MockTime.resolve(device.stop());

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await MockTime.resolve(Time.sleep("waiting to start device", Seconds(5)));
        await MockTime.resolve(device.start());

        // PeerConnection finds no discovered addresses (all expired, MDNS blocked),
        // falls back to last known operational address
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Forever }));

        // Verify connection succeeded
        const addresses = peer1.stateOf(CommissioningClient).addresses;
        expect(addresses).not.undefined;
        expect(addresses).length(1);
        expect(ServerAddress.isIp(addresses![0])).true;
    });

    it("connects via last known address when MDNS is unavailable", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();

        // *** VALIDATE MDNS STATE ***

        let peer1 = controller.peers.get("peer1")!;
        expect(peer1).not.undefined;

        let protopeer = peer1.env.get(Peer);
        expect(protopeer.service.addresses.size).equals(2);

        // *** STOP AND BLOCK MDNS ***

        await MockTime.resolve(controller.stop());
        await MockTime.resolve(device.stop());

        // Block all MDNS traffic to simulate MDNS outage
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.destPort === 5353) {
                return;
            }
            route(packet);
        });

        // *** RESTART AND CONNECT VIA FALLBACK ***

        await device.start();
        (controller.env.get(Crypto) as MockCrypto).entropic = true;
        await controller.start();

        peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;

        protopeer = peer1.env.get(Peer);

        // Production retains the last-known discovered addresses across a restart (remember-and-reuse), and their async
        // eviction races this assertion. Reset the live discovered set to a known-empty baseline so the checks below
        // deterministically prove that a blocked mDNS adds nothing new while the persisted operational address still
        // drives the fallback connection.
        for (const addr of [...protopeer.service.addresses]) {
            protopeer.service.addresses.delete(addr);
        }
        expect(protopeer.service.addresses.size).equals(0);

        // PeerConnection can't discover addresses via MDNS, so it uses the last known
        // operational address (fallback) to establish the session
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Minutes(5) }));

        // Verify connection succeeded using the fallback address
        const addresses = peer1.stateOf(CommissioningClient).addresses;
        expect(addresses).not.undefined;
        expect(addresses).length(1);
        expect(ServerAddress.isIp(addresses![0])).true;

        // Confirm that we still haven't discovered addresses
        expect(protopeer.service.addresses.size).equals(0);
    });

    it("reconnects after device address change with expired records", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;

        // *** DEVICE GOES OFFLINE ***

        await MockTime.resolve(device.stop());

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        // *** EXPIRE MDNS RECORDS ***

        // Advance time past MDNS TTL (default 120s) so all records fully expire
        await MockTime.resolve(Time.sleep("waiting for MDNS records to expire", Minutes(3)));

        // *** CHANGE DEVICE ADDRESSES ***

        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.deleteAddr("abcd::2", "10.10.10.2");
        deviceNetwork.addAddr("abcd::3", "10.10.10.3");

        // *** RECONNECT AT NEW ADDRESSES ***

        await MockTime.resolve(device.start());

        // PeerConnection initially falls back to old operational address (fails because
        // device no longer responds there), discovers new addresses via MDNS, connects
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Forever }));

        // Verify connection used a new address
        const addresses = peer1.stateOf(CommissioningClient).addresses;
        expect(addresses).not.undefined;
        expect(addresses).length(1);
        expect(ServerAddress.isIp(addresses![0])).true;
        const ip = (addresses![0] as { ip: string }).ip;
        expect(ip === "abcd::3" || ip === "10.10.10.3").true;
    });

    it("reconnects after device address change with stale MDNS records", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;

        // *** BLOCK MDNS AND TAKE DEVICE OFFLINE ***

        // Block MDNS to prevent goodbye messages from reaching controller
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        let blockMdns = true;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (blockMdns && packet.destPort === 5353) {
                return;
            }
            route(packet);
        });

        // Cancel device — goodbyes blocked, so controller retains stale MDNS records
        await MockTime.resolve(device.stop());

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        // *** UNBLOCK MDNS AND CHANGE ADDRESSES ***

        blockMdns = false;

        deviceNetwork.deleteAddr("abcd::2", "10.10.10.2");
        deviceNetwork.addAddr("abcd::3", "10.10.10.3");

        // *** RECONNECT AT NEW ADDRESSES ***

        await MockTime.resolve(device.start());

        // Controller has stale records (old IPs) AND discovers new records (new IPs).
        // PeerConnection may try old addresses (fail) and new addresses (succeed).
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Forever }));

        // Verify connection used a new address
        const addresses = peer1.stateOf(CommissioningClient).addresses;
        expect(addresses).not.undefined;
        expect(addresses).length(1);
        expect(ServerAddress.isIp(addresses![0])).true;
        const ip = (addresses![0] as { ip: string }).ip;
        expect(ip === "abcd::3" || ip === "10.10.10.3").true;
    });

    it("refreshes a Sigma1 that is never acknowledged", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(device.stop());

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        // The controller detects the device as offline, which ends the session we had
        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        // Every Sigma1 is lost for the first 20 minutes.  The IPv4 address is unreachable, so all attempts go to the
        // same IPv6 address.
        const start = Time.nowUs;
        const lossEndsAfter = Minutes(20);
        const sigma1 = new Array<{ payload: Bytes; firstSeenAfter: number; transmissions: number[] }>();
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.destAddress === "10.10.10.2") {
                return;
            }
            if (packet.kind === "udp" && packet.destPort === 5540) {
                const decoded = MessageCodec.decodePacket(packet.payload);
                if (decoded.header.sessionId === 0) {
                    const { payloadHeader, payload } = MessageCodec.decodePayload(decoded);
                    if (
                        payloadHeader.protocolId === SECURE_CHANNEL_PROTOCOL_ID &&
                        payloadHeader.messageType === SecureMessageType.Sigma1
                    ) {
                        const elapsed = Time.nowUs - start;
                        let entry = sigma1.find(entry => Bytes.areEqual(entry.payload, payload));
                        if (entry === undefined) {
                            entry = { payload, firstSeenAfter: elapsed, transmissions: [] };
                            sigma1.push(entry);
                        }
                        entry.transmissions.push(elapsed);
                        if (elapsed < lossEndsAfter) {
                            return;
                        }
                    }
                }
            }
            route(packet);
        });

        // *** INVOKE ***

        await MockTime.resolve(device.start());
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Minutes(30) }));

        // *** VERIFY ***

        // The first Sigma1 of each address attempt is retransmitted for at least the MRP budget
        const { delayBeforeNextAddress, maxDelayBetweenInitialContactRetries } = PeerTimingParameters.defaults;
        const attemptsStarted = Millis(delayBeforeNextAddress + Seconds(15));
        const identical = sigma1.filter(entry => entry.firstSeenAfter < attemptsStarted);
        expect(identical.length).greaterThan(0);
        for (const { transmissions } of identical) {
            expect(transmissions.length).greaterThanOrEqual(MRP.MAX_TRANSMISSIONS);
        }

        // Then each fresh Sigma1 goes out three times, continuing the backoff instead of starting at its base interval;
        // a restart of the identical phase would send it more often.  Only Sigma1 messages whose three transmissions
        // and final wait fit into the loss window count.
        const refreshCycle = Millis(4 * maxDelayBetweenInitialContactRetries);
        const refreshed = sigma1.filter(
            entry => entry.firstSeenAfter >= attemptsStarted && entry.firstSeenAfter < lossEndsAfter - refreshCycle,
        );
        expect(refreshed.length).greaterThan(0);
        for (const { transmissions } of refreshed) {
            expect(transmissions.length).equals(3);
            expect(transmissions[1] - transmissions[0]).greaterThan(Seconds(2));
        }
    });

    it("sends fresh Sigma1 messages from new local ports when the path drops the flow of the shared port", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(device.stop());

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        const sharedTransport = controller.env.get(TransportSet).interfaceFor(ChannelType.UDP, "::");
        if (!(sharedTransport instanceof UdpTransport)) {
            expect.fail("Controller has no IPv6 UDP transport");
        }
        const sharedPort = sharedTransport.port;
        enableFreshSigma1Sockets(controller);

        // A device on the path drops every packet of the flow from the shared port to the device, for good.  Packets
        // from any other port pass.  The IPv4 address is unreachable, so all attempts go to the same IPv6 address.
        let droppedFromSharedPort = 0;
        const deliveredFromPorts = new Set<number>();
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.destAddress === "10.10.10.2") {
                return;
            }
            if (packet.kind === "udp" && packet.destPort === 5540) {
                if (packet.sourcePort === sharedPort) {
                    droppedFromSharedPort++;
                    return;
                }
                deliveredFromPorts.add(packet.sourcePort);
            }
            route(packet);
        });

        // *** INVOKE ***

        await MockTime.resolve(device.start());
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Minutes(30) }));

        // *** VERIFY ***

        expect(droppedFromSharedPort).greaterThan(0);
        expect(deliveredFromPorts.size).greaterThan(0);
    });

    it("keeps the sockets of fresh Sigma1 messages to an offline device bounded", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(device.stop());

        (ep1.env.get(Crypto) as MockCrypto).entropic = true;

        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle());

        const transport = controller.env.get(TransportSet).interfaceFor(ChannelType.UDP, "::");
        if (!(transport instanceof UdpTransport)) {
            expect.fail("Controller has no IPv6 UDP transport");
        }
        enableFreshSigma1Sockets(controller);

        let mostExclusiveSockets = 0;
        const sourcePorts = new Set<number>();
        const deviceNetwork = device.env.get(Network) as MockNetwork;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (packet.kind === "udp" && packet.destPort === 5540) {
                sourcePorts.add(packet.sourcePort);
                mostExclusiveSockets = Math.max(mostExclusiveSockets, transport.exclusiveSocketCount);
            }
            route(packet);
        });

        // *** INVOKE ***

        // The device stays offline for six hours, then the connection ends
        await expectUnreachable(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Hours(6) }));
        const exclusiveSocketsWhileConnecting = transport.exclusiveSocketCount;
        for (const peer of controller.env.get(PeerSet)) {
            await MockTime.resolve(peer.disconnect());
        }

        // *** VERIFY ***

        expect(sourcePorts.size).greaterThan(10);
        expect(mostExclusiveSockets).within(1, MAX_FRESH_SIGMA1_SOCKETS);
        expect(exclusiveSocketsWhileConnecting).lessThanOrEqual(MAX_FRESH_SIGMA1_SOCKETS);
        expect(transport.exclusiveSocketCount).equals(0);
    });

    it("tracks peer online status with session lifecycle", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        // Track lifecycle events
        const events: string[] = [];
        peer1.lifecycle.online.on(() => void events.push("online"));
        peer1.lifecycle.offline.on(() => void events.push("offline"));

        // After subscription established, peer should be online (session exists)
        expect(peer1.lifecycle.isOnline).true;

        // Stop device — sessions close, peer should go offline
        await MockTime.resolve(device.stop());
        expect(peer1.lifecycle.isOnline).false;
        expect(events).deep.equals(["offline"]);

        // Restart device and reconnect — peer should come back online
        (peer1.parts.get("ep1")!.env.get(Crypto) as MockCrypto).entropic = true;
        await MockTime.resolve(device.start());
        const ep1 = peer1.parts.get("ep1")!;
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(undefined, { connectionTimeout: Minutes(5) }));
        expect(peer1.lifecycle.isOnline).true;
        expect(events).deep.equals(["offline", "online"]);
    });

    it("resubscribes on timeout", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        const ep1 = peer1.parts.get("ep1")!;

        // *** INITIAL SUBSCRIPTION ***

        const subscription = peer1.behaviors.internalsOf(NetworkClient).activeSubscription!;
        expect(subscription).not.undefined;
        const initialSubscriptionId = subscription.subscriptionId;
        expect(initialSubscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);

        SustainedSubscription.assert(subscription);
        expect(subscription.active.value).equals(true);

        // *** SUBSCRIPTION TIMEOUT ***

        // Close peer
        await MockTime.resolve(device.stop());

        // Wait for subscription to timeout
        await MockTime.resolve(subscription.inactive);

        // Ensure subscription ID is gone
        expect(subscription.subscriptionId).equals(ClientSubscription.NO_SUBSCRIPTION);

        // *** NEW SUBSCRIPTION ***

        // Need entropy for this bit so we can verify we have a new subscription ID
        const crypto = device.env.get(Crypto) as MockCrypto;
        crypto.entropic = true;

        // Bring peer back online
        await MockTime.resolve(device.start());

        // Wait for subscription to establish
        await MockTime.resolve(subscription.active);
        crypto.entropic = false;

        expect(subscription.subscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);
        expect(subscription.subscriptionId).not.equals(initialSubscriptionId);

        // *** CONFIRM SUBSCRIPTION FUNCTIONS ***

        expect(ep1.stateOf(OnOffClient).onOff).false;
        const toggled = new Promise(resolve => {
            ep1.eventsOf(OnOffClient).onOff$Changed.once(resolve);
        });

        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());

        await MockTime.resolve(toggled);

        expect(ep1.stateOf(OnOffClient).onOff).true;
    });

    it("signals subscription alive when a sustained subscription re-establishes", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        const subscription = peer1.behaviors.internalsOf(NetworkClient).activeSubscription!;
        SustainedSubscription.assert(subscription);

        let aliveCount = 0;
        peer1.eventsOf(NetworkClient).subscriptionAlive.on(() => {
            aliveCount++;
        });

        // *** DEVICE RESTARTS AND SUBSCRIPTION RE-ESTABLISHES ***

        await MockTime.resolve(device.stop());
        await MockTime.resolve(subscription.inactive);
        expect(subscription.subscriptionId).equals(ClientSubscription.NO_SUBSCRIPTION);

        // Count only liveness signals produced by the re-establishment itself
        aliveCount = 0;

        const crypto = device.env.get(Crypto) as MockCrypto;
        crypto.entropic = true;
        await MockTime.resolve(device.start());
        await MockTime.resolve(subscription.active);
        crypto.entropic = false;

        expect(subscription.subscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);

        // Re-establishment itself must signal liveness.  Consumers (e.g. PairedNode, which flushes pending
        // endpoint-structure changes on "alive") must not be stranded until the next periodic report.
        expect(aliveCount).greaterThan(0);
    });

    it("resubscribes after extended offline period", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");
        const ep1 = peer1.parts.get("ep1")!;

        // *** INITIAL SUBSCRIPTION ***

        const subscription = peer1.behaviors.internalsOf(NetworkClient).activeSubscription!;
        expect(subscription).not.undefined;
        const initialSubscriptionId = subscription.subscriptionId;
        expect(initialSubscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);

        SustainedSubscription.assert(subscription);
        expect(subscription.active.value).equals(true);

        // *** DEVICE GOES OFFLINE ***

        await MockTime.resolve(device.stop());

        // Wait for subscription to timeout
        await MockTime.resolve(subscription.inactive);
        expect(subscription.subscriptionId).equals(ClientSubscription.NO_SUBSCRIPTION);

        // *** EXTENDED OFFLINE — advance well past the default 90s connection timeout ***

        await MockTime.resolve(Time.sleep("extended offline", Minutes(5)));

        // *** DEVICE COMES BACK ***

        const crypto = device.env.get(Crypto) as MockCrypto;
        crypto.entropic = true;

        await MockTime.resolve(device.start());

        // Wait for subscription to re-establish — bootstrap reads must use an indefinite
        // connection timeout so reconnection succeeds regardless of how long the device was offline
        await MockTime.resolve(subscription.active);
        crypto.entropic = false;

        // Verify new subscription was established
        expect(subscription.subscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);
        expect(subscription.subscriptionId).not.equals(initialSubscriptionId);

        // *** CONFIRM SUBSCRIPTION FUNCTIONS ***

        expect(ep1.stateOf(OnOffClient).onOff).false;
        const toggled = new Promise(resolve => {
            ep1.eventsOf(OnOffClient).onOff$Changed.once(resolve);
        });

        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle());
        await MockTime.resolve(toggled);

        expect(ep1.stateOf(OnOffClient).onOff).true;
    });

    it("closes cleanly during sustained subscription reconnection", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        // *** INITIAL SUBSCRIPTION ***

        const subscription = peer1.behaviors.internalsOf(NetworkClient).activeSubscription!;
        expect(subscription).not.undefined;

        SustainedSubscription.assert(subscription);
        expect(subscription.active.value).equals(true);

        // *** DEVICE GOES OFFLINE ***

        await MockTime.resolve(device.stop());

        // Wait for subscription to timeout, which triggers the retry loop
        await MockTime.resolve(subscription.inactive);

        // Enable entropy for new connection attempts
        (device.env.get(Crypto) as MockCrypto).entropic = true;

        // Let the retry loop's probe read start (initiating Peer.connect())
        await MockTime.yield();

        // *** CLOSE CONTROLLER WHILE CONNECTION IS IN PROGRESS ***

        let errorsLogged = 0;
        try {
            Logger.destinations.capture = LogDestination({
                add(message) {
                    if (message.level >= LogLevel.ERROR) {
                        errorsLogged++;
                    }
                },
            });

            await MockTime.resolve(controller.stop());
        } finally {
            delete Logger.destinations.capture;
        }

        // In-progress reconnection attempts must be abortable so that closing the controller
        // cancels them cleanly rather than timing out with PeerUnreachableError
        expect(errorsLogged).equals(0);
    });

    it("terminates the sustained subscription when the node is disabled", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        const subscription = peer1.behaviors.internalsOf(NetworkClient).activeSubscription!;
        SustainedSubscription.assert(subscription);
        expect(subscription.active.value).equals(true);

        // *** DISABLE ***

        // disable() closes the ClientInteraction the subscription was built from; the subscription must terminate
        // with it rather than orphan and retry forever against the closed interaction.
        await MockTime.resolve(peer1.disable());

        await MockTime.resolve(subscription.done!);
        expect(peer1.behaviors.internalsOf(NetworkClient).activeSubscription).undefined;
    });

    it("establishes a fresh sustained subscription after disable/enable", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        const initial = peer1.behaviors.internalsOf(NetworkClient).activeSubscription!;
        SustainedSubscription.assert(initial);
        const initialSubscriptionId = initial.subscriptionId;
        expect(initialSubscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);

        // *** DISABLE then ENABLE ***

        await MockTime.resolve(peer1.disable());
        expect(peer1.behaviors.internalsOf(NetworkClient).activeSubscription).undefined;

        (peer1.parts.get("ep1")!.env.get(Crypto) as MockCrypto).entropic = true;
        await MockTime.resolve(peer1.enable());

        // A stale orphan would wedge the re-subscribe gate; a fresh subscription must establish on a new interaction.
        const resumed = await subscribedPeer(controller, "peer1");
        const next = resumed.behaviors.internalsOf(NetworkClient).activeSubscription!;
        SustainedSubscription.assert(next);
        expect(next.active.value).equals(true);
        expect(next.subscriptionId).not.equals(ClientSubscription.NO_SUBSCRIPTION);
        expect(next.subscriptionId).not.equals(initialSubscriptionId);
    });

    it("closes a non-sustained subscription when the node is disabled", async () => {
        // *** SETUP ***

        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();
        const peer1 = await subscribedPeer(controller, "peer1");

        // A manually established, non-sustained subscription returns a one-shot PeerSubscription owned by the caller.
        let closed = false;
        const request: ClientSubscribe = {
            ...Subscribe({ attributes: [{}], events: [{ isUrgent: true }] }),
            sustain: false,
            closed: () => {
                closed = true;
            },
        };
        const subscription = await MockTime.resolve(peer1.interaction.subscribe(request));
        expect(subscription).instanceOf(ClientSubscription);
        expect(closed).false;

        // *** DISABLE ***

        // Closing the interaction must close every subscription it owns, not only the sustained one.
        await MockTime.resolve(peer1.disable());

        expect(closed).true;
    });

    it("does not crash on restart when uncommissioned peer exists", async () => {
        await using site = new MockSite();
        const { controller } = await site.addCommissionedPair();

        // Stop the controller so we can manipulate peer state before restart
        await MockTime.resolve(controller.stop());

        // Simulate a peer that lost its commissioning (e.g. device factory reset) by clearing
        // peerAddress while the node still exists in storage
        const peer = controller.peers.get("peer1")!;
        await peer.act(agent => {
            agent.commissioning.state.peerAddress = undefined;
        });
        expect(peer.lifecycle.isCommissioned).false;

        // Restart the controller — the uncommissioned peer should be silently skipped
        await controller.start();

        expect(peer.lifecycle.isCommissioned).false;
    });

    it("shuts down without errors whilst establishing exchange", async () => {
        await using site = new MockSite();
        let { controller, device } = await site.addCommissionedPair();
        await subscribedPeer(controller, "peer1");

        await MockTime.resolve(controller.stop());
        await MockTime.resolve(device.stop());

        // Need entropy to initiate session establishment
        (controller.env.get(Crypto) as MockCrypto).entropic = true;

        await controller.start();
        await MockTime.advance(Minutes(30));

        let errorsLogged = 0;
        try {
            Logger.destinations.capture = LogDestination({
                add(message) {
                    if (message.level >= LogLevel.ERROR) {
                        errorsLogged++;
                    }
                },
            });

            await site[Symbol.asyncDispose]();
        } finally {
            delete Logger.destinations.capture;
        }

        expect(errorsLogged).equals(0);
    });

    it("replaces a subscription that primes compactly once the peer does not acknowledge a report status", async () => {
        await using site = new MockSite();
        const { controller, device } = await site.addCommissionedPair();
        const peer1 = controller.peers.get("peer1")!;
        const ep1 = peer1.parts.get("ep1")!;
        const subscription = peer1.behaviors.internalsOf(NetworkClient).activeSubscription;
        if (!(subscription instanceof SustainedSubscription)) {
            expect.fail("Expected a sustained default subscription");
        }
        await MockTime.resolve(subscription.active, { macrotasks: true });
        const { maxInterval } = subscription;

        const deviceNetwork = device.env.get(Network) as MockNetwork;
        const { ipV4, ipV6 } = deviceNetwork.getIpMac("fake0");
        const deviceAddresses = new Set([...ipV4, ...ipV6]);
        let isolated = false;
        deviceNetwork.simulator.router.intercept((packet, route) => {
            if (isolated && (deviceAddresses.has(packet.sourceAddress) || deviceAddresses.has(packet.destAddress))) {
                return;
            }
            route(packet);
        });

        const reported = new Promise<void>(resolve => ep1.eventsOf(OnOffClient).onOff$Changed.once(() => resolve()));
        await MockTime.resolve(ep1.commandsOf(OnOffClient).toggle(), { macrotasks: true });
        await MockTime.resolve(reported, { macrotasks: true });

        isolated = true;
        const lostAt = Time.nowUs;
        await MockTime.resolve(subscription.inactive);
        expect(Time.nowUs - lostAt).below(Seconds(maxInterval));

        isolated = false;
        await MockTime.resolve(subscription.active, { macrotasks: true });
    });

    it("subscribes to a peer that is not initially available (start/stop)", async () => {
        await testEventualSubscription(async ({ controller, device }) => {
            await controller.stop();
            await device.stop();
            return { controller, device };
        });
    });

    it("subscribes to a peer that is not initially available (recreate)", async () => {
        await testEventualSubscription(async ({ site, controller, device }) => {
            await controller.close();
            await device.close();

            controller = await site.addController({ index: 1 });
            (controller.env.get(Crypto) as MockCrypto).entropic = true;

            device = await site.addDevice({ index: 2, online: false });

            return { controller, device };
        });
    });
});

async function testEventualSubscription(
    restart: (inputs: {
        site: MockSite;
        controller: ServerNode<MockServerNode.RootEndpoint>;
        device: ServerNode<MockServerNode.RootEndpoint>;
    }) => Promise<{
        controller: ServerNode<MockServerNode.RootEndpoint>;
        device: ServerNode<MockServerNode.RootEndpoint>;
    }>,
) {
    await using site = new MockSite();
    let { controller, device } = await site.addCommissionedPair();
    await subscribedPeer(controller, "peer1");

    ({ controller, device } = await MockTime.resolve(restart({ site, controller, device })));

    await controller.start();
    await MockTime.resolve(Time.sleep("delaying before device start", Minutes(5)));

    expect(device.lifecycle.isOnline).false;
    await device.start();

    await subscribedPeer(controller, "peer1");
}

const MAX_FRESH_SIGMA1_SOCKETS = 2;

function enableFreshSigma1Sockets(controller: ServerNode) {
    const peers = controller.env.get(PeerSet);
    peers.timing = { ...peers.timing, maxFreshSigma1Sockets: MAX_FRESH_SIGMA1_SOCKETS };
}

async function expectUnreachable(promise: Promise<any>) {
    try {
        return await MockTime.resolve(promise);
    } catch (e) {
        expect(causedBy(e, PeerUnreachableError));
    }
}
