/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Mark } from "#common/Mark.js";
import { NoAssociatedFabricError } from "#protocol/errors.js";
import { type Bytes, ChannelType, type Crypto, Diagnostic, MatterFlowError } from "@matter/general";
import { NodeId } from "@matter/types";
import {
    type DecodedMessage,
    type DecodedPacket,
    type Message,
    MessageCodec,
    type Packet,
    SessionType,
    UNICAST_UNSECURE_SESSION_ID,
} from "../codec/MessageCodec.js";
import type { Fabric } from "../fabric/Fabric.js";
import type { MessageCounter } from "../protocol/MessageCounter.js";
import { MessageReceptionStateUnencryptedWithRollover } from "../protocol/MessageReceptionState.js";
import { Session } from "./Session.js";
import type { SessionParameters } from "./SessionParameters.js";

export class UnsecuredSession extends Session {
    readonly #initiatorNodeId: NodeId;
    readonly closingAfterExchangeFinished = false;
    readonly supportsMRP = true;
    readonly type = SessionType.Unicast;

    constructor(config: UnsecuredSession.Config) {
        const { crypto, initiatorNodeId, isInitiator } = config;
        super({
            ...config,
            setActiveTimestamp: !isInitiator, // When we are the initiator we assume the node is in idle mode
            messageReceptionState: new MessageReceptionStateUnencryptedWithRollover(),
        });
        this.#initiatorNodeId = initiatorNodeId ?? NodeId.randomOperationalNodeId(crypto);
    }

    get isSecure() {
        return false;
    }

    get isPase() {
        return false;
    }

    decode(packet: DecodedPacket): DecodedMessage {
        return MessageCodec.decodePayload(packet);
    }

    encode(message: Message): Packet {
        return MessageCodec.encodePayload(message);
    }

    get attestationChallengeKey(): Bytes {
        throw new MatterFlowError("Not supported on an unsecure session");
    }

    setFabric(_fabric: Fabric): void {
        throw new MatterFlowError("Not supported on an unsecure session");
    }

    get via() {
        const transport =
            !this.isClosed && this.channel.transportChannel.type !== ChannelType.UDP
                ? `(${this.channel.transportChannel.type})`
                : "";
        return Diagnostic.via(`${Mark.SESSION}unsecured#${this.#initiatorNodeId.toString(16)}${transport}`);
    }

    get id(): number {
        return UNICAST_UNSECURE_SESSION_ID;
    }

    get peerSessionId(): number {
        return UNICAST_UNSECURE_SESSION_ID;
    }

    get nodeId() {
        return this.#initiatorNodeId;
    }

    get peerNodeId() {
        return undefined;
    }

    get associatedFabric(): Fabric {
        throw new NoAssociatedFabricError("Session needs to be a secure session");
    }

    override detachChannel() {
        this.manager?.unsecuredSessions.delete(this.nodeId);
        return super.detachChannel();
    }

    override async close() {
        this.manager?.unsecuredSessions.delete(this.nodeId);
        await super.close();
    }
}

export namespace UnsecuredSession {
    export interface Config extends Session.CommonConfig {
        crypto: Crypto;
        messageCounter: MessageCounter;
        initiatorNodeId?: NodeId;
        sessionParameters?: SessionParameters.Config;
        isInitiator?: boolean;
    }
}
