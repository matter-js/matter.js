/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Message, SessionType } from "#codec/MessageCodec.js";
import { FabricManager } from "#fabric/FabricManager.js";
import { ProtocolMocks } from "#protocol/ProtocolMocks.js";
import { TlvCaseSigma1 } from "#session/case/CaseMessages.js";
import { CaseServer } from "#session/case/CaseServer.js";
import { SessionIntervals } from "#session/SessionIntervals.js";
import { SessionManager } from "#session/SessionManager.js";
import { type Bytes, MemoryStorageDriver, StandardCrypto, StorageContext } from "@matter/general";
import { SECURE_CHANNEL_PROTOCOL_ID, SecureMessageType } from "@matter/types";

const crypto = new StandardCrypto();

function sigma1Message(payload: Bytes): Message {
    return {
        packetHeader: {
            sessionId: 0,
            sessionType: SessionType.Unicast,
            hasPrivacyEnhancements: false,
            isControlMessage: false,
            hasMessageExtensions: false,
            messageId: 1,
        },
        payloadHeader: {
            exchangeId: 1,
            protocolId: SECURE_CHANNEL_PROTOCOL_ID,
            messageType: SecureMessageType.Sigma1,
            isInitiatorMessage: true,
            requiresAck: true,
            hasSecuredExtension: false,
        },
        payload,
    };
}

describe("CaseServer", () => {
    before(() => MockTime.init());

    it("keeps the default timing for a Sigma1 it rejects", async () => {
        const storage = new MemoryStorageDriver();
        storage.initialize();
        const fabrics = new FabricManager(crypto);
        const sessions = new SessionManager({ fabrics, storage: new StorageContext(storage, ["sessions"]) });
        await sessions.construction.ready;

        const exchange = new ProtocolMocks.Exchange({ isInitiator: false });
        const session = exchange.channel.session;
        const before = session.parameters;

        // No fabric matches the destination ID, so the responder rejects the Sigma1 with NoSharedTrustRoots
        await exchange.write(
            sigma1Message(
                TlvCaseSigma1.encode({
                    initiatorRandom: crypto.randomBytes(32),
                    initiatorSessionId: 1,
                    destinationId: crypto.randomBytes(32),
                    initiatorEcdhPublicKey: crypto.randomBytes(65),
                    initiatorSessionParams: { idleInterval: 0xffffffff, activeInterval: 0xffffffff },
                }),
            ),
        );
        await MockTime.resolve(new CaseServer(sessions, fabrics).onNewExchange(exchange), { macrotasks: true });

        const { idleInterval, activeInterval, activeThreshold } = session.parameters;
        expect({ idleInterval, activeInterval, activeThreshold }).deep.equals({
            idleInterval: before.idleInterval,
            activeInterval: before.activeInterval,
            activeThreshold: before.activeThreshold,
        });
        expect(before.idleInterval).equals(SessionIntervals.defaults.idleInterval);
    });
});
