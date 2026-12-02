/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Environment } from "#environment/Environment.js";
import { Environmental } from "#environment/Environmental.js";
import type { Bytes } from "#util/Bytes.js";
import { BasicSet } from "#util/Set.js";
import type { Channel, ChannelType } from "./Channel.js";
import type { ServerAddress } from "./ServerAddress.js";

/**
 * A local network endpoint for message transport.
 */
export interface Transport {
    onData(listener: (socket: Channel<Bytes>, data: Bytes) => void): Transport.Listener;
    close(): Promise<void>;
    supports(type: ChannelType, address?: string): boolean;
    openChannel(address: ServerAddress, options?: Transport.OpenChannelOptions): Promise<Channel<Bytes>>;
}

export namespace Transport {
    export interface Listener {
        close(): Promise<void>;
    }

    /**
     * Options accepted by {@link Transport.openChannel}. Connectionless transports (UDP) ignore
     * fields that only apply to connect-oriented setup.
     */
    export interface OpenChannelOptions {
        /** Aborts an in-flight channel open; the transport tears down any partial state on signal. */
        abort?: AbortSignal;

        /**
         * Use a local socket that no other channel uses, on a port the operating system selects.  The messages of the
         * channel then have a source port of their own, so routers and other devices on the path that keep state per
         * flow (source and destination address and port) treat them as a new flow.  On Linux with
         * `net.ipv6.fib_multipath_hash_policy=1` the new port can also select a different next hop of a multipath
         * route.
         *
         * Closing the channel closes the socket.  Messages that arrive on the socket reach the listeners of the
         * transport.  Transports where each channel already has a flow of its own (TCP) ignore this option.
         */
        exclusive?: boolean;
    }

    export interface Provider<T extends Transport = Transport> {
        /**
         * Obtain an interface capable of routing an address.
         */
        interfaceFor(type: ChannelType, address?: string): T | undefined;

        /**
         * Obtain an interface of specific type.
         */
        hasInterfaceFor(type: ChannelType, address?: string): boolean;
    }
}

/**
 * Extension of {@link Transport} for connection-oriented protocols (TCP).
 * Adds lifecycle hooks for connection/disconnection events.
 * Methods are optional — a transport may only implement one direction.
 */
export interface ConnectionOrientedTransport extends Transport {
    /** Fires when a remote peer connects (server role). */
    onConnect?(listener: (channel: Channel<Bytes>) => void): Transport.Listener;
    /** Fires when a connection drops. */
    onDisconnect?(listener: (channel: Channel<Bytes>) => void): Transport.Listener;
}

/** Type guard for connection-oriented transports. */
export function isConnectionOrientedTransport(transport: Transport): transport is ConnectionOrientedTransport {
    return typeof (transport as ConnectionOrientedTransport).onDisconnect === "function";
}

/**
 * A collection of {@link Transport}s managed as a unit.
 */
export class TransportSet<T extends Transport = Transport> extends BasicSet<T> implements Transport.Provider<T> {
    constructor(...initialInterfaces: T[]) {
        super(...initialInterfaces);
    }

    static [Environmental.create](env: Environment) {
        const instance = new TransportSet();
        env.set(TransportSet, instance);
        return instance;
    }

    /**
     * Closes all interfaces.
     */
    async close() {
        for (const transportInterface of this) {
            await transportInterface.close();
        }
        this.clear();
    }

    /**
     * Obtain an interface capable of routing an address.
     */
    interfaceFor(type: ChannelType, address?: string) {
        return this.find(transportInterface => transportInterface.supports(type, address));
    }

    /**
     * Obtain an interface of specific type.
     */
    hasInterfaceFor(type: ChannelType, address?: string) {
        return this.interfaceFor(type, address) !== undefined;
    }
}
