/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AbortedError } from "#MatterError.js";
import { type Channel, ChannelType, type UdpNetworkChannel } from "#net/Channel.js";
import { type Network, NetworkError, TransportClosedError } from "#net/Network.js";
import type { Transport } from "#net/Transport.js";
import type { Bytes } from "#util/Bytes.js";
import { BasicMultiplex, Observable } from "#util/index.js";
import { ServerAddress, type ServerAddressUdp } from "../ServerAddress.js";
import type { UdpSocket } from "./UdpSocket.js";

/**
 * A UDP {@link Transport} on one shared socket.
 *
 * With {@link Transport.OpenChannelOptions.exclusive}, a channel gets a socket of its own.  The socket closes when its
 * last user releases it:
 *
 * | User                                         | Takes a reference         | Releases it                        |
 * |----------------------------------------------|---------------------------|------------------------------------|
 * | The channel that {@link openChannel} returns | when it is opened         | {@link UdpChannel.close}           |
 * | Any holder of a channel on the socket        | {@link UdpChannel.retain} | the function that `retain` returns |
 *
 * {@link close} closes the remaining exclusive sockets regardless of their users and waits until a socket that is
 * still opening is closed too.
 */
export class UdpTransport implements Transport {
    /**
     * The default limit of exclusive sockets open at the same time.  An exclusive channel opened beyond the limit uses
     * the shared socket.
     */
    static readonly DEFAULT_MAX_EXCLUSIVE_SOCKETS = 32;

    readonly #server: UdpSocket;
    readonly #openExclusiveSocket?: () => Promise<UdpSocket>;
    readonly #maxExclusiveSockets: number;
    readonly #listeners = new Set<(channel: Channel<Bytes>, messageBytes: Bytes) => void>();
    readonly #exclusiveSockets = new Set<ExclusiveSocket>();
    readonly #exclusiveOpens = new Set<Promise<void>>();
    readonly #socketsClosing = new BasicMultiplex();
    #isClosed = false;

    static async create(network: Network, type: "udp4" | "udp6", port?: number, host?: string, netInterface?: string) {
        const open = (listeningPort?: number) =>
            network.createUdpSocket({ listeningPort, type, netInterface, listeningAddress: host });
        return new UdpTransport(await open(port), () => open());
    }

    /**
     * @param openExclusiveSocket opens a socket bound like {@link server} on a port the operating system selects, for
     *   {@link Transport.OpenChannelOptions.exclusive}.  Without it, exclusive channels use {@link server}.
     * @param maxExclusiveSockets the limit of exclusive sockets open at the same time, including sockets that are
     *   still opening
     */
    constructor(
        server: UdpSocket,
        openExclusiveSocket?: () => Promise<UdpSocket>,
        maxExclusiveSockets = UdpTransport.DEFAULT_MAX_EXCLUSIVE_SOCKETS,
    ) {
        this.#server = server;
        this.#openExclusiveSocket = openExclusiveSocket;
        this.#maxExclusiveSockets = maxExclusiveSockets;
    }

    protected get server() {
        return this.#server;
    }

    /**
     * The number of exclusive sockets that are open.
     */
    get exclusiveSocketCount() {
        return this.#exclusiveSockets.size;
    }

    supports(type: ChannelType, address: string) {
        return this.#server.supports(type, address);
    }

    /**
     * Opens a channel to {@link address}.
     *
     * An exclusive channel uses the shared socket when the transport cannot open sockets, or when it has as many
     * exclusive sockets open or opening as the limit it was constructed with.
     *
     * An already-aborted request fails without opening a socket.
     *
     * @throws TransportClosedError when the transport closes before an exclusive socket is open
     * @throws AbortedError when {@link Transport.OpenChannelOptions.abort} fires before an exclusive socket is open
     */
    async openChannel(address: ServerAddress, options?: Transport.OpenChannelOptions) {
        if (!ServerAddress.isIp(address)) {
            throw new NetworkError(`Unsupported address type for UDP interface`);
        }
        const { ip, port } = address;
        if (
            !options?.exclusive ||
            this.#openExclusiveSocket === undefined ||
            this.#exclusiveSockets.size + this.#exclusiveOpens.size >= this.#maxExclusiveSockets
        ) {
            return new UdpChannel(this.#server, ip, port);
        }
        if (this.#isClosed) {
            throw new TransportClosedError(`UDP transport is closed, cannot open a channel to ${ip}:${port}`);
        }
        if (options.abort?.aborted) {
            throw new AbortedError(`Opening a UDP channel to ${ip}:${port} was aborted`);
        }

        // Tracked so close() waits for the cleanup of a socket that binds only after it starts
        let openFinished!: () => void;
        const opening = new Promise<void>(resolve => (openFinished = resolve));
        this.#exclusiveOpens.add(opening);

        try {
            const udpSocket = await this.#openExclusiveSocket();

            if (this.#isClosed || options.abort?.aborted) {
                this.#socketsClosing.add(udpSocket.close(), "closing an exclusive UDP socket");
                if (this.#isClosed) {
                    throw new TransportClosedError(`UDP transport closed while opening a channel to ${ip}:${port}`);
                }
                throw new AbortedError(`Opening a UDP channel to ${ip}:${port} was aborted`);
            }

            const socket = new ExclusiveSocket(udpSocket, () => {
                this.#exclusiveSockets.delete(socket);
                this.#socketsClosing.add(udpSocket.close(), "closing an exclusive UDP socket");
            });
            this.#exclusiveSockets.add(socket);

            // The peer replies to the port we send from, so this socket feeds the same listeners as the shared one
            udpSocket.onData((_netInterface, peerHost, peerPort, data) => {
                for (const listener of this.#listeners) {
                    listener(new UdpChannel(udpSocket, peerHost, peerPort, socket), data);
                }
            });

            return new UdpChannel(udpSocket, ip, port, socket, true);
        } finally {
            this.#exclusiveOpens.delete(opening);
            openFinished();
        }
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
        this.#isClosed = true;
        for (const socket of [...this.#exclusiveSockets]) {
            socket.close();
        }
        while (this.#exclusiveOpens.size) {
            await Promise.all([...this.#exclusiveOpens]);
        }
        await this.#socketsClosing;
        await this.#server.close();
    }

    addMembership(address: string) {
        return this.#server.addMembership(address);
    }

    dropMembership(address: string) {
        return this.#server.dropMembership(address);
    }
}

/**
 * A socket that {@link UdpTransport} opened for {@link Transport.OpenChannelOptions.exclusive}.  Closes once the last of
 * its references is released, or when {@link close} is called.
 */
class ExclusiveSocket implements UdpChannel.SocketOwner {
    #references = 0;
    #isClosed = false;
    readonly #onClose: () => void;

    constructor(
        readonly socket: UdpSocket,
        onClose: () => void,
    ) {
        this.#onClose = onClose;
    }

    /**
     * Adds a reference.  The returned function releases it; later calls of that function do nothing.
     */
    retain() {
        this.#references++;
        let isReleased = false;
        return () => {
            if (isReleased) {
                return;
            }
            isReleased = true;
            if (--this.#references === 0) {
                this.close();
            }
        };
    }

    close() {
        if (this.#isClosed) {
            return;
        }
        this.#isClosed = true;
        this.#onClose();
    }
}

export class UdpChannel implements UdpNetworkChannel<Bytes> {
    readonly isReliable = false;
    readonly supportsLargeMessages = false;
    readonly type = ChannelType.UDP;
    readonly #server: UdpSocket;
    #peerAddress: string;
    #peerPort: number;
    readonly #exclusiveSocket?: UdpChannel.SocketOwner;
    #release?: () => void;
    readonly networkAddressChanged = Observable<[ServerAddressUdp]>();

    /**
     * @param exclusiveSocket the socket that {@link server} belongs to, when the transport opened it for this peer only
     * @param holdsReference whether the channel holds a reference to {@link exclusiveSocket} until it closes
     */
    constructor(
        server: UdpSocket,
        peerAddress: string,
        peerPort: number,
        exclusiveSocket?: UdpChannel.SocketOwner,
        holdsReference = false,
    ) {
        this.#server = server;
        this.#peerAddress = peerAddress;
        this.#peerPort = peerPort;
        this.#exclusiveSocket = exclusiveSocket;
        if (holdsReference) {
            this.#release = exclusiveSocket?.retain();
        }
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
     * Keeps the socket of an exclusive channel open until the returned function runs, also after this channel closes.
     * Does nothing for a channel on the shared socket of the transport.
     */
    retain() {
        return this.#exclusiveSocket?.retain() ?? (() => {});
    }

    /**
     * Releases the reference of the channel that {@link UdpTransport.openChannel} returned for an exclusive socket.
     * Does nothing for other channels.
     */
    async close() {
        this.#release?.();
        this.#release = undefined;
    }
}

export namespace UdpChannel {
    /**
     * Counts the users of a socket that one peer uses alone.
     */
    export interface SocketOwner {
        /**
         * Adds a user.  The returned function removes it again; calling it more than once has no further effect.
         */
        retain(): () => void;
    }
}
