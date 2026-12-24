/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { OnOffLightDevice } from "#devices/on-off-light";
import type { ServerNode } from "#node/ServerNode.js";
import { Crypto, MockNetwork, Network, Seconds } from "@matter/general";
import { MockSite } from "@matter/node/testing";
import { MessageCodec, TlvPbkdfParamRequest } from "@matter/protocol";
import { SECURE_CHANNEL_PROTOCOL_ID, SecureMessageType } from "@matter/types";

function setEntropic(entropic: boolean, ...nodes: ServerNode[]) {
    for (const node of nodes) {
        const crypto = node.env.get(Crypto);
        if ("entropic" in crypto) {
            crypto.entropic = entropic;
        }
    }
}

describe("PASE pairing timeout", () => {
    before(() => {
        MockTime.init();
    });

    it("frees the pairing after the timeout when the initiator never acknowledges the response", async () => {
        await using site = new MockSite();
        const controller = await site.addController();
        const device = await site.addDevice({ device: OnOffLightDevice });
        const { passcode, discriminator } = device.state.commissioning;

        // The first PBKDFParamRequest announces the largest session intervals, and the controller goes silent after it
        let silent = false;
        let requests = 0;
        const network = device.env.get(Network);
        if (!(network instanceof MockNetwork)) {
            expect.fail("Device network is not simulated");
        }
        network.simulator.router.intercept((packet, route) => {
            if (packet.kind !== "udp" || packet.destPort !== 5540) {
                return route(packet);
            }
            if (silent) {
                return;
            }
            const decoded = MessageCodec.decodePacket(packet.payload);
            if (decoded.header.sessionId === 0) {
                const message = MessageCodec.decodePayload(decoded);
                const { protocolId, messageType } = message.payloadHeader;
                if (protocolId === SECURE_CHANNEL_PROTOCOL_ID && messageType === SecureMessageType.PbkdfParamRequest) {
                    if (requests++ === 0) {
                        silent = true;
                        const request = TlvPbkdfParamRequest.decode(message.payload);
                        message.payload = TlvPbkdfParamRequest.encode({
                            ...request,
                            initiatorSessionParams: { idleInterval: 0xffffffff, activeInterval: 0xffffffff },
                        });
                        return route({
                            ...packet,
                            payload: MessageCodec.encodePacket(MessageCodec.encodePayload(message)),
                        });
                    }
                }
            }
            route(packet);
        });

        setEntropic(true, controller, device);
        try {
            await MockTime.resolve(
                controller.peers.commission({ passcode, discriminator, timeout: Seconds(30) }).catch(() => undefined),
                { macrotasks: true },
            );
            silent = false;
            await MockTime.advance(Seconds(61));
            await MockTime.macrotasks;

            await MockTime.resolve(
                controller.peers.commission({ passcode, discriminator, timeout: Seconds(90) }).catch(() => undefined),
                { macrotasks: true },
            );
        } finally {
            setEntropic(false, controller, device);
        }

        expect(device.lifecycle.isCommissioned).true;
    });
});
