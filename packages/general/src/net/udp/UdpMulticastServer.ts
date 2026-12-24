/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { MatterAggregateError } from "#MatterError.js";
import { Minutes } from "#time/TimeUnit.js";
import type { Bytes } from "#util/Bytes.js";
import { Lifetime } from "#util/Lifetime.js";
import { Logger } from "../../log/Logger.js";
import { AsyncCache } from "../../util/Cache.js";
import { asError } from "../../util/Error.js";
import { isIPv4 } from "../../util/Ip.js";
import { MulticastMembershipError, type Network, NetworkError, NoAddressAvailableError } from "../Network.js";
import type { Transport } from "../Transport.js";
import type { UdpSocket, UdpSocketType } from "./UdpSocket.js";

const logger = Logger.get("UdpMulticastServer");

export interface UdpMulticastServerOptions {
    network: Network;
    listeningPort: number;
    broadcastAddressIpv6: string;
    broadcastAddressIpv4?: string;
    netInterface?: string;
    lifetime?: Lifetime.Owner;
}

type MessageListener = (message: Bytes, peerAddress: string, netInterface: string) => void;

interface ListeningSockets {
    ipv4?: ListeningSocket;
    ipv6: ListeningSocket;
}

/**
 * Listens on a multicast group on IPv6 and, when configured and available, on IPv4, and sends to the group.
 *
 * An operating system holds a group membership per interface and drops it with the interface.  The server therefore
 * observes {@link Network.interfacesChanged} until it closes, which keeps the periodic interface check running.  On a
 * change, or with a configured {@link netInterface} on a change of that interface, the server opens new listening
 * sockets that join the groups on the current interfaces, moves the message listeners to them and closes the previous
 * sockets.  When the new sockets cannot be opened, the previous ones stay in use until the next change.  The same
 * holds for the socket of one address family that joined its group on no interface.
 *
 * A change replaces the socket of an address family only when the join of that family may have a new result:
 *
 * | Join of the address family                          | Uses                  | Replaced on                           |
 * |-----------------------------------------------------|-----------------------|---------------------------------------|
 * | IPv6, and IPv4 with a configured {@link netInterface} | the interfaces        | a change that reports a present interface |
 * | IPv4 without a configured {@link netInterface}      | the route to the group | every change, the route may have moved |
 *
 * A change that only reports interfaces that are gone adds no interface to join.  The sockets that use the interfaces
 * stay then, and they still receive on an interface whose link returns.  After a replacement that failed or kept the
 * previous socket of an address family, the next change replaces that family in any case.
 *
 * The table holds for a platform whose IPv4 join uses the configured interface, as Node.js does.
 */
export class UdpMulticastServer {
    #lifetime: Lifetime;
    readonly network: Network;
    readonly netInterface: string | undefined;
    readonly #broadcastAddressIpv4: string | undefined;
    readonly #broadcastAddressIpv6: string;
    readonly #broadcastPort: number;
    #listening: ListeningSockets;
    readonly #messageListeners = new Array<MessageListener>();
    #replacing?: Promise<void>;
    #owesIpv4Replacement = false;
    #owesIpv6Replacement = false;
    readonly #interfacesChangedObserver = (names: string[]) => this.#handleInterfacesChanged(names);

    static async create({
        netInterface,
        broadcastAddressIpv4,
        broadcastAddressIpv6,
        listeningPort,
        network,
        lifetime: lifetimeOwner,
    }: UdpMulticastServerOptions) {
        const lifetime = (lifetimeOwner || Lifetime.process)?.join("multicast server");
        const options = { network, netInterface, broadcastAddressIpv4, broadcastAddressIpv6, listeningPort };
        try {
            return new UdpMulticastServer(lifetime, options, await openListeningSockets(lifetime, options));
        } catch (error) {
            lifetime[Symbol.dispose]();
            throw error;
        }
    }

    private readonly broadcastChannels: AsyncCache<UdpSocket>;

    private constructor(lifetime: Lifetime, options: ListeningOptions, listening: ListeningSockets) {
        this.#lifetime = lifetime;
        this.broadcastChannels = new AsyncCache<UdpSocket>(
            "UDP broadcast channel",
            lifetime,
            (netInterface, isIPv4) => this.createBroadcastChannel(netInterface, isIPv4),
            Minutes(5),
            async (_key, channel) => channel.close(),
        );
        this.network = options.network;
        this.#broadcastAddressIpv4 = options.broadcastAddressIpv4;
        this.#broadcastAddressIpv6 = options.broadcastAddressIpv6;
        this.#broadcastPort = options.listeningPort;
        this.#listening = listening;
        this.netInterface = options.netInterface;
        this.network.interfacesChanged.on(this.#interfacesChangedObserver);
    }

    /** Whether the server currently listens on IPv4; this changes with the interfaces. */
    get supportsIpv4() {
        return this.#listening.ipv4 !== undefined;
    }

    onMessage(listener: MessageListener) {
        this.#messageListeners.push(listener);
        this.#listening.ipv4?.receive(listener);
        this.#listening.ipv6.receive(listener);
    }

    /**
     * Send {@link message} to the multicast group, or to {@link uniCastTarget} on {@link netInterface}.
     *
     * Without {@link netInterface} the message goes out on the interface the server is bound to, or on every
     * interface; a failed send there is logged at info level and the promise resolves.
     *
     * With {@link netInterface}, the promise reports the result for that interface:
     *
     * | Outcome on the interface                                      | Result                                       |
     * |---------------------------------------------------------------|----------------------------------------------|
     * | the datagram left on every address family it tried            | resolves to `"all"`                          |
     * | it left on some families and failed on others                 | resolves to `"some"` with the first failure  |
     * | every family it tried failed, or the unicast send failed      | rejects with {@link NetworkError}            |
     * | the interface reports no address at all                       | rejects with {@link NoAddressAvailableError} |
     * | it has addresses only of a family this server does not use    | resolves to `"none"`, nothing is sent        |
     * | the server closes                                             | resolves to what left                        |
     *
     * The first failure is the one that happened first; the address families are sent in parallel.  Failures the
     * result does not carry log at debug level.
     *
     * Without {@link netInterface} it resolves to undefined.  When the address lookup of an interface throws, the
     * promise rejects with a {@link MatterAggregateError} of that error; when listing the interfaces throws, it rejects
     * with that error.  A failed channel is closed, so the next send binds it again.
     */
    async send(
        message: Bytes,
        netInterface?: string,
        uniCastTarget?: string,
    ): Promise<UdpMulticastServer.Reach | undefined> {
        const result = netInterface === undefined ? undefined : new SendResult(netInterface);
        netInterface = netInterface ?? this.netInterface;

        // When we know the network interface and the unicast target, we can send unicast
        if (uniCastTarget !== undefined && netInterface !== undefined) {
            const isIPv4Target = isIPv4(uniCastTarget);
            await this.#sendOn(result, netInterface, isIPv4Target, uniCastTarget, message, true);
        } else {
            const netInterfaces =
                netInterface !== undefined ? [{ name: netInterface }] : await this.network.getNetInterfaces();
            await MatterAggregateError.allSettled(
                netInterfaces.map(async ({ name: netInterface }) => {
                    const { ipV4, ipV6 } = (await this.network.getIpMac(netInterface)) ?? {
                        mac: "",
                        ipV4: [],
                        ipV6: [],
                    };
                    if (!ipV4.length && !ipV6.length) {
                        result?.noAddress();
                        return;
                    }
                    // One broadcast per channel — a channel can cover multiple addresses.
                    const targets = new Array<{ isIPv4: boolean; address: string }>();
                    if (ipV4.length > 0 && this.#broadcastAddressIpv4 !== undefined) {
                        targets.push({ isIPv4: true, address: this.#broadcastAddressIpv4 });
                    }
                    if (ipV6.length > 0) {
                        targets.push({ isIPv4: false, address: this.#broadcastAddressIpv6 });
                    }
                    await MatterAggregateError.allSettled(
                        targets.map(({ isIPv4, address }) =>
                            this.#sendOn(result, netInterface, isIPv4, address, message),
                        ),
                        `Error sending UDP Multicast message on interface ${netInterface}`,
                    );
                }),
                "Error sending UDP Multicast message",
            );
        }

        return result?.settle(this.#lifetime.isClosing);
    }

    /** Send on one channel; a failure goes to {@link result}, or is logged when the caller named no interface. */
    async #sendOn(
        result: SendResult | undefined,
        netInterface: string,
        isIPv4: boolean,
        address: string,
        message: Bytes,
        isUnicast = false,
    ) {
        try {
            await (await this.broadcastChannels.get(netInterface, isIPv4)).send(address, this.#broadcastPort, message);
            result?.sent();
        } catch (error) {
            const where = `${netInterface} (${isIPv4 ? "IPv4" : "IPv6"})${isUnicast ? ` to ${address}` : ""}`;
            if (result === undefined) {
                this.#logSendFailure(`${where}: ${asError(error).message}`);
            } else {
                result.failed(where, error);
            }
            await this.#evictBroadcastChannel(netInterface, isIPv4);
        }
    }

    /** Send failures while the server closes are routine at shutdown. */
    #logSendFailure(message: string) {
        if (this.#lifetime.isClosing) {
            logger.debug(message);
        } else {
            logger.info(message);
        }
    }

    /**
     * Drop a broadcast channel after a send failure so the next send rebinds it. A failed send can mean the cached
     * socket is bound to an interface address that no longer exists (e.g. after the host resumed from standby).
     * Eviction must never escalate a send failure, so closing the stale socket is best-effort.
     */
    async #evictBroadcastChannel(netInterface: string, isIPv4: boolean) {
        try {
            await this.broadcastChannels.evict(netInterface, isIPv4);
        } catch (error) {
            this.#logSendFailure(`${netInterface}: failed to evict broadcast channel: ${asError(error).message}`);
        }
    }

    private async createBroadcastChannel(netInterface: string, isIPv4: boolean): Promise<UdpSocket> {
        return await this.network.createUdpSocket({
            lifetime: this.#lifetime,
            type: isIPv4 ? "udp4" : "udp6",
            listeningPort: this.#broadcastPort,
            netInterface,
            reuseAddress: true,
        });
    }

    /** Logs and does not throw, so the other observers of {@link Network.interfacesChanged} still run. */
    async #handleInterfacesChanged(names: string[]) {
        if (this.#lifetime.isClosing) {
            return;
        }
        const { netInterface } = this;
        this.#replacing = this.#replaceListeningSockets(
            netInterface === undefined ? names : names.filter(name => name === netInterface),
        );
        try {
            await this.#replacing;
        } finally {
            this.#replacing = undefined;
        }
    }

    async #replaceListeningSockets(changed: string[]) {
        const options = {
            network: this.network,
            netInterface: this.netInterface,
            broadcastAddressIpv4: this.#broadcastAddressIpv4,
            broadcastAddressIpv6: this.#broadcastAddressIpv6,
            listeningPort: this.#broadcastPort,
        };
        const usesIpv4 = options.broadcastAddressIpv4 !== undefined;
        let replacesIpv4 = usesIpv4;
        let replacesIpv6 = true;
        let openedIpv4, openedIpv6;
        try {
            const isAnyPresent = await this.#isAnyPresent(changed);
            replacesIpv6 = isAnyPresent || this.#owesIpv6Replacement;
            replacesIpv4 =
                usesIpv4 && (isAnyPresent || this.#owesIpv4Replacement || options.netInterface === undefined);
            if (replacesIpv4) {
                openedIpv4 = await openIpv4ListeningSocket(this.#lifetime, options);
            }
            if (replacesIpv6) {
                openedIpv6 = await openIpv6ListeningSocket(this.#lifetime, options);
            }
        } catch (error) {
            this.#owesIpv4Replacement ||= replacesIpv4;
            this.#owesIpv6Replacement ||= replacesIpv6;
            logger.info(
                "Cannot replace the multicast listening sockets after an interface change, keeping the previous ones",
                error,
            );
            await closeListeningSockets([openedIpv4]);
            return;
        }
        if (!replacesIpv4 && !replacesIpv6) {
            return;
        }

        const previous = this.#listening;
        const listening = {
            ipv4: replacesIpv4 ? openedIpv4 && this.#select(openedIpv4, previous.ipv4) : previous.ipv4,
            ipv6: openedIpv6 === undefined ? previous.ipv6 : this.#select(openedIpv6, previous.ipv6),
        };
        this.#listening = listening;
        if (replacesIpv4) {
            this.#owesIpv4Replacement = listening.ipv4 !== openedIpv4;
        }
        if (replacesIpv6) {
            this.#owesIpv6Replacement = listening.ipv6 !== openedIpv6;
        }
        logger.debug("Opened new multicast listening sockets after an interface change");
        await closeListeningSockets(
            [previous.ipv4, previous.ipv6, openedIpv4, openedIpv6].filter(
                socket => socket !== listening.ipv4 && socket !== listening.ipv6,
            ),
        );
    }

    async #isAnyPresent(netInterfaces: string[]) {
        for (const netInterface of netInterfaces) {
            if ((await this.network.getIpMac(netInterface)) !== undefined) {
                return true;
            }
        }
        return false;
    }

    /** The socket of one address family to listen on from now on; {@link opened} receives the message listeners. */
    #select(opened: ListeningSocket, previous: ListeningSocket | undefined) {
        // The previous socket may still hold a membership, a socket that joined no interface receives nothing
        if (!opened.hasJoined && previous !== undefined) {
            return previous;
        }
        for (const listener of this.#messageListeners) {
            opened.receive(listener);
        }
        return opened;
    }

    async close() {
        using _closing = this.#lifetime.closing();
        this.network.interfacesChanged.off(this.#interfacesChangedObserver);
        // A replacement that still runs would leave its new sockets open
        await this.#replacing;
        await this.#listening.ipv4?.socket.close();
        await this.#listening.ipv6.socket.close();
        await this.broadcastChannels.close();
    }
}

type ListeningOptions = Required<
    Pick<UdpMulticastServerOptions, "network" | "listeningPort" | "broadcastAddressIpv6">
> &
    Pick<UdpMulticastServerOptions, "netInterface" | "broadcastAddressIpv4">;

/** A socket that listens on the multicast port for one address family. */
class ListeningSocket {
    readonly #receivers = new Array<Transport.Listener>();

    constructor(
        readonly socket: UdpSocket,

        /** False when the socket joined the multicast group on no interface, so it receives nothing. */
        readonly hasJoined: boolean,
    ) {}

    receive(listener: MessageListener) {
        this.#receivers.push(
            this.socket.onData((netInterface, peerAddress, _port, message) => {
                if (netInterface !== undefined) {
                    listener(message, peerAddress, netInterface);
                }
            }),
        );
    }

    async close() {
        await MatterAggregateError.allSettled(
            [...this.#receivers.map(receiver => receiver.close()), this.socket.close()],
            "Error closing a listening socket of a multicast server",
        );
    }
}

/**
 * Open the listening sockets and join the multicast groups on the current interfaces.  Rejects without leaving a
 * socket open when the IPv6 socket cannot be opened; IPv6 is required.
 */
async function openListeningSockets(lifetime: Lifetime, options: ListeningOptions): Promise<ListeningSockets> {
    const ipv4 = await openIpv4ListeningSocket(lifetime, options);
    try {
        return { ipv4, ipv6: await openIpv6ListeningSocket(lifetime, options) };
    } catch (error) {
        await closeListeningSockets([ipv4]);
        throw error;
    }
}

/** Resolves to undefined when IPv4 is not configured or not available. */
async function openIpv4ListeningSocket(lifetime: Lifetime, options: ListeningOptions) {
    if (options.broadcastAddressIpv4 === undefined) {
        return undefined;
    }
    try {
        return await openListeningSocket(lifetime, options, "udp4", options.broadcastAddressIpv4);
    } catch (error) {
        NoAddressAvailableError.accept(error);
        logger.info(`IPv4 UDP channel not created because IPv4 is not available: ${asError(error).message}`);
    }
}

function openIpv6ListeningSocket(lifetime: Lifetime, options: ListeningOptions) {
    return openListeningSocket(lifetime, options, "udp6", options.broadcastAddressIpv6);
}

/** A socket that joined its group on no interface is returned with {@link ListeningSocket.hasJoined} false. */
async function openListeningSocket(
    lifetime: Lifetime,
    { network, netInterface, listeningPort }: Pick<ListeningOptions, "network" | "netInterface" | "listeningPort">,
    type: UdpSocketType,
    group: string,
) {
    const socket = await network.createUdpSocket({ lifetime, type, netInterface, listeningPort, reuseAddress: true });
    try {
        await socket.addMembership(group);
        return new ListeningSocket(socket, true);
    } catch (error) {
        const listening = new ListeningSocket(socket, false);
        if (error instanceof MulticastMembershipError) {
            logger.info("Multicast listening socket joined no interface:", error);
            return listening;
        }
        await closeListeningSockets([listening]);
        throw error;
    }
}

/** Close the sockets and the receivers on them; a failure is logged, so every one is closed. */
async function closeListeningSockets(sockets: (ListeningSocket | undefined)[]) {
    try {
        await MatterAggregateError.allSettled(
            sockets.map(socket => socket?.close()),
            "Error closing the listening sockets of a multicast server",
        );
    } catch (error) {
        logger.warn(error);
    }
}

/** The outcome of one send on a named interface, see {@link UdpMulticastServer.send}. */
class SendResult {
    readonly #netInterface: string;
    readonly #failures = new Array<{ where: string; error: unknown }>();
    #sentCount = 0;
    #hasNoAddress = false;

    constructor(netInterface: string) {
        this.#netInterface = netInterface;
    }

    sent() {
        this.#sentCount++;
    }

    failed(where: string, error: unknown) {
        this.#failures.push({ where, error });
    }

    noAddress() {
        this.#hasNoAddress = true;
    }

    /** The reach of the send, or the failure the caller receives; failures it does not receive log at debug level. */
    settle(isClosing: boolean): UdpMulticastServer.Reach {
        if (isClosing || this.#sentCount > 0) {
            const carried = this.#sentCount > 0 ? this.#failures[0] : undefined;
            for (const failure of this.#failures) {
                if (failure !== carried) {
                    logger.debug(`${failure.where}: ${asError(failure.error).message}`);
                }
            }
            if (this.#sentCount === 0) {
                return { kind: "none" };
            }
            if (carried === undefined) {
                return { kind: "all" };
            }
            const { where, error } = carried;
            return {
                kind: "some",
                failure: new NetworkError(`Send failed on ${where}: ${asError(error).message}`, { cause: error }),
            };
        }
        if (this.#hasNoAddress) {
            throw new NoAddressAvailableError(`No address to send from on interface ${this.#netInterface}`);
        }
        const [first] = this.#failures;
        if (first !== undefined) {
            const failures = this.#failures.map(({ where, error }) => `${where}: ${asError(error).message}`);
            throw new NetworkError(`Send failed on ${failures.join(", ")}`, { cause: first.error });
        }
        return { kind: "none" };
    }
}

export namespace UdpMulticastServer {
    /**
     * How far a send on a named interface reached: every address family it tried, only some of them, or none, because
     * the interface has addresses only of a family the server does not use or because the server closes.  A send that
     * reached only some families carries the failure that happened first, which names the address family and the
     * error.
     */
    export type Reach = { kind: "all" } | { kind: "some"; failure: NetworkError } | { kind: "none" };
}
