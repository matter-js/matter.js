/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { AccessControlServer } from "#behaviors/access-control";
import { BasicInformationServer } from "#behaviors/basic-information";
import { IcdManagementServer } from "#behaviors/icd-management";
import { InteractionServer } from "#node/server/InteractionServer.js";
import {
    ServerSubscription,
    ServerSubscriptionConfig,
    type ServerSubscriptionContext,
} from "#node/server/ServerSubscription.js";
import {
    type Bytes,
    createPromise,
    DataReadQueue,
    type Duration,
    type Lifetime,
    Millis,
    NoResponseTimeoutError,
    Seconds,
    Time,
    Timestamp,
} from "@matter/general";
import { Specification } from "@matter/model";
import { interaction, MockServerNode } from "@matter/node/testing";
import {
    ExchangeManager,
    type Fabric,
    InteractionServerMessenger,
    type Message,
    type MessageExchange,
    MessageType,
    NodeSession,
    type PeerAddress,
    PeerUnresponsiveError,
    ProtocolMocks,
    type Session,
    SessionClosedError,
    SessionManager,
} from "@matter/protocol";
import {
    AttributeId,
    CaseAuthenticatedTag,
    type AttributePath,
    ClusterId,
    EndpointNumber,
    EventId,
    type EventPath,
    INTERACTION_PROTOCOL_ID,
    NodeId,
    Status,
    StatusResponseError,
    TlvDataReport,
    TlvStatusResponse,
} from "@matter/types";
import { AccessControl } from "@matter/types/clusters/access-control";
import { BasicInformation } from "@matter/types/clusters/basic-information";
import { IcdManagement } from "@matter/types/clusters/icd-management";
import { LIT_CONFIG } from "./icd-helpers.js";

function activeSpanNames(lifetime: Lifetime): string[] {
    const names = new Array<string>();
    for (const span of lifetime.spans) {
        names.push(String(span.name), ...activeSpanNames(span));
    }
    return names;
}

/** An exchange for subscription reports that runs {@link onSend} instead of sending, and the peer answers SUCCESS. */
class ReportExchange extends ProtocolMocks.Exchange {
    readonly #onSend: (payload: Bytes) => Promise<void>;

    constructor(session: Session, onSend: (payload: Bytes) => Promise<void> = async () => {}) {
        super({ context: { session }, protocolId: INTERACTION_PROTOCOL_ID, maxPayloadSize: 1200 });
        this.#onSend = onSend;
    }

    override async send(_messageType: number, payload: Bytes) {
        await this.#onSend(payload);
        await this.writeStatus();
    }
}

/** The attributes and event numbers a ReportData payload carries. */
function reportedDataOf(payload: Bytes) {
    const { attributeReports, eventReports } = TlvDataReport.decode(payload, false);
    return {
        attributes: (attributeReports ?? []).map(({ attributeData }) => attributeData?.path.attributeId),
        events: (eventReports ?? []).map(({ eventData }) => eventData?.eventNumber),
    };
}

/** An exchange for a subscribe request whose priming report the peer answers, optionally failing the SubscribeResponse. */
class SubscribeExchange extends ProtocolMocks.Exchange {
    readonly sentTypes = new Array<number>();
    readonly #failsSubscribeResponse: boolean;

    constructor(session: NodeSession, { failsSubscribeResponse = false } = {}) {
        super({ context: { session }, protocolId: INTERACTION_PROTOCOL_ID, maxPayloadSize: 1200 });
        this.#failsSubscribeResponse = failsSubscribeResponse;
    }

    override async send(messageType: number) {
        this.sentTypes.push(messageType);
        if (messageType !== MessageType.SubscribeResponse) {
            await this.writeStatus();
        } else if (this.#failsSubscribeResponse) {
            throw new SessionClosedError("test: SubscribeResponse not sent");
        }
    }
}

const RootWithLitIcd = MockServerNode.RootEndpoint.with(
    IcdManagementServer.with(
        IcdManagement.Feature.CheckInProtocolSupport,
        IcdManagement.Feature.LongIdleTimeSupport,
        IcdManagement.Feature.UserActiveModeTrigger,
    ),
);

describe("ServerSubscription", () => {
    before(() => {
        MockTime.init();
    });

    // Shared helper to create a minimal subscription for unit-testing handlePeerCancel.
    // Uses a real NodeSession (from the mock node) so session.subscriptions and session.join() work,
    // but stubs the node and initiateExchange to the minimum needed.
    async function createSubscription<T extends MockServerNode.RootEndpoint>(
        node: MockServerNode<T>,
        makeExchange: ServerSubscriptionContext["initiateExchange"],
        overrides?: {
            minIntervalFloorSeconds?: number;
            maxIntervalCeilingSeconds?: number;
            negotiateIntervals?: boolean;
            session?: NodeSession;
            attributeRequests?: AttributePath[];
            eventRequests?: EventPath[];
            maxInterval?: Duration;
            sendInterval?: Duration;
        },
    ): Promise<ServerSubscription> {
        let session = overrides?.session;
        if (session === undefined) {
            const fabric = await node.addFabric();
            session = (await node.createExchange({ fabric })).session as NodeSession;
        }

        return new ServerSubscription({
            id: 1,
            context: {
                session,
                // node is only accessed when attributeRequests / eventRequests are set; we use neither
                node: node as any,
                initiateExchange: makeExchange,
            },
            request: {
                minIntervalFloorSeconds: overrides?.minIntervalFloorSeconds ?? 0,
                maxIntervalCeilingSeconds: overrides?.maxIntervalCeilingSeconds ?? 60,
                // Without attributeRequests / eventRequests these are keepalive-only sends
                attributeRequests: overrides?.attributeRequests,
                eventRequests: overrides?.eventRequests,
                isFabricFiltered: false,
            },
            subscriptionOptions: ServerSubscriptionConfig.of(),
            // Use fixed short intervals so tests don't depend on randomization, unless a test wants the
            // real #determineSendingIntervals negotiation exercised.
            ...(overrides?.negotiateIntervals
                ? {}
                : {
                      useAsMaxInterval: overrides?.maxInterval ?? Millis(200),
                      useAsSendInterval: overrides?.sendInterval ?? Millis(100),
                  }),
        });
    }

    it("marks the subscription terminated and removes it from the session when the peer cancels", async () => {
        const node = await MockServerNode.createOnline();

        const subscription = await createSubscription(node, () => ({}) as any);
        const session = subscription.session as NodeSession;

        subscription.activate();

        expect(subscription.isTerminated).is.false;
        expect([...session.subscriptions]).has.length(1);

        await subscription.handlePeerCancel();

        expect(subscription.isTerminated).is.true;
        expect([...session.subscriptions]).is.empty;

        await MockTime.resolve(node.close());
    });

    it("keeps negotiated maxInterval >= minIntervalFloor when floor exceeds the 60-min publisher limit", async () => {
        // Spec §8.5.3.2: MinIntervalFloor <= MaxInterval. A floor above MAX_INTERVAL_PUBLISHER_LIMIT
        // (60 min) must not be capped below the floor.
        const node = await MockServerNode.createOnline();

        const floorSeconds = 65535; // uint16 max, ~18.2 h
        const subscription = await createSubscription(node, () => ({}) as any, {
            minIntervalFloorSeconds: floorSeconds,
            maxIntervalCeilingSeconds: floorSeconds,
            negotiateIntervals: true,
        });

        expect(subscription.maxInterval).to.be.at.least(Seconds(floorSeconds));

        await MockTime.resolve(node.close());
    });

    it("grants LIT ICD publisher maxInterval === idleModeDuration when the client requests a higher ceiling", async () => {
        const node = await MockServerNode.createOnline({ type: RootWithLitIcd, icdManagement: LIT_CONFIG });

        const subscription = await createSubscription(node, () => ({}) as any, {
            minIntervalFloorSeconds: 0,
            maxIntervalCeilingSeconds: 7200, // above idleModeDuration (3600 s)
            negotiateIntervals: true,
        });

        expect(subscription.maxInterval).equals(Seconds(LIT_CONFIG.idleModeDuration));

        await MockTime.resolve(node.close());
    });

    it("grants LIT ICD publisher maxInterval === idleModeDuration when the client requests a lower ceiling", async () => {
        const node = await MockServerNode.createOnline({ type: RootWithLitIcd, icdManagement: LIT_CONFIG });

        const subscription = await createSubscription(node, () => ({}) as any, {
            minIntervalFloorSeconds: 0,
            maxIntervalCeilingSeconds: 1800, // below idleModeDuration (3600 s)
            negotiateIntervals: true,
        });

        expect(subscription.maxInterval).equals(Seconds(LIT_CONFIG.idleModeDuration));

        await MockTime.resolve(node.close());
    });

    it("uses the generic (non-ICD) interval calculation for a non-ICD publisher", async () => {
        const node = await MockServerNode.createOnline();

        const subscription = await createSubscription(node, () => ({}) as any, {
            minIntervalFloorSeconds: 0,
            maxIntervalCeilingSeconds: 60,
            negotiateIntervals: true,
        });

        // Generic path: min(configured 3 min, ceiling 60 s) + up to 10 s randomization, never idleModeDuration.
        expect(subscription.maxInterval).to.be.at.least(Seconds(60));
        expect(subscription.maxInterval).to.be.below(Seconds(70));

        await MockTime.resolve(node.close());
    });

    it("terminates on close() but not on closeForShutdown()", async () => {
        const node = await MockServerNode.createOnline();

        const closed = await createSubscription(node, () => ({}) as any);
        closed.activate();
        await closed.close();

        const shutDown = await createSubscription(node, () => ({}) as any);
        shutDown.activate();
        await shutDown.closeForShutdown();
        await shutDown.close();

        expect(closed.isTerminated).is.true;
        expect(shutDown.isTerminated).is.false;

        await MockTime.resolve(node.close());
    });

    it("terminates when the peer refuses a report sent during a shutdown close", async () => {
        const node = await MockServerNode.createOnline();

        const sendBlocker = new DataReadQueue<void>();
        const subscription = await createSubscription(
            node,
            () =>
                ({
                    maxPayloadSize: 1200,
                    async send() {
                        await sendBlocker.read();
                    },
                    async close() {},
                }) as unknown as MessageExchange,
        );
        subscription.activate();

        // A report is in flight when the shutdown close starts
        await MockTime.advance(200);
        const closing = subscription.closeForShutdown();
        sendBlocker.close(new StatusResponseError("Invalid subscription", Status.InvalidSubscription));
        await MockTime.resolve(closing);

        expect(subscription.isTerminated).is.true;

        await MockTime.resolve(node.close());
    });

    it("keeps a subscription that joins a session closing for shutdown", async () => {
        const node = await MockServerNode.createOnline();

        const first = await createSubscription(node, () => ({}) as any);
        const session = first.session as NodeSession;
        first.activate();
        await MockTime.resolve(session.closeSubscriptionsForShutdown());

        const late = await createSubscription(node, () => ({}) as any, { session });
        late.activate();
        await MockTime.resolve(session.closeSubscriptions());

        expect(first.isTerminated).is.false;
        expect(late.isTerminated).is.false;

        await MockTime.resolve(node.close());
    });

    it("terminates when the peer answers a report with an error status", async () => {
        const node = await MockServerNode.createOnline();

        const subscription = await createSubscription(
            node,
            () =>
                ({
                    maxPayloadSize: 1200,
                    async send() {
                        throw new StatusResponseError("Busy", Status.Busy);
                    },
                    async close() {},
                }) as unknown as MessageExchange,
        );
        const session = subscription.session as NodeSession;
        subscription.activate();

        await MockTime.advance(200);

        expect(subscription.isTerminated).is.true;
        expect([...session.subscriptions]).is.empty;

        await MockTime.resolve(node.close());
    });

    describe("keep-alive status", () => {
        async function sendKeepAlive(options: { usesMrp: boolean }) {
            const node = await MockServerNode.createOnline();
            const fabric = await node.addFabric();
            const channel = new ProtocolMocks.NetworkChannel({ index: 2 });
            channel.isReliable = !options.usesMrp;
            const session = new ProtocolMocks.NodeSession({ index: 2, fabric, channel });
            expect(session.usesMrp).equals(options.usesMrp);

            // Every update opens its own exchange; the test answers the first one
            const exchanges = new Array<ProtocolMocks.Exchange>();
            const firstClosed = createPromise<void>();
            const subscription = await createSubscription(
                node,
                () => {
                    const exchange = new ProtocolMocks.Exchange({
                        index: exchanges.length + 2,
                        protocolId: INTERACTION_PROTOCOL_ID,
                        context: { session },
                        maxPayloadSize: 1200,
                    });
                    if (!exchanges.length) {
                        const close = exchange.close.bind(exchange);
                        exchange.close = async (...args) => {
                            await close(...args);
                            firstClosed.resolver();
                        };
                    } else {
                        // Later keep-alives are answered so they cannot block closing the subscription
                        const send = exchange.send.bind(exchange);
                        exchange.send = async (...args) => {
                            await send(...args);
                            await exchange.writeStatus(Status.Success);
                        };
                    }
                    exchanges.push(exchange);
                    return exchange;
                },
                { session },
            );
            subscription.activate();

            await MockTime.advance(200);
            const [exchange] = exchanges;
            const report = await MockTime.resolve(exchange.read());

            return {
                node,
                session,
                exchange,
                subscription,
                suppressResponse: TlvDataReport.decode(report.payload).suppressResponse,
                report,
                updateDone: firstClosed.promise,
            };
        }

        function statusMessage(report: Message, status: Status): Message {
            return {
                packetHeader: { ...report.packetHeader, messageId: report.packetHeader.messageId + 1 },
                payloadHeader: {
                    ...report.payloadHeader,
                    messageType: MessageType.StatusResponse,
                    isInitiatorMessage: false,
                    requiresAck: true,
                    ackedMessageId: report.packetHeader.messageId,
                },
                payload: TlvStatusResponse.encode({
                    status,
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                }),
            };
        }

        it("ends the subscription when the peer answers INVALID_SUBSCRIPTION on a session without MRP", async () => {
            const { node, session, exchange, subscription, suppressResponse, updateDone } = await sendKeepAlive({
                usesMrp: false,
            });

            expect(suppressResponse).not.true;
            await exchange.writeStatus(Status.InvalidSubscription);
            await MockTime.resolve(updateDone);

            expect(subscription.isTerminated).is.true;
            expect([...session.subscriptions]).is.empty;

            await MockTime.resolve(node.close());
        });

        it("waits for the status and keeps the subscription when the peer answers SUCCESS on a session without MRP", async () => {
            const { node, session, exchange, subscription, updateDone } = await sendKeepAlive({ usesMrp: false });

            await MockTime.advance(1000);
            const pending = Symbol("pending");
            expect(await Promise.race([updateDone, Promise.resolve(pending)])).equals(pending);

            await exchange.writeStatus(Status.Success);
            await MockTime.resolve(updateDone);

            expect(subscription.isTerminated).is.false;
            expect([...session.subscriptions]).has.length(1);

            await subscription.close();
            await MockTime.resolve(node.close());
        });

        it("requests a status on an MRP session and ends the subscription on INVALID_SUBSCRIPTION", async () => {
            const { node, session, exchange, subscription, suppressResponse, report, updateDone } = await sendKeepAlive(
                { usesMrp: true },
            );

            expect(suppressResponse).not.true;
            // The ack is processed by the real exchange; the mock exchange reads responses from its own queue
            const status = statusMessage(report, Status.InvalidSubscription);
            await exchange.onMessageReceived(status);
            await exchange.write(status);
            await MockTime.resolve(updateDone);

            expect(subscription.isTerminated).is.true;
            expect([...session.subscriptions]).is.empty;

            await MockTime.resolve(node.close());
        });
    });

    it("closes subscription even when in-flight exchange close throws", async () => {
        // This test verifies the try/finally fix: if exchange.close() throws, this.close()
        // must still run so the subscription is properly removed.
        const node = await MockServerNode.createOnline();

        // A DataReadQueue blocks exchange.send() until handlePeerCancel() closes it.
        const sendBlocker = new DataReadQueue<void>();
        let exchangeCloseThrew = false;

        const subscription = await createSubscription(node, () => {
            return {
                maxPayloadSize: 1200,
                // Called by messenger.sendDataReport() → sendDataReportMessage()
                async send(_messageType: number, _payload: unknown, _options?: unknown) {
                    await sendBlocker.read(); // blocks until handlePeerCancel closes it
                },
                // Called by handlePeerCancel (with cause) and messenger.close() (without cause)
                async close(cause?: Error) {
                    sendBlocker.close(cause); // unblock the send (idempotent on second call)
                    if (cause) {
                        exchangeCloseThrew = true;
                        throw new Error("Simulated exchange close error");
                    }
                },
            } as unknown as MessageExchange;
        });

        const session = subscription.session as NodeSession;
        subscription.activate();

        // Advance time to fire the 100 ms send timer + 50 ms delay timer.
        // After this call returns, #currentSendExchange is set and send() is blocked inside sendBlocker.read().
        await MockTime.advance(200);

        // subscription is mid-send; now cancel it.
        // handlePeerCancel() calls exchange.close(cause) → sendBlocker.close(cause) + throws,
        // the catch block logs the error, and the finally block calls this.close() regardless.
        await MockTime.resolve(subscription.handlePeerCancel());

        expect(exchangeCloseThrew).is.true;
        expect(subscription.isTerminated).is.true;
        expect([...session.subscriptions]).is.empty;

        await MockTime.resolve(node.close());
    });

    it("abandons the subscription after repeated MRP exhaustion, leaving the session alone", async () => {
        const node = await MockServerNode.createOnline();

        let sends = 0;
        const subscription = await createSubscription(node, () => {
            return {
                maxPayloadSize: 1200,
                async send() {
                    sends++;
                    // What MRP exhaustion actually throws — see MessageExchange #sentMessageAckFailure
                    throw new PeerUnresponsiveError(Millis(1000));
                },
                async close() {},
            } as unknown as MessageExchange;
        });

        const session = subscription.session as NodeSession;
        subscription.activate();

        await MockTime.advance(1000);
        for (let i = 0; i < 5; i++) {
            await MockTime.yield3();
        }

        expect(sends).equals(3); // #sendUpdateErrorCounter tolerates 2 failures before giving up

        // The update loop must terminate.  Abandoning from inside it cannot wait for it to finish -- that would be
        // waiting for its own caller -- and a lingering "updating" span means it never returned.
        expect(activeSpanNames(session.activate())).not.to.include("updating");
        expect([...session.subscriptions]).is.empty;

        // Failing to push reports says nothing about whether the controller can still reach us
        expect(session.isClosing).is.false;
        expect(session.isPeerLost).is.false;

        await MockTime.resolve(node.close());
    });

    it("completes a flushing close triggered from inside an in-flight update", async () => {
        const node = await MockServerNode.createOnline();
        const fabric = await node.addFabric();
        const initialExchange = await node.createExchange({ fabric });
        const session = initialExchange.session as NodeSession;

        const changedPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
        };
        const emitChange = (version: number) =>
            node.protocol.attrsChanged.emit(
                changedPath.endpointId,
                changedPath.clusterId,
                [changedPath.attributeId],
                version,
            );

        let flushingClose: Promise<number> | undefined;

        // The message counter rollover callback runs on the stack of the send that consumed the counter, and closes
        // the session's subscriptions with a flush
        const reportExchange = new ProtocolMocks.Exchange({ index: 2, context: { session }, maxPayloadSize: 1200 });
        reportExchange.send = async () => {
            // A change arriving mid-send leaves outstanding data, so the close below reaches #flush
            emitChange(2);
            flushingClose = session.closeSubscriptions(true, reportExchange);
            await flushingClose;
            throw new PeerUnresponsiveError(Millis(1000));
        };

        const subscription = await createSubscription(node, () => reportExchange, {
            session,
            attributeRequests: [changedPath],
        });

        await initialExchange.writeStatus();
        await MockTime.resolve(
            subscription.sendInitialReport(new InteractionServerMessenger(initialExchange), {
                node,
                exchange: initialExchange,
                fabricFiltered: false,
            }),
        );
        subscription.activate();

        emitChange(1);
        await MockTime.advance(200);

        expect(flushingClose).is.not.undefined;
        await MockTime.resolve(flushingClose!);

        expect([...session.subscriptions]).is.empty;

        await MockTime.resolve(node.close());
    });

    it("holds a report queued behind a report being sent until its deferral ends", async () => {
        const node = await MockServerNode.createOnline();
        const fabric = await node.addFabric();
        const initialExchange = await node.createExchange({ fabric });
        const session = initialExchange.session as NodeSession;

        const changedPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
        };
        const emitChange = (version: number) =>
            node.protocol.attrsChanged.emit(
                changedPath.endpointId,
                changedPath.clusterId,
                [changedPath.attributeId],
                version,
            );

        // Each report opens an exchange; the first is acknowledged only once the test releases it
        const sends = new Array<number>();
        const releaseFirst = new DataReadQueue<void>();
        const firstDone = createPromise<void>();
        const subscription = await createSubscription(
            node,
            () => {
                sends.push(Time.nowMs);
                const isFirst = sends.length === 1;
                const exchange = new ProtocolMocks.Exchange({
                    index: sends.length + 1,
                    context: { session },
                    maxPayloadSize: 1200,
                });
                exchange.send = async () => {
                    if (isFirst) {
                        await releaseFirst.read();
                    }
                    await exchange.writeStatus();
                };
                exchange.close = async () => {
                    if (isFirst) {
                        firstDone.resolver();
                    }
                };
                return exchange;
            },
            { session, attributeRequests: [changedPath], negotiateIntervals: true },
        );

        await initialExchange.writeStatus();
        await MockTime.resolve(
            subscription.sendInitialReport(new InteractionServerMessenger(initialExchange), {
                node,
                exchange: initialExchange,
                fabricFiltered: false,
            }),
        );
        subscription.activate();

        emitChange(2);
        await MockTime.advance(100);
        emitChange(3);
        await MockTime.advance(100);
        expect(sends).length(1);

        const deferredAt = Time.nowMs;
        subscription.deferReports(Millis(5000));
        releaseFirst.write();
        await MockTime.resolve(firstDone.promise);
        await MockTime.yield3();
        await MockTime.advance(100);
        expect(sends).length(1);

        await MockTime.advance(deferredAt + 5000 + 100 - Time.nowMs);
        expect(sends).length(2);
        expect(sends[1] - deferredAt).at.least(5000);
        await MockTime.advance(1000);
        expect(sends).length(2);

        await MockTime.resolve(node.close());
    });

    it("sends the keep-alive queued behind a slow report within the send interval despite a deferral", async () => {
        const node = await MockServerNode.createOnline();
        const fabric = await node.addFabric();
        const initialExchange = await node.createExchange({ fabric });
        const session = initialExchange.session as NodeSession;

        const changedPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
        };
        const emitChange = (version: number) =>
            node.protocol.attrsChanged.emit(
                changedPath.endpointId,
                changedPath.clusterId,
                [changedPath.attributeId],
                version,
            );

        // The first two reports are acknowledged only once the test releases each of them
        const sends = new Array<number>();
        const releases = [new DataReadQueue<void>(), new DataReadQueue<void>()];
        const done = [createPromise<void>(), createPromise<void>()];
        const subscription = await createSubscription(
            node,
            () => {
                const index = sends.length;
                sends.push(Time.nowMs);
                const exchange = new ProtocolMocks.Exchange({
                    index: index + 2,
                    context: { session },
                    maxPayloadSize: 1200,
                });
                exchange.send = async () => {
                    await releases[index]?.read();
                    await exchange.writeStatus();
                };
                exchange.close = async () => {
                    done[index]?.resolver();
                };
                return exchange;
            },
            { session, attributeRequests: [changedPath], maxInterval: Seconds(10), sendInterval: Seconds(8) },
        );

        await initialExchange.writeStatus();
        await MockTime.resolve(
            subscription.sendInitialReport(new InteractionServerMessenger(initialExchange), {
                node,
                exchange: initialExchange,
                fabricFiltered: false,
            }),
        );
        subscription.activate();
        const start = Time.nowMs;
        const at = (ms: number) => MockTime.advance(start + ms - Time.nowMs);

        // Report A goes out and stays in flight; a change at 1 s queues report B behind it
        emitChange(2);
        await at(1000);
        emitChange(3);
        await at(1100);
        expect(sends).length(1);

        // A completes at 5 s, so B goes out and stays in flight
        await at(5000);
        releases[0].write();
        await MockTime.resolve(done[0].promise);
        await MockTime.yield3();
        expect(sends).length(2);
        const bSentAt = sends[1];

        // The send interval queues a keep-alive behind B, then an invoke defers reports
        await at(9200);
        subscription.deferReports(Seconds(10));

        // B completes at 9.5 s; the queued keep-alive must still go out within the send interval after B
        await at(9500);
        releases[1].write();
        await MockTime.resolve(done[1].promise);
        await MockTime.yield3();
        await MockTime.advance(bSentAt + Seconds(8) + 1 - Time.nowMs);
        expect(sends).length(3);
        expect(sends[2] - bSentAt).at.most(Seconds(8));

        await MockTime.resolve(node.close());
    });

    /**
     * A subscription to one attribute whose reports, by index in `held`, are acknowledged only once the test
     * releases them.  `sends` records the time each report opens its exchange, `messages` the time each report
     * message is sent, both on the monotonic clock.
     */
    async function subscribeWithSlowReports(
        node: MockServerNode,
        options: {
            held?: number[];
            minIntervalFloorSeconds?: number;
            maxInterval: Duration;
            sendInterval: Duration;
            beforeInitialReport?: () => void;
            beforeActivate?: () => void;
        },
    ) {
        const fabric = await node.addFabric();
        const initialExchange = await node.createExchange({ fabric });
        const session = initialExchange.session as NodeSession;

        const changedPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
        };
        let version = 1;
        const emitChange = () =>
            node.protocol.attrsChanged.emit(
                changedPath.endpointId,
                changedPath.clusterId,
                [changedPath.attributeId],
                ++version,
            );
        const emitUnselectedChange = () =>
            node.protocol.attrsChanged.emit(
                changedPath.endpointId,
                changedPath.clusterId,
                [AttributeId(BasicInformation.attributes.nodeLabel.id)],
                ++version,
            );

        const sends = new Array<number>();
        const messages = new Array<number>();
        const releases = new Map((options.held ?? []).map(index => [index, new DataReadQueue<void>()]));
        const done = new Array<Promise<void>>();
        const subscription = await createSubscription(
            node,
            () => {
                const index = sends.length;
                sends.push(Time.nowUs);
                const completion = createPromise<void>();
                done.push(completion.promise);
                const exchange = new ProtocolMocks.Exchange({
                    index: index + 2,
                    context: { session },
                    maxPayloadSize: 1200,
                });
                exchange.send = async () => {
                    messages.push(Time.nowUs);
                    await releases.get(index)?.read();
                    await exchange.writeStatus();
                };
                exchange.close = async () => {
                    completion.resolver();
                };
                return exchange;
            },
            {
                session,
                attributeRequests: [changedPath],
                minIntervalFloorSeconds: options.minIntervalFloorSeconds,
                maxInterval: options.maxInterval,
                sendInterval: options.sendInterval,
            },
        );

        await initialExchange.writeStatus();
        options.beforeInitialReport?.();
        await MockTime.resolve(
            subscription.sendInitialReport(new InteractionServerMessenger(initialExchange), {
                node,
                exchange: initialExchange,
                fabricFiltered: false,
            }),
        );
        options.beforeActivate?.();
        subscription.activate();
        const start = Time.nowUs;

        // A report's message goes out only after its payload iteration has had its turns, so advance in small steps
        async function at(ms: number) {
            while (Time.nowUs < start + ms) {
                await MockTime.advance(Math.min(10, start + ms - Time.nowUs));
                await MockTime.yield3();
            }
        }

        async function completed(index: number) {
            await MockTime.resolve(done[index]);
            await MockTime.yield3();
        }

        return {
            subscription,
            sends,
            messages,
            emitChange,
            emitUnselectedChange,
            at,
            completed,
            async release(index: number) {
                releases.get(index)?.write();
                await completed(index);
            },
        };
    }

    describe("with a slow report in flight", () => {
        const intervals = { maxInterval: Seconds(10), sendInterval: Seconds(8) };

        /**
         * Report A is in flight from 0 s to 5 s; a change at 1 s queues report B, which goes out at 5 s.  The send
         * interval restarted by that change ends at 9 s.
         */
        async function reportQueuedBehindSlowReport(node: MockServerNode, held = [0, 1]) {
            const reports = await subscribeWithSlowReports(node, { held, ...intervals });
            reports.emitChange();
            await reports.at(1000);
            reports.emitChange();
            await reports.at(1100);
            expect(reports.sends).length(1);

            await reports.at(5000);
            await reports.release(0);
            expect(reports.sends).length(2);
            return reports;
        }

        it("sends the keep-alive that fell due while a report was in flight when that report completes", async () => {
            const node = await MockServerNode.createOnline();
            const { sends, at, release } = await reportQueuedBehindSlowReport(node);
            const bSentAt = sends[1];

            await at(9500);
            expect(sends).length(2);
            await release(1);
            await at(20_000);
            expect(sends.length).at.least(3);
            expect(sends[2] - bSentAt).at.most(Seconds(8));

            await MockTime.resolve(node.close());
        });

        // Characterization: passes without the owed keep-alive too; guards against sending an empty report
        // whenever a pass is queued behind a report
        it("sends nothing for a queued pass with only unselected changes when no keep-alive is owed", async () => {
            const node = await MockServerNode.createOnline();
            const { messages, emitChange, emitUnselectedChange, at, release } = await subscribeWithSlowReports(node, {
                held: [0],
                ...intervals,
            });

            emitChange();
            await at(1000);
            emitUnselectedChange();
            await at(5000);
            await release(0);
            await at(5500);
            expect(messages).length(1);

            await MockTime.resolve(node.close());
        });

        it("sends nothing for a later queued pass with only unselected changes once the owed keep-alive went out", async () => {
            const node = await MockServerNode.createOnline();
            const { messages, emitChange, emitUnselectedChange, at, release } = await reportQueuedBehindSlowReport(
                node,
                [0, 1, 3],
            );

            await at(9500);
            await release(1);
            await at(9600);
            expect(messages).length(3);

            // Report D is in flight from 10 s; a change it does not select queues a pass behind it
            emitChange();
            await at(10_200);
            expect(messages).length(4);
            emitUnselectedChange();
            await at(11_000);
            await release(3);
            await at(11_500);
            expect(messages).length(4);

            await MockTime.resolve(node.close());
        });

        // Characterization: passes without the owed keep-alive too; guards against sending it on a closed subscription
        it("does not send the keep-alive that fell due while a report was in flight once closed", async () => {
            const node = await MockServerNode.createOnline();
            const { subscription, sends, at, release } = await reportQueuedBehindSlowReport(node);

            await at(9200);
            const closing = subscription.close();
            await release(1);
            await MockTime.resolve(closing);
            await MockTime.advance(1000);
            expect(sends).length(2);

            await MockTime.resolve(node.close());
        });
    });

    describe("after a wall clock step", () => {
        const intervals = { minIntervalFloorSeconds: 2, maxInterval: Seconds(10), sendInterval: Seconds(8) };

        it("sends a change held by the min interval floor when the floor ends although the wall clock stepped backwards", async () => {
            const node = await MockServerNode.createOnline();
            const { sends, emitChange, at } = await subscribeWithSlowReports(node, intervals);

            await at(500);
            emitChange();
            MockTime.stepWallClock(-60_000);

            await at(1900);
            expect(sends).length(0);
            await at(2100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        it("sends the keep-alive at the send interval although the wall clock stepped backwards", async () => {
            const node = await MockServerNode.createOnline();
            const { sends, at } = await subscribeWithSlowReports(node, intervals);

            await at(1000);
            MockTime.stepWallClock(-60_000);

            await at(7900);
            expect(sends).length(0);
            await at(8100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        it("sends a change held by a deferral when the deferral ends although the wall clock stepped backwards", async () => {
            const node = await MockServerNode.createOnline();
            const { subscription, sends, emitChange, at } = await subscribeWithSlowReports(node, intervals);

            subscription.deferReports(Seconds(3));
            MockTime.stepWallClock(-60_000);
            emitChange();

            await at(2900);
            expect(sends).length(0);
            await at(3100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        it("holds a change inside the min interval floor after the wall clock stepped forwards", async () => {
            const node = await MockServerNode.createOnline();
            const { sends, emitChange, at } = await subscribeWithSlowReports(node, intervals);

            await at(300);
            MockTime.stepWallClock(60_000);
            await at(500);
            emitChange();

            await at(1900);
            expect(sends).length(0);
            await at(2100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        it("holds a change until its deferral ends after the wall clock stepped forwards", async () => {
            const node = await MockServerNode.createOnline();
            const { subscription, sends, emitChange, at } = await subscribeWithSlowReports(node, intervals);

            await at(1000);
            subscription.deferReports(Seconds(5));
            await at(1500);
            MockTime.stepWallClock(60_000);
            await at(2000);
            emitChange();

            await at(5900);
            expect(sends).length(0);
            await at(6100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        it("holds a report queued behind a report being sent until its deferral ends after the wall clock stepped forwards", async () => {
            const node = await MockServerNode.createOnline();
            const { subscription, sends, emitChange, at, release } = await subscribeWithSlowReports(node, {
                held: [0],
                maxInterval: Seconds(10),
                sendInterval: Seconds(8),
            });

            emitChange();
            await at(500);
            emitChange();
            await at(1000);
            subscription.deferReports(Seconds(5));
            MockTime.stepWallClock(60_000);

            await at(2000);
            await release(0);
            await MockTime.advance(100);
            expect(sends).length(1);
            await at(6100);
            expect(sends).length(2);

            await MockTime.resolve(node.close());
        });

        it("keeps the deferral bound set at activation when the wall clock stepped backwards before it", async () => {
            const node = await MockServerNode.createOnline();
            const { subscription, sends, emitChange, at } = await subscribeWithSlowReports(node, {
                maxInterval: Seconds(10),
                sendInterval: Seconds(8),
                beforeActivate: () => MockTime.stepWallClock(-60_000),
            });

            subscription.deferReports(Seconds(3));
            emitChange();
            await at(2900);
            expect(sends).length(0);
            await at(3100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        it("sends a change at the end of a deferral requested after the wall clock stepped backwards", async () => {
            const node = await MockServerNode.createOnline();
            const { subscription, sends, emitChange, at } = await subscribeWithSlowReports(node, intervals);

            MockTime.stepWallClock(-60_000);
            subscription.deferReports(Seconds(3));
            emitChange();

            await at(2900);
            expect(sends).length(0);
            await at(3100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });

        // Characterization, this test and the next: both also pass when every computation reads the wall clock; each
        // guards one computation against reading a different clock than the others
        it("keeps the keep-alive on time after a report sent after the wall clock stepped forwards", async () => {
            const node = await MockServerNode.createOnline();
            const { sends, messages, emitChange, at, completed } = await subscribeWithSlowReports(node, intervals);

            await at(500);
            emitChange();
            MockTime.stepWallClock(60_000);
            await at(2100);
            expect(sends).length(1);
            await completed(0);

            await MockTime.advance(messages[0] + Seconds(8) + 1 - Time.nowUs);
            expect(sends).length(2);

            await MockTime.resolve(node.close());
        });

        it("keeps the min interval floor after the initial report when the wall clock stepped forwards before it", async () => {
            const node = await MockServerNode.createOnline();
            const { sends, emitChange, at } = await subscribeWithSlowReports(node, {
                ...intervals,
                beforeInitialReport: () => MockTime.stepWallClock(60_000),
            });

            await at(500);
            emitChange();
            await at(1900);
            expect(sends).length(0);
            await at(2100);
            expect(sends).length(1);

            await MockTime.resolve(node.close());
        });
    });

    it("flushes a report queued behind a report being sent on close despite a deferral", async () => {
        const node = await MockServerNode.createOnline();
        const fabric = await node.addFabric();
        const initialExchange = await node.createExchange({ fabric });
        const session = initialExchange.session as NodeSession;

        const changedPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.dataModelRevision.id),
        };
        const emitChange = (version: number) =>
            node.protocol.attrsChanged.emit(
                changedPath.endpointId,
                changedPath.clusterId,
                [changedPath.attributeId],
                version,
            );

        // Each report opens an exchange; the first is acknowledged only once the test releases it
        const sends = new Array<number>();
        const releaseFirst = new DataReadQueue<void>();
        const firstDone = createPromise<void>();
        const subscription = await createSubscription(
            node,
            () => {
                sends.push(Time.nowMs);
                const isFirst = sends.length === 1;
                const exchange = new ProtocolMocks.Exchange({
                    index: sends.length + 1,
                    context: { session },
                    maxPayloadSize: 1200,
                });
                exchange.send = async () => {
                    if (isFirst) {
                        await releaseFirst.read();
                    }
                    await exchange.writeStatus();
                };
                exchange.close = async () => {
                    if (isFirst) {
                        firstDone.resolver();
                    }
                };
                return exchange;
            },
            { session, attributeRequests: [changedPath], negotiateIntervals: true },
        );

        await initialExchange.writeStatus();
        await MockTime.resolve(
            subscription.sendInitialReport(new InteractionServerMessenger(initialExchange), {
                node,
                exchange: initialExchange,
                fabricFiltered: false,
            }),
        );
        subscription.activate();

        emitChange(2);
        await MockTime.advance(100);
        emitChange(3);
        await MockTime.advance(100);
        expect(sends).length(1);

        subscription.deferReports(Millis(5000));
        const closing = subscription.close(session);
        releaseFirst.write();
        await MockTime.resolve(closing);
        expect(sends).length(2);

        await MockTime.resolve(node.close());
    });

    it("selects endpoints by its event paths when it has no attribute paths", async () => {
        const node = await MockServerNode.createOnline();

        const subscription = await createSubscription(node, () => ({}) as any, {
            eventRequests: [{ endpointId: EndpointNumber(0), clusterId: ClusterId(BasicInformation.id) }],
        });

        expect(subscription.selectsAnyEndpoint(new Set([EndpointNumber(1)]))).equals(false);
        expect(subscription.selectsAnyEndpoint(new Set([EndpointNumber(0)]))).equals(true);

        await MockTime.resolve(node.close());
    });

    it("reports only the changed attribute when several attributes of one cluster are subscribed", async () => {
        const node = await MockServerNode.createOnline();
        const fabric = await node.addFabric();

        const nodeLabelPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.nodeLabel.id),
        };
        const locationPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.location.id),
        };

        await interaction.subscribe(node, fabric, {
            interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
            isFabricFiltered: false,
            attributeRequests: [nodeLabelPath, locationPath],
            keepSubscriptions: true,
            minIntervalFloorSeconds: 0,
            maxIntervalCeilingSeconds: 2,
        });

        const reported = interaction.receiveData(node, 1, 0);

        await MockTime.resolve(node.set({ basicInformation: { nodeLabel: "relabeled" } }));

        const report = await MockTime.resolve(reported);

        expect(report.attributes.map(({ attributeData }) => attributeData?.path)).deep.equals([nodeLabelPath]);

        await MockTime.resolve(node.close());
    });

    it("completes session force-close triggered from inside an in-flight update", async () => {
        const node = await MockServerNode.createOnline();

        let subscription!: ServerSubscription;
        let forceClose: Promise<void> | undefined;

        // Mirrors MessageExchange.send(): the failing send reports the failure while still on the sending stack, and
        // the resulting teardown closes this subscription while its update is in flight
        const reportExchange = {
            maxPayloadSize: 1200,
            async send() {
                forceClose = (subscription.session as NodeSession).handlePeerLoss({
                    cause: new NoResponseTimeoutError("Simulated missing ack"),
                    currentExchange: reportExchange,
                });
                await forceClose;
                throw new NoResponseTimeoutError("Simulated missing ack");
            },
            async close() {},
        } as unknown as MessageExchange;

        subscription = await createSubscription(node, () => reportExchange);

        const session = subscription.session as NodeSession;
        subscription.activate();

        // Fire the 100 ms send timer + 50 ms delay timer so the keepalive update starts
        await MockTime.advance(200);

        expect(forceClose).is.not.undefined;
        await MockTime.resolve(forceClose!);

        expect(session.isClosing).is.true;
        expect([...session.subscriptions]).is.empty;

        await MockTime.resolve(node.close());
    });

    describe("on superseded sessions", () => {
        const cat = CaseAuthenticatedTag(0x0001_0001);

        /** Returns a factory for sessions with the same peer and CATs, each superseding the ones before it. */
        async function sessionsOf(node: MockServerNode) {
            const fabric = await node.addFabric();
            let nextId = 1;
            return async () => {
                const { session } = await node.createExchange({
                    fabric,
                    id: nextId++,
                    peerNodeId: NodeId(0x1234),
                    caseAuthenticatedTags: [cat],
                });
                NodeSession.assert(session);
                return session;
            };
        }

        const holdsSubscription = (session: NodeSession) =>
            activeSpanNames(session.activate()).some(name => name.startsWith("subscription"));

        const nodeLabelPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            attributeId: AttributeId(BasicInformation.attributes.nodeLabel.id),
        };
        const startUpPath = {
            endpointId: EndpointNumber(0),
            clusterId: ClusterId(BasicInformation.id),
            eventId: EventId(BasicInformation.events.startUp.id),
        };

        /** Lets the peer of {@link session} view the node, which a CASE session needs to read attributes and events. */
        async function grantView(node: MockServerNode, session: NodeSession) {
            await MockTime.resolve(
                node.setStateOf(AccessControlServer, {
                    acl: [
                        {
                            privilege: AccessControl.AccessControlEntryPrivilege.View,
                            authMode: AccessControl.AccessControlEntryAuthMode.Case,
                            subjects: [session.peerNodeId],
                            targets: null,
                            fabricIndex: session.associatedFabric.fabricIndex,
                        },
                    ],
                }),
            );
        }

        /** Subscribes on {@link session} through the interaction server to the node label and the StartUp event. */
        async function subscribeToLabelAndStartUp(node: MockServerNode, session: NodeSession) {
            await grantView(node, session);
            const exchange = new SubscribeExchange(session);
            await MockTime.resolve(
                node.env.get(InteractionServer).handleSubscribeRequest(
                    exchange,
                    {
                        interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                        isFabricFiltered: false,
                        attributeRequests: [nodeLabelPath],
                        eventRequests: [{ ...startUpPath, isUrgent: true }],
                        keepSubscriptions: true,
                        minIntervalFloorSeconds: 0,
                        maxIntervalCeilingSeconds: 60,
                    },
                    new InteractionServerMessenger(exchange),
                    interaction.BarelyMockedMessage,
                ),
            );
            const [subscription] = session.subscriptions;
            expect(subscription).not.undefined;
            return subscription;
        }

        /** Changes the node label and emits a StartUp event, so the next report carries attribute and event data. */
        async function changeLabelAndStartUp(node: MockServerNode, nodeLabel: string) {
            await node.act(agent =>
                agent.get(BasicInformationServer).events.startUp.emit({ softwareVersion: 0 }, agent.context),
            );
            await MockTime.resolve(node.set({ basicInformation: { nodeLabel } }));
        }

        /** The next report the node sends, with the attributes and event numbers it carries. */
        async function nextReport(node: MockServerNode) {
            const exchange = await MockTime.resolve(node.handleExchange());
            const {
                payloadHeader: { messageType },
                payload,
            } = await exchange.read();
            expect(messageType).equals(MessageType.ReportData);
            return { exchange, ...reportedDataOf(payload) };
        }

        interface DataReport extends ReturnType<typeof reportedDataOf> {
            session: Session;
        }

        /**
         * A primed subscription on {@link session} to the node label and the StartUp event, reporting through
         * {@link ReportExchange}.  Each report with data is recorded and then passed to {@link onReport}, which may
         * throw to fail it.
         */
        async function subscribeWithDataReports(
            node: MockServerNode,
            session: NodeSession,
            onReport: (report: DataReport, index: number) => Promise<void>,
        ) {
            await grantView(node, session);
            const reports = new Array<DataReport>();
            const subscription = await createSubscription(
                node,
                target =>
                    new ReportExchange(target, async payload => {
                        const report = { session: target, ...reportedDataOf(payload) };
                        if (report.attributes.length || report.events.length) {
                            reports.push(report);
                            await onReport(report, reports.length - 1);
                        }
                    }),
                {
                    session,
                    attributeRequests: [nodeLabelPath],
                    eventRequests: [{ ...startUpPath, isUrgent: true }],
                },
            );
            const priming = new SubscribeExchange(session);
            await MockTime.resolve(
                subscription.sendInitialReport(new InteractionServerMessenger(priming), {
                    node,
                    exchange: priming,
                    fabricFiltered: false,
                }),
            );
            subscription.activate();

            return {
                subscription,
                reports,
                async waitForReports(count: number) {
                    for (let i = 0; i < 100 && reports.length < count; i++) {
                        await MockTime.resolve(MockTime.sleep("wait for report", Millis(10)));
                    }
                },
            };
        }

        it("moves to the newer session and reports there after the former session closes", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            const targets = new Array<PeerAddress | Session>();
            const subscription = await createSubscription(
                node,
                target => {
                    targets.push(target);
                    return new ReportExchange(target);
                },
                { session: former },
            );
            subscription.activate();

            const newer = await newSession();
            expect(subscription.session).equals(newer);
            expect([...former.subscriptions]).deep.equals([]);
            expect([...newer.subscriptions]).deep.equals([subscription]);
            expect(former.superseded.isObserved).false;

            await former.initiateForceClose({ cause: new SessionClosedError("test") });
            expect(subscription.isTerminated).false;

            for (let i = 0; i < 50 && targets.length < 2; i++) {
                await MockTime.resolve(MockTime.sleep("wait for report", Millis(10)));
            }
            expect(targets.slice(0, 2)).deep.equals([newer, newer]);

            await MockTime.resolve(node.close());
        });

        it("follows a newer session set up while its initial report is sent", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            const subscription = await createSubscription(node, target => new ReportExchange(target), {
                session: former,
            });

            const newer = await newSession();
            expect(subscription.session).equals(newer);
            expect([...newer.subscriptions]).deep.equals([]);
            expect(holdsSubscription(newer)).false;

            subscription.activate();

            expect([...former.subscriptions]).deep.equals([]);
            expect([...newer.subscriptions]).deep.equals([subscription]);
            expect(holdsSubscription(former)).false;
            expect(holdsSubscription(newer)).true;

            await MockTime.resolve(node.close());
        });

        it("does not follow its session when activated on a session that is closing", async () => {
            const node = await MockServerNode.createOnline();
            const session = await (await sessionsOf(node))();
            const subscription = await createSubscription(node, target => new ReportExchange(target), { session });
            await session.initiateForceClose({ cause: new SessionClosedError("test") });

            expect(subscription.activate()).false;

            expect(session.superseded.isObserved).false;

            await MockTime.resolve(node.close());
        });

        it("does not move to a session of the same node on another fabric (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const sessionOn = async (fabric: Fabric, id: number) => {
                const { session } = await node.createExchange({
                    fabric,
                    id,
                    peerNodeId: NodeId(0x1234),
                    caseAuthenticatedTags: [cat],
                });
                NodeSession.assert(session);
                return session;
            };
            const former = await sessionOn(await node.addFabric(), 1);
            const subscription = await createSubscription(node, target => new ReportExchange(target), {
                session: former,
            });
            subscription.activate();

            const other = await sessionOn(await node.addFabric(), 2);

            expect(subscription.session).equals(former);
            expect([...former.subscriptions]).deep.equals([subscription]);
            expect([...other.subscriptions]).deep.equals([]);

            await MockTime.resolve(node.close());
        });

        it("leaves no observer on the newer session once closed after a move (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            const subscription = await createSubscription(node, target => new ReportExchange(target), {
                session: former,
            });
            subscription.activate();
            const newer = await newSession();
            expect(newer.superseded.isObserved).true;

            await subscription.close();

            expect(newer.superseded.isObserved).false;
            expect(former.superseded.isObserved).false;

            await MockTime.resolve(node.close());
        });

        it("stays on a session that was superseded before the subscription was set up", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            await newSession();

            const subscription = await createSubscription(node, target => new ReportExchange(target), {
                session: former,
            });
            subscription.activate();

            expect(subscription.session).equals(former);
            expect([...former.subscriptions]).deep.equals([subscription]);

            await MockTime.resolve(node.close());
        });

        it("ignores a newer session once closed", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            const subscription = await createSubscription(node, target => new ReportExchange(target), {
                session: former,
            });
            subscription.activate();
            await subscription.close();

            const newer = await newSession();

            expect(subscription.session).equals(former);
            expect([...newer.subscriptions]).deep.equals([]);

            await MockTime.resolve(node.close());
        });

        it("moves its lifetime with it while a report is being sent", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            const sent = createPromise<void>();
            const subscription = await createSubscription(
                node,
                target => new ReportExchange(target, () => sent.promise),
                { session: former },
            );
            subscription.activate();
            await MockTime.advance(200);
            expect(activeSpanNames(former.activate())).include("sending");

            const newer = await newSession();

            expect(holdsSubscription(former)).false;
            expect(holdsSubscription(newer)).true;
            expect(activeSpanNames(newer.activate())).include("sending");

            sent.resolver();
            await MockTime.resolve(node.close());
        });

        it("counts failed updates anew on a newer session", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            const failedOn = new Array<PeerAddress | Session>();
            let succeeded = 0;
            const subscription = await createSubscription(
                node,
                target =>
                    new ReportExchange(target, async () => {
                        if (failedOn.length >= 3) {
                            succeeded++;
                        } else {
                            failedOn.push(target);
                            throw new PeerUnresponsiveError(Millis(1000));
                        }
                    }),
                { session: former },
            );
            subscription.activate();

            for (let i = 0; i < 50 && failedOn.length < 2; i++) {
                await MockTime.resolve(MockTime.sleep("wait for failure", Millis(10)));
            }
            const newer = await newSession();
            for (let i = 0; i < 50 && succeeded === 0; i++) {
                await MockTime.resolve(MockTime.sleep("wait for success", Millis(10)));
            }

            expect(failedOn).deep.equals([former, former, newer]);
            expect(succeeded).greaterThan(0);
            expect(subscription.isTerminated).false;

            await MockTime.resolve(node.close());
        });

        it("stops following its session when the subscribe response cannot be sent", async () => {
            const node = await MockServerNode.createOnline();
            const { session } = await node.createExchange({ fabric: await node.addFabric() });
            NodeSession.assert(session);
            const exchange = new SubscribeExchange(session, { failsSubscribeResponse: true });

            await expect(
                MockTime.resolve(
                    node.env.get(InteractionServer).handleSubscribeRequest(
                        exchange,
                        {
                            interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                            isFabricFiltered: false,
                            attributeRequests: [
                                {
                                    endpointId: EndpointNumber(0),
                                    clusterId: ClusterId(BasicInformation.id),
                                    attributeId: AttributeId(BasicInformation.attributes.nodeLabel.id),
                                },
                            ],
                            keepSubscriptions: true,
                            minIntervalFloorSeconds: 0,
                            maxIntervalCeilingSeconds: 2,
                        },
                        new InteractionServerMessenger(exchange),
                        interaction.BarelyMockedMessage,
                    ),
                ),
            ).rejectedWith(SessionClosedError);

            expect(exchange.sentTypes).deep.equals([MessageType.ReportData, MessageType.SubscribeResponse]);
            expect(session.superseded.isObserved).false;

            await MockTime.resolve(node.close());
        });

        it("resends at once on its new session when a send on the session it left fails", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const sessions = [await newSession()];
            const targets = new Array<PeerAddress | Session>();
            const sentAt = new Array<number>();
            const failedAt = new Array<number>();
            const subscription = await createSubscription(
                node,
                target => {
                    targets.push(target);
                    sentAt.push(Time.nowMs);
                    return new ReportExchange(target, async () => {
                        // The subscriber sets up a new session while each of the first three sends is under way
                        if (sessions.length < 4) {
                            sessions.push(await newSession());
                            failedAt.push(Time.nowMs);
                            throw new SessionClosedError("test");
                        }
                    });
                },
                { session: sessions[0] },
            );
            subscription.activate();

            await MockTime.advance(200);

            for (let i = 0; i < 20 && targets.length < 4; i++) {
                await MockTime.resolve(MockTime.sleep("wait for resend", Millis(1)));
            }

            expect(targets.slice(0, 4)).deep.equals(sessions);
            expect(sentAt.slice(1, 4)).deep.equals(failedAt);
            expect(subscription.session).equals(sessions[3]);
            expect([...sessions[3].subscriptions]).deep.equals([subscription]);
            expect(subscription.isTerminated).false;

            await MockTime.resolve(node.close());
        });

        it("resends attribute and event data of an update that failed on the session it left (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const former = await newSession();
            let newer: NodeSession | undefined;
            const { reports, waitForReports } = await subscribeWithDataReports(node, former, async (_report, index) => {
                if (index === 0) {
                    newer = await newSession();
                    throw new PeerUnresponsiveError(Millis(1000));
                }
            });

            await changeLabelAndStartUp(node, "relabeled");
            await waitForReports(2);

            const [failed, resent] = reports;
            expect(failed.session).equals(former);
            expect(failed.attributes).deep.equals([nodeLabelPath.attributeId]);
            expect(failed.events).length(1);
            expect(resent.session).equals(newer);
            expect(resent.attributes).deep.equals(failed.attributes);
            expect(resent.events).deep.equals(failed.events);

            await MockTime.resolve(node.close());
        });

        it("resends attribute and event data of an update that failed on its own session (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const session = await (await sessionsOf(node))();
            const { reports, waitForReports } = await subscribeWithDataReports(
                node,
                session,
                async (_report, index) => {
                    if (index === 0) {
                        throw new PeerUnresponsiveError(Millis(1000));
                    }
                },
            );

            await changeLabelAndStartUp(node, "relabeled");
            await waitForReports(2);

            const [failed, resent] = reports;
            expect(failed.attributes).deep.equals([nodeLabelPath.attributeId]);
            expect(failed.events).length(1);
            expect(resent.session).equals(session);
            expect(resent.attributes).deep.equals(failed.attributes);
            expect(resent.events).deep.equals(failed.events);

            await MockTime.resolve(node.close());
        });

        it("does not count a failure on the session it left towards giving up (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const sessions = [await newSession()];
            const failedOn = new Array<PeerAddress | Session>();
            let succeeded = 0;
            const subscription = await createSubscription(
                node,
                target =>
                    new ReportExchange(target, async () => {
                        if (failedOn.length >= 3) {
                            succeeded++;
                            return;
                        }
                        // The first send fails after the subscriber set up a newer session, the next two on that one
                        if (!failedOn.length) {
                            sessions.push(await newSession());
                        }
                        failedOn.push(target);
                        throw new PeerUnresponsiveError(Millis(1000));
                    }),
                { session: sessions[0] },
            );
            subscription.activate();

            for (let i = 0; i < 100 && succeeded === 0 && !subscription.isTerminated; i++) {
                await MockTime.resolve(MockTime.sleep("wait for success", Millis(10)));
            }

            expect(failedOn).deep.equals([sessions[0], sessions[1], sessions[1]]);
            expect(succeeded).greaterThan(0);
            expect(subscription.isTerminated).false;

            await MockTime.resolve(node.close());
        });

        it("flushes on the session it is given when it closes (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const newSession = await sessionsOf(node);
            const session = await newSession();
            const subscription = await subscribeToLabelAndStartUp(node, session);
            const flushVia = (await node.createExchange({ fabric: await node.addFabric(), id: 99 })).session;

            await MockTime.resolve(node.set({ basicInformation: { nodeLabel: "flushed" } }));
            const closing = subscription.close(flushVia);

            const flushed = await nextReport(node);
            expect(flushed.exchange.session).equals(flushVia);
            expect(flushed.attributes).deep.equals([nodeLabelPath.attributeId]);
            await flushed.exchange.writeStatus();
            await MockTime.resolve(closing);

            await MockTime.resolve(node.close());
        });

        it("keeps a subscription alive when eviction closes its least recently used session for a newer one (characterization)", async () => {
            const node = await MockServerNode.createOnline();
            const fabric = await node.addFabric();
            let nextId = 1;
            const responderSession = async (caseAuthenticatedTags: CaseAuthenticatedTag[]) => {
                const { session } = await node.createExchange({
                    fabric,
                    id: nextId++,
                    peerNodeId: NodeId(0x1234),
                    caseAuthenticatedTags,
                    isInitiator: false,
                });
                NodeSession.assert(session);
                return session;
            };
            const leastRecentlyUsed = await responderSession([cat]);
            leastRecentlyUsed.timestamp = Timestamp(0);
            const subscription = await createSubscription(node, target => new ReportExchange(target), {
                session: leastRecentlyUsed,
            });
            subscription.activate();
            for (let i = 0; i < 4; i++) {
                await responderSession([CaseAuthenticatedTag(0x0002_0001)]);
            }

            const newer = await responderSession([cat]);
            await MockTime.yield3();

            expect(leastRecentlyUsed.isClosing).true;
            expect(subscription.isTerminated).false;
            expect(subscription.session).equals(newer);
            expect([...newer.subscriptions]).deep.equals([subscription]);

            await MockTime.resolve(node.close());
        });
    });

    it("suppresses peer loss on the exchanges it opens to push subscription reports", async () => {
        const node = await MockServerNode.createOnline();
        const fabric = await node.addFabric();
        const session = (await node.createExchange({ fabric })).session as NodeSession;

        const exchangeManager = node.env.get(ExchangeManager);
        const captured = new Array<MessageExchange.Options | undefined>();
        const { initiateExchangeForSession } = exchangeManager;
        exchangeManager.initiateExchangeForSession = (_session, _protocolId, options) => {
            captured.push(options);
            throw new PeerUnresponsiveError(Millis(1000));
        };

        const interactionServer = new InteractionServer(node, node.env.get(SessionManager));

        try {
            await expect(
                interactionServer.establishFormerSubscription(
                    {
                        subscriptionId: 1,
                        peerAddress: session.peerAddress,
                        isFabricFiltered: false,
                        minIntervalFloor: Seconds(0),
                        maxIntervalCeiling: Seconds(60),
                        maxInterval: Seconds(60),
                        sendInterval: Seconds(30),
                    },
                    session,
                ),
            ).to.be.rejectedWith(PeerUnresponsiveError);
        } finally {
            exchangeManager.initiateExchangeForSession = initiateExchangeForSession;
        }

        expect(captured).has.length(1);
        expect(captured[0]?.suppressPeerLoss).is.true;

        await MockTime.resolve(node.close());
    });
});
