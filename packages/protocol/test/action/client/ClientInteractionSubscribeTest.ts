/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClientInteraction } from "#action/client/ClientInteraction.js";
import { PeerSubscription } from "#action/client/subscription/PeerSubscription.js";
import type { Read } from "#action/request/Read.js";
import { Subscribe } from "#action/request/Subscribe.js";
import type { Message } from "#codec/MessageCodec.js";
import { MessageType } from "#interaction/InteractionMessenger.js";
import { PeerAddress } from "#peer/PeerAddress.js";
import type { ExchangeManager } from "#protocol/ExchangeManager.js";
import { ExchangeProvider, type NewExchangeOptions } from "#protocol/ExchangeProvider.js";
import type { ExchangeReceiveOptions, ExchangeSendOptions, MessageExchange } from "#protocol/MessageExchange.js";
import {
    AbortedError,
    type Bytes,
    ChannelType,
    ClosedError,
    createPromise,
    DataReadQueue,
    type Duration,
    Environment,
    Seconds,
} from "@matter/general";
import { FieldModel, Matter, MatterModel, Specification } from "@matter/model";
import {
    AttributeId,
    ClusterId,
    EndpointNumber,
    EventNumber,
    FabricIndex,
    NodeId,
    Status,
    TlvDataReport,
    TlvStatusResponse,
    TlvSubscribeResponse,
    TlvUInt32,
    type TypeFromSchema,
} from "@matter/types";
import { createDummyMessageExchange } from "../../interaction/interaction-utils.js";

/** A peer that accepts a subscribe request and then sends nothing until the receiving side gives up. */
class SilentPeerExchangeProvider extends ExchangeProvider {
    readonly channelType = ChannelType.UDP;
    readonly peerAddress = PeerAddress({ fabricIndex: FabricIndex(1), nodeId: NodeId(1) });
    readonly maxPathsPerInvoke = 10;

    #requestSent = createPromise<void>();
    exchangeClosed = false;

    get requestSent() {
        return this.#requestSent.promise;
    }

    constructor() {
        super(undefined as unknown as ExchangeManager);
    }

    maximumPeerResponseTime(): Duration {
        return Seconds(30);
    }

    async initiateExchange(): Promise<MessageExchange> {
        const exchange = await createDummyMessageExchange();
        exchange.send = async (messageType: number) => {
            if (messageType === MessageType.SubscribeRequest) {
                this.#requestSent.resolver();
            }
        };
        exchange.nextMessage = (options?: ExchangeReceiveOptions) =>
            new Promise((_, reject) => {
                const abort = options?.abort;
                if (abort?.aborted) {
                    reject(new AbortedError());
                    return;
                }
                abort?.addEventListener("abort", () => reject(new AbortedError()), { once: true });
            });
        exchange.close = async () => {
            this.exchangeClosed = true;
        };
        return exchange;
    }
}

/** One exchange of {@link ScriptedPeerExchangeProvider}: the test delivers its messages and decides when it closes. */
class ScriptedExchange {
    readonly #messages = new DataReadQueue<Message>();
    readonly #requestSent = createPromise<void>();
    readonly #closeReleased = createPromise<void>();
    readonly #closeCalled = createPromise<void>();
    readonly #closed = createPromise<void>();
    #holdClose = false;
    #failClose = false;
    readonly sent = new Array<{ messageType: number; payload: Bytes; options?: ExchangeSendOptions }>();

    get requestSent() {
        return this.#requestSent.promise;
    }

    get closeCalled() {
        return this.#closeCalled.promise;
    }

    get closed() {
        return this.#closed.promise;
    }

    deliver(message: Message) {
        this.#messages.write(message);
    }

    holdClose() {
        this.#holdClose = true;
    }

    failClose() {
        this.#failClose = true;
    }

    releaseClose() {
        this.#closeReleased.resolver();
    }

    async create() {
        const exchange = await createDummyMessageExchange();
        exchange.send = async (messageType: number, payload: Bytes, options?: ExchangeSendOptions) => {
            this.sent.push({ messageType, payload, options });
            if (messageType === MessageType.SubscribeRequest) {
                this.#requestSent.resolver();
            }
        };
        exchange.nextMessage = (options?: ExchangeReceiveOptions) => this.#messages.read(options?.abort);
        exchange.close = async () => {
            this.#closeCalled.resolver();
            if (this.#holdClose) {
                await this.#closeReleased.promise;
            }
            this.#closed.resolver();
            if (this.#failClose) {
                throw new ClosedError("Exchange close failed");
            }
        };
        return exchange;
    }
}

class ScriptedPeerExchangeProvider extends ExchangeProvider {
    readonly channelType = ChannelType.UDP;
    readonly peerAddress = PeerAddress({ fabricIndex: FabricIndex(1), nodeId: NodeId(1) });
    readonly maxPathsPerInvoke = 10;
    #opened = new DataReadQueue<ScriptedExchange>();

    constructor() {
        super(undefined as unknown as ExchangeManager);
    }

    maximumPeerResponseTime(): Duration {
        return Seconds(30);
    }

    /** The next exchange the client opens. */
    nextExchange() {
        return this.#opened.read();
    }

    async initiateExchange(): Promise<MessageExchange> {
        const scripted = new ScriptedExchange();
        this.#opened.write(scripted);
        return scripted.create();
    }
}

function primingReport(attributeReports?: TypeFromSchema<typeof TlvDataReport>["attributeReports"]): Message {
    return {
        packetHeader: {},
        payloadHeader: { messageType: MessageType.ReportData },
        payload: TlvDataReport.encode({
            interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
            subscriptionId: 1,
            suppressResponse: false,
            attributeReports,
        }),
    } as Message;
}

function subscribeResponse(): Message {
    return {
        packetHeader: {},
        payloadHeader: { messageType: MessageType.SubscribeResponse },
        payload: TlvSubscribeResponse.encode({
            interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
            subscriptionId: 1,
            maxInterval: 60,
        }),
    } as Message;
}

/** Subscribes with a script that confirms the subscription; reports whether an unacknowledged final status ends it. */
async function closesOnUnacknowledgedFinalStatus(options: Read.Options) {
    const provider = new ScriptedPeerExchangeProvider();
    const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });
    const subscribing = client.subscribe(Subscribe(options));
    const exchange = await provider.nextExchange();
    await exchange.requestSent;
    exchange.deliver(primingReport());
    exchange.deliver(subscribeResponse());
    const subscription = await subscribing;
    if (!(subscription instanceof PeerSubscription)) {
        expect.fail("Expected a peer subscription");
    }

    subscription.reportInterrupted(subscription.nextReportNumber(), "final-unacknowledged");
    const { isClosed } = subscription;
    await client.close();
    return isClosed;
}

const ON_OFF = { endpointId: EndpointNumber(1), clusterId: ClusterId(6) };

describe("ClientInteraction subscribe", () => {
    it("rejects an aborted subscribe at once and stops waiting for the peer's report on close", async () => {
        const provider = new SilentPeerExchangeProvider();
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });
        const abort = new AbortController();

        const subscribing = client.subscribe({ ...Subscribe({ attributes: [{}] }), abort: abort.signal });
        await provider.requestSent;
        abort.abort();

        await expect(subscribing).rejectedWith(AbortedError);
        expect(provider.exchangeClosed).false;

        await client.close();
        expect(provider.exchangeClosed).true;
    });

    it("waits on close for an attempt that reuses the request of an abandoned subscribe", async () => {
        const provider = new ScriptedPeerExchangeProvider();
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });
        const request = Subscribe({ attributes: [{}], keepSubscriptions: true });

        const cancel = new AbortController();
        const abandoned = client.subscribe(request, { abort: cancel.signal });
        const first = await provider.nextExchange();
        await first.requestSent;
        cancel.abort();
        await expect(abandoned).rejectedWith(AbortedError);

        const retried = client.subscribe(request).then(
            () => undefined,
            (error: unknown) => error,
        );
        const second = await provider.nextExchange();
        await second.requestSent;

        // The peer confirms the abandoned subscription, which ends its termination
        first.deliver(subscribeResponse());
        await first.closed;

        second.holdClose();
        let closed = false;
        const closing = client.close().then(() => (closed = true));
        await second.closeCalled;
        await expect(Promise.race([closing, Promise.resolve("pending")])).eventually.equals("pending");
        expect(closed).false;

        second.releaseClose();
        await closing;
        expect(await retried).instanceOf(AbortedError);
    });

    it("still ends on close when closing the exchange of an abandoned subscribe fails", async () => {
        const provider = new ScriptedPeerExchangeProvider();
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });
        const cancel = new AbortController();

        const abandoned = client.subscribe({ ...Subscribe({ attributes: [{}] }), abort: cancel.signal });
        const exchange = await provider.nextExchange();
        await exchange.requestSent;
        exchange.failClose();
        cancel.abort();
        await expect(abandoned).rejectedWith(AbortedError);

        exchange.deliver(subscribeResponse());
        await exchange.closed;

        await client.close();
    });

    it("answers a report it still owes once, without retransmission, when closed while processing it", async () => {
        const provider = new ScriptedPeerExchangeProvider();
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });
        const processing = createPromise<void>();
        const proceed = createPromise<void>();

        const subscribing = client
            .subscribe({
                ...Subscribe({ attributes: [{}] }),
                updated: async chunks => {
                    for await (const _chunk of chunks) {
                        processing.resolver();
                        await proceed.promise;
                    }
                },
            })
            .then(
                () => undefined,
                (error: unknown) => error,
            );
        const exchange = await provider.nextExchange();
        await exchange.requestSent;
        exchange.deliver(primingReport());
        await processing.promise;

        const closing = client.close();
        proceed.resolver();
        await closing;

        expect(await subscribing).instanceOf(Error);
        const statuses = exchange.sent.filter(({ messageType }) => messageType === MessageType.StatusResponse);
        expect(statuses.map(({ payload }) => TlvStatusResponse.decode(payload).status)).deep.equals([
            Status.InvalidSubscription,
        ]);
        expect(statuses[0].options?.abort).undefined;
        expect(statuses[0].options?.ackWaitAbort?.aborted).true;
    });

    it("waits on close for a BDX exchange still being created", async () => {
        const provider = new ScriptedPeerExchangeProvider();
        const creating = createPromise<void>();
        const created = createPromise<void>();
        const initiateExchange = provider.initiateExchange.bind(provider);
        provider.initiateExchange = async () => {
            creating.resolver();
            await created.promise;
            return initiateExchange();
        };
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });

        const bdx = client.initBdx({}).then(
            () => undefined,
            (error: unknown) => error,
        );
        await creating.promise;
        let closed = false;
        const closing = client.close().then(() => (closed = true));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(closed).false;

        created.resolver();
        await closing;
        expect(await bdx).instanceOf(Error);
        const exchange = await provider.nextExchange();
        await exchange.closed;
    });

    it("does not wait on close for a BDX exchange whose creation failed", async () => {
        const provider = new ScriptedPeerExchangeProvider();
        provider.initiateExchange = async () => {
            throw new ClosedError("No connection");
        };
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });

        await expect(client.initBdx({})).rejectedWith(ClosedError);

        const closed = await Promise.race([client.close().then(() => "closed"), new Promise(r => setTimeout(r, 10))]);
        expect(closed).equals("closed");
    });

    it("aborts the creation of a BDX exchange on close", async () => {
        const provider = new ScriptedPeerExchangeProvider();
        provider.initiateExchange = (options?: NewExchangeOptions) =>
            new Promise((_, reject) => {
                options?.abort?.addEventListener("abort", () => reject(new AbortedError()), { once: true });
            });
        const client = new ClientInteraction({ environment: Environment.default, exchangeProvider: provider });

        const bdx = client.initBdx({}).then(
            () => undefined,
            (error: unknown) => error,
        );
        await client.close();

        expect(await bdx).instanceOf(AbortedError);
    });

    describe("model", () => {
        const onOff = Matter.clusters(ON_OFF.clusterId)!.clone();
        onOff.featureMap.children.push(new FieldModel({ name: "VF", title: "VendorFeature", constraint: "20" }));
        const vendorModel = Matter.withClusters(onOff);

        /** The FeatureMap a priming report with the vendor feature decodes to. */
        async function primedFeatureMap(environment: Environment, matter?: MatterModel) {
            const provider = new ScriptedPeerExchangeProvider();
            const client = new ClientInteraction({ environment, exchangeProvider: provider, matter });
            const values = new Array<unknown>();
            const subscribing = client.subscribe({
                ...Subscribe({ attributes: [ON_OFF] }),
                updated: async chunks => {
                    for await (const chunk of chunks) {
                        for await (const report of chunk) {
                            if (report.kind === "attr-value") {
                                values.push(report.value);
                            }
                        }
                    }
                },
            });
            const exchange = await provider.nextExchange();
            await exchange.requestSent;
            const path = { ...ON_OFF, attributeId: AttributeId(0xfffc) };
            exchange.deliver(
                primingReport([{ attributeData: { path, dataVersion: 1, data: TlvUInt32.encodeTlv(1 << 20) } }]),
            );
            exchange.deliver(subscribeResponse());
            await subscribing;
            await client.close();
            expect(values).length(1);
            return values[0];
        }

        it("decodes the priming report", async () => {
            expect(await primedFeatureMap(Environment.default, vendorModel)).deep.include({ vendorFeature: true });
        });

        it("is not taken from the environment", async () => {
            const environment = new Environment("vendor model", Environment.default);
            environment.set(MatterModel, vendorModel);

            expect(await primedFeatureMap(environment)).not.property("vendorFeature");
        });
    });

    describe("compact priming", () => {
        it("counts a subscription of single attributes as compact", async () => {
            expect(
                await closesOnUnacknowledgedFinalStatus({ attributes: [{ ...ON_OFF, attributeId: AttributeId(0) }] }),
            ).true;
        });

        it("counts a subscription of all attributes of a cluster as not compact", async () => {
            expect(await closesOnUnacknowledgedFinalStatus({ attributes: [ON_OFF] })).false;
        });

        it("counts a wildcard subscription without DataVersionFilters as not compact", async () => {
            expect(await closesOnUnacknowledgedFinalStatus({ attributes: [{}] })).false;
        });

        it("counts a wildcard subscription whose DataVersionFilters all fit as compact", async () => {
            const versionFilters = [{ path: ON_OFF, dataVersion: 1 }];
            expect(await closesOnUnacknowledgedFinalStatus({ attributes: [{}], versionFilters })).true;
        });

        it("counts a wildcard subscription whose DataVersionFilters do not all fit as not compact", async () => {
            const versionFilters = Array.from({ length: 200 }, (_, i) => ({
                path: { endpointId: EndpointNumber(i), clusterId: ClusterId(6) },
                dataVersion: 2 ** 32 - 1,
            }));
            expect(await closesOnUnacknowledgedFinalStatus({ attributes: [{}], versionFilters })).false;
        });

        it("counts a subscription of events without an event filter as not compact", async () => {
            expect(await closesOnUnacknowledgedFinalStatus({ events: [{}] })).false;
        });

        it("counts a subscription of events with an event filter as compact", async () => {
            const eventFilters = [{ eventMin: EventNumber(5) }];
            expect(await closesOnUnacknowledgedFinalStatus({ events: [{}], eventFilters })).true;
        });
    });
});
