/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AbortedError } from "#MatterError.js";
import { type Channel, ChannelType, type UdpNetworkChannel } from "#net/Channel.js";
import { type Network, NetworkError } from "#net/Network.js";
import type { Transport } from "#net/Transport.js";
import type { Bytes } from "#util/Bytes.js";
import { Observable } from "#util/index.js";
import { ServerAddress, type ServerAddressUdp } from "../ServerAddress.js";
import type { UdpSocket } from "./UdpSocket.js";

export class UdpTransport implements Transport {
    readonly #server: UdpSocket;
    readonly #openExclusiveSocket?: () => Promise<UdpSocket>;
    readonly #listeners = new Set<(channel: Channel<Bytes>, messageBytes: Bytes) => void>();
    readonly #exclusiveSockets = new Set<UdpSocket>();

    static async create(network: Network, type: "udp4" | "udp6", port?: number, host?: string, netInterface?: string) {
        const open = (listeningPort?: number) =>
            network.createUdpSocket({ listeningPort, type, netInterface, listeningAddress: host });
        return new UdpTransport(await open(port), () => open());
    }

    /**
     * @param openExclusiveSocket opens a socket bound like {@link server} on a port the operating system selects, for
     *   {@link Transport.OpenChannelOptions.exclusive}.  Without it, exclusive channels use {@link server}.
     */
    constructor(server: UdpSocket, openExclusiveSocket?: () => Promise<UdpSocket>) {
        this.#server = server;
        this.#openExclusiveSocket = openExclusiveSocket;
    }

    protected get server() {
        return this.#server;
    }

    supports(type: ChannelType, address: string) {
        return this.#server.supports(type, address);
    }

    async openChannel(address: ServerAddress, options?: Transport.OpenChannelOptions) {
        if (!ServerAddress.isIp(address)) {
            throw new NetworkError(`Unsupported address type for UDP interface`);
        }
        const { ip, port } = address;
        if (!options?.exclusive || this.#openExclusiveSocket === undefined) {
            return new UdpChannel(this.#server, ip, port);
        }

        const socket = await this.#openExclusiveSocket();
        this.#exclusiveSockets.add(socket);
        const close = async () => {
            if (this.#exclusiveSockets.delete(socket)) {
                await socket.close();
            }
        };
        if (options.abort?.aborted) {
            await close();
            throw new AbortedError(`Opening a UDP channel to ${ip}:${port} was aborted`);
        }

        // The peer replies to the port we send from, so this socket feeds the same listeners as the shared one
        socket.onData((_netInterface, peerHost, peerPort, data) => {
            for (const listener of this.#listeners) {
                listener(new UdpChannel(socket, peerHost, peerPort, close), data);
            }
        });

        return new UdpChannel(socket, ip, port, close);
    }

    onData(listener: (channel: Channel<Bytes>, messageBytes: Bytes) => void): Transport.Listener {
        this.#listeners.add(listener);
        const serverListener = this.#server.onData((_netInterface, peerHost, peerPort, data) => {
            listener(new UdpChannel(this.#server, peerHost, peerPort), data);
        });
        return {
            close: async () => {
                this.#listeners.delete(listener);
                await serverListener.close();
            },
        };
    }

    get port() {
        return this.#server.port;
    }

    async close() {
        for (const socket of this.#exclusiveSockets) {
            await socket.close();
        }
        this.#exclusiveSockets.clear();
        await this.#server.close();
    }

    addMembership(address: string) {
        return this.#server.addMembership(address);
    }

    dropMembership(address: string) {
        return this.#server.dropMembership(address);
    }
}

export class UdpChannel implements UdpNetworkChannel<Bytes> {
    readonly isReliable = false;
    readonly supportsLargeMessages = false;
    readonly type = ChannelType.UDP;
    readonly #server: UdpSocket;
    #peerAddress: string;
    #peerPort: number;
    readonly #close?: () => Promise<void>;
    readonly networkAddressChanged = Observable<[ServerAddressUdp]>();

    /**
     * @param close releases the socket when the channel owns it; the channel then owns {@link server} together with
     *   every other channel that has the same {@link close}
     */
    constructor(server: UdpSocket, peerAddress: string, peerPort: number, close?: () => Promise<void>) {
        this.#server = server;
        this.#peerAddress = peerAddress;
        this.#peerPort = peerPort;
        this.#close = close;
    }

    get maxPayloadSize() {
        return this.#server.maxPayloadSize;
    }

    send(data: Bytes, addressOverride?: ServerAddressUdp) {
        if (addressOverride) {
            return this.#server.send(addressOverride.ip, addressOverride.port, data);
        }
        return this.#server.send(this.#peerAddress, this.#peerPort, data);
    }

    get name() {
        return `${this.type}://${this.#peerAddress.includes(":") ? `[${this.#peerAddress}]` : this.#peerAddress}:${this.#peerPort}`;
    }

    get networkAddress(): ServerAddressUdp {
        return { type: "udp", ip: this.#peerAddress, port: this.#peerPort };
    }

    set networkAddress(address: ServerAddressUdp) {
        if (address.type !== "udp" || (address.ip === this.#peerAddress && address.port === this.#peerPort)) {
            return;
        }
        this.#peerAddress = address.ip;
        this.#peerPort = address.port;
        this.networkAddressChanged.emit(this.networkAddress);
    }

    /**
     * Closes the socket of an exclusive channel.  Does nothing for a channel on the shared socket of the transport.
     */
    async close() {
        await this.#close?.();
    }
}
