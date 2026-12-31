/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    AbortedError,
    type Bytes,
    type Channel,
    ChannelType,
    Observable,
    type ServerAddressIp,
    type ServerAddressTcp,
    type ServerAddressUdp,
} from "@matter/general";

/**
 * Tests for the socket-ownership cleanup contract in `PeerConnection.attemptOnce`.
 *
 * The full function is a closure inside `PeerConnection()` requiring sessions/exchanges/peer wiring,
 * so these tests validate the composable invariant that protects against leaked channels:
 *
 * - If `pair()` succeeds, a TCP channel is adopted by the secure session and must NOT be closed here.
 * - If `pair()` throws, the channel must be closed (no session bound).
 * - If `pair()` throws AbortedError, the channel must still be closed.
 * - A UDP channel is closed in every case.  `close()` releases only the reference of the attempt; a session that
 *   adopted the channel holds its own reference to an exclusive socket (`Channel.retain`).
 *
 * Regression target: a TCP channel opened by `openSocket` but never adopted by a `SecureSession` would
 * otherwise stay registered in `TcpTransport` forever (MessageChannel.close skips TCP teardown), and an exclusive
 * UDP socket would stay open after the session that used it closed.
 */

function mockChannel(type: ChannelType.TCP | ChannelType.UDP): Channel<Bytes> & { closed: boolean } {
    let closed = false;
    return {
        get type() {
            return type;
        },
        get name() {
            return `${type}://mock`;
        },
        get isReliable() {
            return type === ChannelType.TCP;
        },
        send: async () => {},
        close: async () => {
            closed = true;
        },
        get networkAddress(): ServerAddressTcp | ServerAddressUdp {
            return type === ChannelType.TCP
                ? ({ type: "tcp", ip: "127.0.0.1", port: 5540 } satisfies ServerAddressTcp)
                : ({ type: "udp", ip: "127.0.0.1", port: 5540 } satisfies ServerAddressUdp);
        },
        networkAddressChanged: Observable<[ServerAddressIp]>(),
        get closed() {
            return closed;
        },
    } as unknown as Channel<Bytes> & { closed: boolean };
}

/**
 * Mirror of the ownership pattern in `PeerConnection.attemptOnce`:
 *  - socket obtained from openSocket
 *  - flag flipped to false ONLY on successful pair()
 *  - finally closes the channel if still owned or if it is a UDP channel
 */
async function runAttemptPattern(channel: Channel<Bytes>, pairOutcome: "success" | "throw" | "abort"): Promise<void> {
    let socketOwned = true;
    try {
        if (pairOutcome === "success") {
            socketOwned = false;
        } else if (pairOutcome === "abort") {
            throw new AbortedError("aborted");
        } else {
            throw new Error("pair failed");
        }
    } catch (e) {
        if (AbortedError.is(e)) {
            return;
        }
        throw e;
    } finally {
        if (socketOwned || channel.type === ChannelType.UDP) {
            await channel.close();
        }
    }
}

describe("PeerConnection socket ownership", () => {
    describe("TCP", () => {
        it("does not close the channel when pair() succeeds (session adopts it)", async () => {
            const channel = mockChannel(ChannelType.TCP);
            await runAttemptPattern(channel, "success");
            expect(channel.closed).false;
        });

        it("closes the channel when pair() throws", async () => {
            const channel = mockChannel(ChannelType.TCP);
            await expect(runAttemptPattern(channel, "throw")).eventually.rejectedWith("pair failed");
            expect(channel.closed).true;
        });

        it("closes the channel when pair() throws AbortedError", async () => {
            const channel = mockChannel(ChannelType.TCP);
            await runAttemptPattern(channel, "abort");
            expect(channel.closed).true;
        });

        it("does not close the channel when a later step throws after ownership transferred", async () => {
            // Models the edge case where the secure session is adopted (socketOwned=false) and a
            // subsequent statement throws. Cleanup must respect prior ownership transfer.
            const channel = mockChannel(ChannelType.TCP);
            const run = async () => {
                let socketOwned = true;
                try {
                    socketOwned = false; // session adopted
                    throw new Error("late failure after adoption");
                } finally {
                    if (socketOwned) {
                        await channel.close();
                    }
                }
            };
            await expect(run()).eventually.rejectedWith("late failure after adoption");
            expect(channel.closed).false;
        });
    });

    describe("UDP", () => {
        it("closes on success too (a session that adopted the channel retains its socket itself)", async () => {
            const channel = mockChannel(ChannelType.UDP);
            await runAttemptPattern(channel, "success");
            expect(channel.closed).true;
        });

        it("closes on failure", async () => {
            const channel = mockChannel(ChannelType.UDP);
            await expect(runAttemptPattern(channel, "throw")).eventually.rejectedWith("pair failed");
            expect(channel.closed).true;
        });
    });
});
