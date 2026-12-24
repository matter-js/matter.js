/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClientInteraction } from "#action/client/ClientInteraction.js";
import { Invoke } from "#action/request/Invoke.js";
import { MalformedRequestError } from "#action/request/MalformedRequestError.js";
import { Read } from "#action/request/Read.js";
import { Write } from "#action/request/Write.js";
import type { InvokeResult } from "#action/response/InvokeResult.js";
import { ResultStatus } from "#action/response/ResultStatus.js";
import { MessageType } from "#interaction/InteractionMessenger.js";
import type { ExchangeManager } from "#protocol/ExchangeManager.js";
import { ExchangeProvider } from "#protocol/ExchangeProvider.js";
import type { ExchangeReceiveOptions, MessageExchange } from "#protocol/MessageExchange.js";
import {
    AbortedError,
    ChannelType,
    ClosedError,
    createPromise,
    type Duration,
    Environment,
    InternalError,
    Seconds,
} from "@matter/general";
import { Specification } from "@matter/model";
import {
    AttributeId,
    ClusterId,
    CommandId,
    EndpointNumber,
    type InvokeRequest,
    type InvokeResponse,
    ReceivedStatusResponse,
    ReceivedStatusResponseError,
    Status,
    StatusResponse,
    TlvInvokeRequest,
    TlvInvokeResponse,
    TlvStatusResponse,
    TlvUInt8,
    TlvWriteRequest,
    TlvWriteResponse,
    type WriteRequest,
} from "@matter/types";
import { OnOff } from "@matter/types/clusters/on-off";
import { WebRtcTransportProvider } from "@matter/types/clusters/web-rtc-transport-provider";
import { createDummyMessageExchange } from "../../interaction/interaction-utils.js";

const ON_OFF_CLUSTER_ID = ClusterId(0x6);
const ON_COMMAND_ID = 1;
const OFF_COMMAND_ID = 0;

class FakeExchangeProvider extends ExchangeProvider {
    constructor(private readonly exchange: MessageExchange) {
        super(undefined as unknown as ExchangeManager);
    }

    readonly channelType = ChannelType.UDP;
    readonly peerAddress = undefined;
    readonly maxPathsPerInvoke = 10;

    maximumPeerResponseTime(): Duration {
        return Seconds(30);
    }

    async initiateExchange(): Promise<MessageExchange> {
        return this.exchange;
    }
}

async function invokeWithCraftedResponse(
    request: ReturnType<typeof Invoke>,
    invokeResponses: InvokeResponse["invokeResponses"],
) {
    const exchange = await createDummyMessageExchange(false, false, messageType => {
        if (messageType === MessageType.InvokeRequest) {
            return {
                messageType: MessageType.InvokeResponse,
                payload: TlvInvokeResponse.encode({
                    suppressResponse: false,
                    invokeResponses,
                    interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                }),
            };
        }
    });

    const client = new ClientInteraction({
        environment: Environment.default,
        exchangeProvider: new FakeExchangeProvider(exchange),
    });

    const entries = new Array<InvokeResult.Data>();
    try {
        for await (const chunk of client.invoke(request)) {
            entries.push(...chunk);
        }
    } finally {
        await client.close();
    }
    return entries;
}

const twoOnOffCommands = () =>
    Invoke(
        Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "on", commandRef: 1 }),
        Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off", commandRef: 2 }),
    );

const successStatus = (commandId: number, commandRef: number): InvokeResponse["invokeResponses"][number] => ({
    status: {
        commandPath: { endpointId: EndpointNumber(1), clusterId: ON_OFF_CLUSTER_ID, commandId: CommandId(commandId) },
        status: { status: Status.Success },
        commandRef,
    },
});

const commandData = (commandId: number, commandRef: number): InvokeResponse["invokeResponses"][number] => ({
    command: {
        commandPath: { endpointId: EndpointNumber(1), clusterId: ON_OFF_CLUSTER_ID, commandId: CommandId(commandId) },
        commandRef,
    },
});

describe("ClientInteraction invoke response reconciliation", () => {
    it("synthesizes NO_COMMAND_RESPONSE for a request command that received no response", async () => {
        const entries = await invokeWithCraftedResponse(twoOnOffCommands(), [successStatus(ON_COMMAND_ID, 1)]);

        expect(entries).deep.equals([
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: ON_COMMAND_ID },
                commandRef: 1,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                commandRef: 2,
                status: Status.NoCommandResponse,
                clusterStatus: undefined,
            },
        ]);
    });

    it("does not synthesize NO_COMMAND_RESPONSE for an unanswered wildcard command (no concrete path)", async () => {
        const request = Invoke(Invoke.WildcardCommandRequest({ cluster: OnOff, command: "on", commandRef: 1 }));

        const entries = await invokeWithCraftedResponse(request, []);

        expect(entries).deep.equals([]);
    });

    it("discards a stray CommandDataIB that matches no sent command instead of throwing", async () => {
        const entries = await invokeWithCraftedResponse(twoOnOffCommands(), [
            successStatus(ON_COMMAND_ID, 1),
            successStatus(OFF_COMMAND_ID, 2),
            commandData(ON_COMMAND_ID, 99),
        ]);

        expect(entries).deep.equals([
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: ON_COMMAND_ID },
                commandRef: 1,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                commandRef: 2,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
        ]);
    });

    it("passes a stray CommandStatusIB up to the caller (spec submits all status entries)", async () => {
        const entries = await invokeWithCraftedResponse(twoOnOffCommands(), [
            successStatus(ON_COMMAND_ID, 1),
            successStatus(OFF_COMMAND_ID, 2),
            successStatus(ON_COMMAND_ID, 99),
        ]);

        expect(entries).deep.equals([
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: ON_COMMAND_ID },
                commandRef: 1,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                commandRef: 2,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: ON_COMMAND_ID },
                commandRef: 99,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
        ]);
    });
});

/**
 * Emulates a device that does not echo commandRef in responses (pre-Matter-1.4 servers ignore the
 * field entirely).  Responds to each received command with a ref-less Success status and records
 * every InvokeRequest as sent on the wire.
 */
class RefLessDeviceExchangeProvider extends ExchangeProvider {
    constructor(
        readonly maxPathsPerInvoke: number,
        private readonly sentRequests: InvokeRequest[],
    ) {
        super(undefined as unknown as ExchangeManager);
    }

    readonly channelType = ChannelType.UDP;
    readonly peerAddress = undefined;

    maximumPeerResponseTime(): Duration {
        return Seconds(30);
    }

    async initiateExchange(): Promise<MessageExchange> {
        return createDummyMessageExchange(false, false, (messageType, payload) => {
            if (messageType === MessageType.InvokeRequest) {
                const request = TlvInvokeRequest.decode(payload);
                this.sentRequests.push(request);
                return {
                    messageType: MessageType.InvokeResponse,
                    payload: TlvInvokeResponse.encode({
                        suppressResponse: false,
                        invokeResponses: request.invokeRequests.map(({ commandPath }) => ({
                            status: { commandPath, status: { status: Status.Success } },
                        })),
                        interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    }),
                };
            }
        });
    }
}

/** Emulates a device that answers each Write Request with a success status per path. */
class WriteDeviceExchangeProvider extends ExchangeProvider {
    readonly maxPathsPerInvoke = 1;
    readonly channelType = ChannelType.UDP;
    readonly peerAddress = undefined;

    constructor(private readonly sentRequests: WriteRequest[]) {
        super(undefined as unknown as ExchangeManager);
    }

    maximumPeerResponseTime(): Duration {
        return Seconds(30);
    }

    async initiateExchange(): Promise<MessageExchange> {
        return createDummyMessageExchange(false, false, (messageType, payload) => {
            if (messageType === MessageType.WriteRequest) {
                const request = TlvWriteRequest.decode(payload);
                this.sentRequests.push(request);
                return {
                    messageType: MessageType.WriteResponse,
                    payload: TlvWriteResponse.encode({
                        writeResponses: request.writeRequests.map(({ path }) => ({
                            path,
                            status: { status: Status.Success },
                        })),
                        interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    }),
                };
            }
        });
    }
}

/**
 * Emulates a device that receives commands but never responds.  {@link sendObserved} resolves once
 * the request left the client; the exchange then blocks in nextMessage until aborted.
 */
class HangingDeviceExchangeProvider extends ExchangeProvider {
    readonly maxPathsPerInvoke = 10;
    readonly channelType = ChannelType.UDP;
    readonly peerAddress = undefined;

    #sendObserved = createPromise<void>();
    #receiveAborted = false;

    get sendObserved() {
        return this.#sendObserved.promise;
    }

    /** Whether the exchange stopped waiting for the peer, rather than only the caller giving up. */
    get receiveAborted() {
        return this.#receiveAborted;
    }

    constructor() {
        super(undefined as unknown as ExchangeManager);
    }

    maximumPeerResponseTime(): Duration {
        return Seconds(30);
    }

    async initiateExchange(): Promise<MessageExchange> {
        const exchange = await createDummyMessageExchange();
        exchange.send = async () => {
            this.#sendObserved.resolver();
        };
        exchange.nextMessage = (options?: ExchangeReceiveOptions) =>
            new Promise((_, reject) => {
                const abort = options?.abort;
                if (abort?.aborted) {
                    this.#receiveAborted = true;
                    reject(new AbortedError());
                    return;
                }
                abort?.addEventListener(
                    "abort",
                    () => {
                        this.#receiveAborted = true;
                        reject(new AbortedError());
                    },
                    { once: true },
                );
            });
        return exchange;
    }
}

describe("ClientInteraction invoke commandRef wire handling", () => {
    before(MockTime.enable);

    it("sends a single-command invoke without commandRef and matches the ref-less response", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        const request = Invoke(
            Invoke.ConcreteCommandRequest({
                endpoint: EndpointNumber(1),
                cluster: OnOff,
                command: "off",
                commandRef: 5,
            }),
        );
        request.batchDuration = false;

        const entries = new Array<InvokeResult.Data>();
        try {
            for await (const chunk of client.invoke(request)) {
                entries.push(...chunk);
            }
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(1);
        expect(sentRequests[0].invokeRequests[0].commandRef).equals(undefined);
        expect(entries).deep.equals([
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                commandRef: 5,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
        ]);
    });

    it("splits a multi-command invoke for a maxPathsPerInvoke=1 peer into ref-less single invokes", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(1, sentRequests),
        });

        const entries = new Array<InvokeResult.Data>();
        try {
            for await (const chunk of client.invoke(twoOnOffCommands())) {
                entries.push(...chunk);
            }
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(2);
        for (const sent of sentRequests) {
            expect(sent.invokeRequests.length).equals(1);
            expect(sent.invokeRequests[0].commandRef).equals(undefined);
        }
        entries.sort((a, b) => (a.commandRef ?? 0) - (b.commandRef ?? 0));
        expect(entries).deep.equals([
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: ON_COMMAND_ID },
                commandRef: 1,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
            {
                kind: "cmd-status",
                path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                commandRef: 2,
                status: Status.Success,
                clusterStatus: undefined,
                received: true,
            },
        ]);
    });

    it("refuses to split an invoke for a provider reporting no usable path limit", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(0, sentRequests),
        });

        try {
            await expect(
                (async () => {
                    for await (const _chunk of client.invoke(twoOnOffCommands()));
                })(),
            ).rejectedWith(InternalError);
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(0);
    });

    it("aborts an in-flight batch on close instead of awaiting its response", async () => {
        const provider = new HangingDeviceExchangeProvider();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: provider,
        });

        const invokePromise = (async () => {
            for await (const _chunk of client.invoke(
                Invoke(Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" })),
            ));
        })();
        const rejection = expect(invokePromise).rejectedWith(AbortedError);

        // Race so a premature invoke rejection surfaces instead of hanging the send wait
        await MockTime.resolve(Promise.race([provider.sendObserved, invokePromise]));
        await MockTime.resolve(client.close());
        await rejection;
    });

    it("abandons an in-flight command when the caller's own request signal aborts", async () => {
        const provider = new HangingDeviceExchangeProvider();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: provider,
        });

        const controller = new AbortController();
        const request = Invoke(
            Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" }),
        );
        request.abort = controller.signal;

        const invokePromise = (async () => {
            for await (const _chunk of client.invoke(request));
        })();
        const rejection = expect(invokePromise).rejectedWith(AbortedError);

        // Race so a premature rejection surfaces instead of hanging the send wait
        await MockTime.resolve(Promise.race([provider.sendObserved, invokePromise]));
        controller.abort();

        try {
            await MockTime.resolve(rejection);
        } finally {
            await client.close();
        }
    });

    it("stops a batch's own exchange once every command in it has been abandoned", async () => {
        const provider = new HangingDeviceExchangeProvider();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: provider,
        });

        const controller = new AbortController();
        const request = Invoke(
            Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" }),
        );
        request.abort = controller.signal;

        const invokePromise = (async () => {
            for await (const _chunk of client.invoke(request));
        })();
        const rejection = expect(invokePromise).rejectedWith(AbortedError);

        await MockTime.resolve(Promise.race([provider.sendObserved, invokePromise]));
        controller.abort();
        await MockTime.resolve(rejection);

        // The exchange the batch sent on is what keeps retransmitting, so abandoning the batch's last
        // live command has to reach it rather than only the caller.
        expect(provider.receiveAborted).equal(true);

        await client.close();
    });

    it("stops a batch whose two commands share one abort signal", async () => {
        const provider = new HangingDeviceExchangeProvider();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: provider,
        });

        const controller = new AbortController();
        const invokeOne = (async () => {
            const request = Invoke(
                Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" }),
            );
            request.abort = controller.signal;
            for await (const _chunk of client.invoke(request));
        })();
        const invokeTwo = (async () => {
            const request = Invoke(
                Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(2), cluster: OnOff, command: "on" }),
            );
            request.abort = controller.signal;
            for await (const _chunk of client.invoke(request));
        })();
        const rejections = Promise.all([
            expect(invokeOne).rejectedWith(AbortedError),
            expect(invokeTwo).rejectedWith(AbortedError),
        ]);

        await MockTime.resolve(Promise.race([provider.sendObserved, invokeOne, invokeTwo]));
        controller.abort();
        await MockTime.resolve(rejections);

        // Both commands are gone, so nothing is left waiting for the peer.
        expect(provider.receiveAborted).equal(true);

        await client.close();
    });

    it("abandons a read whose request signal aborts, not only an invoke", async () => {
        const provider = new HangingDeviceExchangeProvider();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: provider,
        });

        const controller = new AbortController();
        const readPromise = (async () => {
            for await (const _chunk of client.read({
                ...Read({ attributes: [{ endpointId: EndpointNumber(1), clusterId: OnOff.id }] }),
                abort: controller.signal,
            }));
        })();
        const rejection = expect(readPromise).rejectedWith(AbortedError);

        await MockTime.resolve(Promise.race([provider.sendObserved, readPromise]));
        controller.abort();

        try {
            await MockTime.resolve(rejection);
        } finally {
            await client.close();
        }
    });

    it("throws when a request carries an already-aborted signal, before sending anything", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        const controller = new AbortController();
        controller.abort();

        const request = Invoke(
            Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" }),
        );
        request.abort = controller.signal;

        const invokePromise = (async () => {
            for await (const _chunk of client.invoke(request));
        })();

        try {
            await expect(MockTime.resolve(invokePromise)).rejectedWith(AbortedError);
            expect(sentRequests.length).equals(0);
        } finally {
            await client.close();
        }
    });

    it("throws when invoked with an already-aborted session signal", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        const controller = new AbortController();
        controller.abort();

        const invokePromise = (async () => {
            for await (const _chunk of client.invoke(
                Invoke(Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" })),
                { abort: controller.signal },
            ));
        })();

        try {
            await expect(MockTime.resolve(invokePromise)).rejectedWith(AbortedError);
            expect(sentRequests.length).equals(0);
        } finally {
            await client.close();
        }
    });

    it("rejects commands queued behind an in-flight batch with the close reason", async () => {
        const provider = new HangingDeviceExchangeProvider();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: provider,
        });

        // Two identical paths cannot share one invoke message, so they partition into two sequential batches
        const collect = async () => {
            for await (const _chunk of client.invoke(
                Invoke(Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" })),
            ));
        };
        const first = collect();
        const second = collect();
        const firstRejection = expect(first).rejectedWith(AbortedError);
        const secondRejection = expect(second).rejectedWith(ClosedError);

        await MockTime.resolve(Promise.race([provider.sendObserved, first, second]));
        await MockTime.resolve(client.close());
        await firstRejection;
        await secondRejection;
    });

    it("does not mutate the caller's request when inferring largeMessage", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        const request = Invoke({
            commands: [
                Invoke.ConcreteCommandRequest({
                    endpoint: EndpointNumber(2),
                    cluster: WebRtcTransportProvider,
                    command: "provideOffer",
                    fields: {
                        webRtcSessionId: null,
                        sdp: "v=0",
                        streamUsage: 3,
                        originatingEndpointId: 2,
                    },
                }),
            ],
        });

        try {
            for await (const _chunk of client.invoke(request));
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(1);
        expect(request.largeMessage).equals(undefined);
    });

    it("honors suppressResponse for a single command instead of batching it", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        const request = Invoke({
            commands: [Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" })],
            suppressResponse: true,
        });

        const entries = new Array<InvokeResult.Data>();
        try {
            await MockTime.resolve(
                (async () => {
                    for await (const chunk of client.invoke(request)) {
                        entries.push(...chunk);
                    }
                })(),
            );
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(1);
        expect(sentRequests[0].suppressResponse).equals(true);
        expect(entries).deep.equals([]);
    });

    it("invokes concurrent single commands directly and ref-less when peer maxPathsPerInvoke is 1", async () => {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(1, sentRequests),
        });

        const collect = async (endpoint: EndpointNumber) => {
            const request = Invoke(Invoke.ConcreteCommandRequest({ endpoint, cluster: OnOff, command: "off" }));
            const entries = new Array<InvokeResult.Data>();
            for await (const chunk of client.invoke(request)) {
                entries.push(...chunk);
            }
            return entries;
        };

        try {
            const [first, second] = await MockTime.resolve(
                Promise.all([collect(EndpointNumber(1)), collect(EndpointNumber(2))]),
            );

            expect(sentRequests.length).equals(2);
            for (const sent of sentRequests) {
                expect(sent.invokeRequests.length).equals(1);
                expect(sent.invokeRequests[0].commandRef).equals(undefined);
            }
            expect(first).deep.equals([
                {
                    kind: "cmd-status",
                    path: { endpointId: 1, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                    commandRef: undefined,
                    status: Status.Success,
                    clusterStatus: undefined,
                    received: true,
                },
            ]);
            expect(second).deep.equals([
                {
                    kind: "cmd-status",
                    path: { endpointId: 2, clusterId: ON_OFF_CLUSTER_ID, commandId: OFF_COMMAND_ID },
                    commandRef: undefined,
                    status: Status.Success,
                    clusterStatus: undefined,
                    received: true,
                },
            ]);
        } finally {
            await client.close();
        }
    });
});

describe("ClientInteraction invoke DelayReportData", () => {
    before(MockTime.enable);

    const delayReportData = { delayMinMs: 1000, delayJitterWindowMs: 500 };

    const offOnEndpoint1 = () =>
        Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" });

    async function sentInvoke(request: ReturnType<typeof Invoke>) {
        const sentRequests = new Array<InvokeRequest>();
        // A peer that batches, so a request carrying DelayReportData must bypass the batcher
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        try {
            await MockTime.resolve(
                (async () => {
                    for await (const _chunk of client.invoke(request)) {
                        // Only the request on the wire matters
                    }
                })(),
            );
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(1);
        return sentRequests[0];
    }

    describe("with the delay-report-data forward feature", () => {
        MockForwardFeatures.enable("delay-report-data");

        it("sends DelayReportData in its own message", async () => {
            const sent = await sentInvoke(Invoke({ commands: [offOnEndpoint1()], delayReportData }));

            expect(sent.delayReportData).deep.equals(delayReportData);
        });
    });

    describe("while forward Matter features are off", () => {
        before(function () {
            if (Specification.ENABLE_FORWARD_MATTER_FEATURES) this.skip();
        });

        it("refuses a request with DelayReportData before anything is sent", () => {
            expect(() => Invoke({ commands: [offOnEndpoint1()], delayReportData })).throws(MalformedRequestError);
        });

        it("sends no DelayReportData", async () => {
            const sent = await sentInvoke(Invoke({ commands: [offOnEndpoint1()] }));

            expect(sent.delayReportData).undefined;
        });
    });
});

describe("ClientInteraction request flags", () => {
    before(MockTime.enable);

    const offOnEndpoint1 = () =>
        Invoke.ConcreteCommandRequest({ endpoint: EndpointNumber(1), cluster: OnOff, command: "off" });

    async function sentInvoke(request: ReturnType<typeof Invoke>) {
        const sentRequests = new Array<InvokeRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new RefLessDeviceExchangeProvider(10, sentRequests),
        });

        try {
            await MockTime.resolve(
                (async () => {
                    for await (const _chunk of client.invoke(request)) {
                        // Only the request on the wire matters
                    }
                })(),
            );
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(1);
        return sentRequests[0];
    }

    it("leaves false flags out when forced", async () => {
        const sent = await sentInvoke(Invoke({ commands: [offOnEndpoint1()], omitFalseFlags: true }));

        expect(sent.suppressResponse).undefined;
        expect(sent.timedRequest).undefined;
    });

    it("sends false flags without the option", async () => {
        const sent = await sentInvoke(Invoke({ commands: [offOnEndpoint1()] }));

        expect(sent.suppressResponse).equals(false);
        expect(sent.timedRequest).equals(false);
    });

    it("leaves false flags out of a write when forced", async () => {
        const sentRequests = new Array<WriteRequest>();
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new WriteDeviceExchangeProvider(sentRequests),
        });
        const write = Write({
            writes: [
                {
                    path: { endpointId: EndpointNumber(1), clusterId: ClusterId(6), attributeId: AttributeId(0x4003) },
                    data: TlvUInt8.encodeTlv(1),
                },
            ],
            suppressResponse: false,
            omitFalseFlags: true,
        });

        try {
            await MockTime.resolve(client.write(write));
        } finally {
            await client.close();
        }

        expect(sentRequests.length).equals(1);
        expect(sentRequests[0].suppressResponse).undefined;
        expect(sentRequests[0].timedRequest).undefined;
    });
});

// Characterization test: InteractionModelRevision is optional in a received InvokeResponse
describe("ClientInteraction invoke response without InteractionModelRevision", () => {
    it("accepts the response", async () => {
        const exchange = await createDummyMessageExchange(false, false, messageType => {
            if (messageType === MessageType.InvokeRequest) {
                return {
                    messageType: MessageType.InvokeResponse,
                    payload: TlvInvokeResponse.encode({
                        suppressResponse: false,
                        invokeResponses: [successStatus(ON_COMMAND_ID, 1)],
                    }),
                };
            }
        });
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new FakeExchangeProvider(exchange),
        });

        const entries = new Array<InvokeResult.Data>();
        try {
            for await (const chunk of client.invoke(twoOnOffCommands())) {
                entries.push(...chunk);
            }
        } finally {
            await client.close();
        }

        expect(entries[0]).deep.include({ kind: "cmd-status", commandRef: 1, status: Status.Success });
    });
});

describe("ClientInteraction invoke status origin", () => {
    it("turns a status the peer sent into a received error", async () => {
        const entries = await invokeWithCraftedResponse(twoOnOffCommands(), [
            {
                status: {
                    commandPath: {
                        endpointId: EndpointNumber(1),
                        clusterId: ON_OFF_CLUSTER_ID,
                        commandId: CommandId(ON_COMMAND_ID),
                    },
                    status: { status: Status.Failure },
                    commandRef: 1,
                },
            },
        ]);

        const error = ResultStatus.errorOf(entryFor(entries, 1));
        expect(error).instanceOf(ReceivedStatusResponse.FailureError);
    });

    it("turns a synthesized NoCommandResponse into a local error", async () => {
        const entries = await invokeWithCraftedResponse(twoOnOffCommands(), [successStatus(ON_COMMAND_ID, 1)]);

        const error = ResultStatus.errorOf(entryFor(entries, 2));
        expect(error).instanceOf(StatusResponse.NoCommandResponseError);
        expect(error).not.instanceOf(ReceivedStatusResponseError);
    });

    it("throws a received error when the peer answers with a StatusResponse message", async () => {
        const exchange = await createDummyMessageExchange(false, false, messageType => {
            if (messageType === MessageType.InvokeRequest) {
                return {
                    messageType: MessageType.StatusResponse,
                    payload: TlvStatusResponse.encode({
                        status: Status.UnsupportedAccess,
                        interactionModelRevision: Specification.INTERACTION_MODEL_REVISION,
                    }),
                };
            }
        });
        const client = new ClientInteraction({
            environment: Environment.default,
            exchangeProvider: new FakeExchangeProvider(exchange),
        });

        try {
            await expect(
                (async () => {
                    for await (const _chunk of client.invoke(twoOnOffCommands()));
                })(),
            ).rejectedWith(ReceivedStatusResponse.UnsupportedAccessError);
        } finally {
            await client.close();
        }
    });
});

function entryFor(entries: InvokeResult.Data[], commandRef: number) {
    const entry = entries.find(entry => entry.commandRef === commandRef);
    if (entry?.kind !== "cmd-status") {
        expect.fail(`no status entry for commandRef ${commandRef}`);
    }
    return entry;
}
