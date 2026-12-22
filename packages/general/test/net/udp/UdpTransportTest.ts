/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    AbortedError,
    Bytes,
    Channel,
    isIpNetworkChannel,
    MockNetwork,
    NetworkError,
    NetworkSimulator,
    Time,
    TransportClosedError,
    UdpSocket,
    UdpSocketOptions,
    UdpTransport,
} from "#index.js";

const PEER_IP = "fd00::2";
const PEER_PORT = 5540;

/** A network that counts the sockets left open. */
class SocketCountingNetwork extends MockNetwork {
    openSockets = 0;

    override async createUdpSocket(options: UdpSocketOptions) {
        const socket = await super.createUdpSocket(options);
        this.openSockets++;
        const close = socket.close.bind(socket);
        socket.close = async () => {
            this.openSockets--;
            await close();
        };
        return socket;
    }
}

async function setup() {
    const simulator = new NetworkSimulator();
    const network = new SocketCountingNetwork(simulator, "00:11:22:33:44:01", ["fd00::1"]);
    const peerNetwork = new MockNetwork(simulator, "00:11:22:33:44:02", [PEER_IP]);
    const peer = await peerNetwork.createUdpSocket({ type: "udp6", listeningPort: PEER_PORT });

    const sourcePorts = new Array<number>();
    peer.onData((_netInterface, _host, port) => sourcePorts.push(port));

    const transport = await UdpTransport.create(network, "udp6");
    const received = new Array<{ channel: Channel<Bytes>; data: Bytes }>();
    const listener = transport.onData((channel, data) => received.push({ channel, data }));

    return {
        network,
        peer,
        transport,
        sourcePorts,
        received,

        async [Symbol.asyncDispose]() {
            await listener.close();
            await transport.close();
            await peer.close();
            await peerNetwork.close();
            await network.close();
        },
    };
}

describe("UdpTransport", () => {
    it("sends an exclusive channel from a port of its own", async () => {
        await using env = await setup();
        const { transport, sourcePorts } = env;

        const shared = await transport.openChannel({ type: "udp", ip: PEER_IP, port: PEER_PORT });
        const exclusive1 = await transport.openChannel(
            { type: "udp", ip: PEER_IP, port: PEER_PORT },
            { exclusive: true },
        );
        const exclusive2 = await transport.openChannel(
            { type: "udp", ip: PEER_IP, port: PEER_PORT },
            { exclusive: true },
        );

        await shared.send(Bytes.fromHex("01"));
        await exclusive1.send(Bytes.fromHex("02"));
        await exclusive2.send(Bytes.fromHex("03"));
        await Time.macrotask;

        expect(sourcePorts[0]).equals(transport.port);
        expect(new Set(sourcePorts).size).equals(3);
    });

    it("delivers replies to an exclusive port to the transport listeners", async () => {
        await using env = await setup();
        const { transport, peer, sourcePorts, received } = env;

        const exclusive = await transport.openChannel(
            { type: "udp", ip: PEER_IP, port: PEER_PORT },
            { exclusive: true },
        );
        await exclusive.send(Bytes.fromHex("01"));
        await Time.macrotask;
        await peer.send("fd00::1", sourcePorts[0], Bytes.fromHex("02"));
        await Time.macrotask;

        expect(received.length).equals(1);
        const { channel, data } = received[0];
        expect(Bytes.toHex(data)).equals("02");
        expect(isIpNetworkChannel(channel) && channel.networkAddress).deep.equals({
            type: "udp",
            ip: PEER_IP,
            port: PEER_PORT,
        });

        // The reply goes out from the exclusive port too
        await channel.send(Bytes.fromHex("03"));
        await Time.macrotask;
        expect(sourcePorts[1]).equals(sourcePorts[0]);
    });

    it("closes the socket of an exclusive channel with the channel", async () => {
        await using env = await setup();
        const { network, transport, peer, sourcePorts, received } = env;

        const exclusive = await transport.openChannel(
            { type: "udp", ip: PEER_IP, port: PEER_PORT },
            { exclusive: true },
        );
        await exclusive.send(Bytes.fromHex("01"));
        await Time.macrotask;
        expect(network.openSockets).equals(2);

        await exclusive.close();
        await exclusive.close();
        expect(network.openSockets).equals(1);

        await peer.send("fd00::1", sourcePorts[0], Bytes.fromHex("02"));
        await Time.macrotask;
        expect(received).deep.equals([]);
    });

    it("closes exclusive sockets when the transport closes", async () => {
        await using env = await setup();
        const { network, transport } = env;

        await transport.openChannel({ type: "udp", ip: PEER_IP, port: PEER_PORT }, { exclusive: true });
        expect(network.openSockets).equals(2);

        await transport.close();
        expect(network.openSockets).equals(0);
    });

    it("opens no exclusive socket for an aborted open", async () => {
        await using env = await setup();
        const { network } = env;

        let openings = 0;
        const transport = new UdpTransport(await network.createUdpSocket({ type: "udp6" }), async () => {
            openings++;
            throw new NetworkError("bind failed");
        });

        try {
            const abort = new AbortController();
            abort.abort();
            await expect(
                transport.openChannel(
                    { type: "udp", ip: PEER_IP, port: PEER_PORT },
                    { exclusive: true, abort: abort.signal },
                ),
            ).rejectedWith(AbortedError);
            expect(openings).equals(0);
        } finally {
            await transport.close();
        }
        expect(network.openSockets).equals(1);
    });

    it("closes a socket that finishes opening after the abort of its open", async () => {
        await using env = await setup();
        const { network } = env;

        let finishOpening!: (socket: UdpSocket) => void;
        const transport = new UdpTransport(
            await network.createUdpSocket({ type: "udp6" }),
            () => new Promise<UdpSocket>(resolve => (finishOpening = resolve)),
        );

        try {
            const abort = new AbortController();
            const opening = transport.openChannel(
                { type: "udp", ip: PEER_IP, port: PEER_PORT },
                { exclusive: true, abort: abort.signal },
            );
            abort.abort();
            finishOpening(await network.createUdpSocket({ type: "udp6" }));

            await expect(opening).rejectedWith(AbortedError);
            expect(transport.exclusiveSocketCount).equals(0);
            expect(network.openSockets).equals(2);
        } finally {
            await transport.close();
        }
        expect(network.openSockets).equals(1);
    });

    it("uses the shared socket when it cannot open another", async () => {
        await using env = await setup();
        const { network, peer, sourcePorts } = env;

        const socket = await network.createUdpSocket({ type: "udp6" });
        const transport = new UdpTransport(socket);
        try {
            const channel = await transport.openChannel(
                { type: "udp", ip: PEER_IP, port: PEER_PORT },
                { exclusive: true },
            );
            await channel.send(Bytes.fromHex("01"));
            await channel.close();
            await peer.send("fd00::1", socket.port, Bytes.fromHex("02"));
            await Time.macrotask;

            expect(sourcePorts).deep.equals([socket.port]);
            expect(network.openSockets).equals(2);
        } finally {
            await transport.close();
        }
    });

    it("keeps the socket open while a retained reference exists", async () => {
        await using env = await setup();
        const { network, transport } = env;

        const exclusive = await transport.openChannel(
            { type: "udp", ip: PEER_IP, port: PEER_PORT },
            { exclusive: true },
        );
        const release = exclusive.retain?.();
        expect(release).not.undefined;

        await exclusive.close();
        expect(network.openSockets).equals(2);
        expect(transport.exclusiveSocketCount).equals(1);

        release?.();
        release?.();
        expect(network.openSockets).equals(1);
        expect(transport.exclusiveSocketCount).equals(0);
    });

    it("uses the shared socket beyond the limit of exclusive sockets", async () => {
        await using env = await setup();
        const { network, sourcePorts } = env;

        const transport = new UdpTransport(
            await network.createUdpSocket({ type: "udp6" }),
            () => network.createUdpSocket({ type: "udp6" }),
            2,
        );
        try {
            for (let i = 0; i < 3; i++) {
                const channel = await transport.openChannel(
                    { type: "udp", ip: PEER_IP, port: PEER_PORT },
                    { exclusive: true },
                );
                await channel.send(Bytes.fromHex("01"));
            }
            await Time.macrotask;

            expect(transport.exclusiveSocketCount).equals(2);
            expect(sourcePorts[2]).equals(transport.port);
        } finally {
            await transport.close();
        }
        expect(network.openSockets).equals(1);
    });

    it("waits for a socket that is still opening when the transport closes", async () => {
        await using env = await setup();
        const { network } = env;

        let finishOpening!: (socket: UdpSocket) => void;
        const transport = new UdpTransport(
            await network.createUdpSocket({ type: "udp6" }),
            () => new Promise<UdpSocket>(resolve => (finishOpening = resolve)),
        );

        const opening = transport.openChannel({ type: "udp", ip: PEER_IP, port: PEER_PORT }, { exclusive: true });
        let socketsWhenClosed = -1;
        const closing = transport.close().then(() => (socketsWhenClosed = network.openSockets));

        await Time.macrotask;
        expect(socketsWhenClosed).equals(-1);

        finishOpening(await network.createUdpSocket({ type: "udp6" }));

        await expect(opening).rejectedWith(TransportClosedError);
        await closing;
        expect(socketsWhenClosed).equals(1);
        expect(transport.exclusiveSocketCount).equals(0);
        expect(network.openSockets).equals(1);
    });

    it("opens no exclusive socket after the transport closed", async () => {
        await using env = await setup();
        const { network, transport } = env;

        await transport.close();
        await expect(
            transport.openChannel({ type: "udp", ip: PEER_IP, port: PEER_PORT }, { exclusive: true }),
        ).rejectedWith(TransportClosedError);
        expect(network.openSockets).equals(0);
    });
});
