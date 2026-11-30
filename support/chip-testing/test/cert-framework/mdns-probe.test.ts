/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    AAAARecord,
    AbortedError,
    DnsMessageType,
    DnsRecord,
    ImplementationError,
    MdnsSocket,
    Millis,
    MockNetwork,
    NetworkError,
    NetworkSimulator,
    PtrRecord,
    Seconds,
    SrvRecord,
    Time,
    TxtRecord,
    UdpMulticastServer,
} from "@matter/general";
import { expect } from "chai";
import { expectMdns } from "../../src/cert/mdns-check.js";
import {
    commissionableTarget,
    MdnsProbeOptions,
    MdnsProbeTarget,
    operationalTarget,
    probeMdns,
} from "../../src/cert/mdns-probe.js";

const DEVICE_MAC = "00:11:22:33:44:55";
const CHECK_MAC = "AA:BB:CC:DD:EE:FF";
const OTHER_MAC = "12:34:56:78:9A:BC";
const HOSTNAME = "0011223344550000.local";
const TTL = Seconds(120);
const OPERATIONAL = "7B3105DAA3B83C21-0000000000000001._matter._tcp.local";
const OTHER_OPERATIONAL = "7B3105DAA3B83C21-0000000000000002._matter._tcp.local";
const DISCRIMINATOR = 3840;
const COMMISSIONABLE_ID = "245375FD9D5602FE";
const COMMISSIONABLE = `${COMMISSIONABLE_ID}._matterc._udp.local`;
const SUBTYPE = `_L${DISCRIMINATOR}._sub._matterc._udp.local`;

function operationalRecords(qname: string, ttl = TTL): DnsRecord[] {
    return [
        SrvRecord(qname, { priority: 0, weight: 0, port: 5540, target: HOSTNAME }, ttl),
        AAAARecord(HOSTNAME, "abcd::1", ttl),
    ];
}

/**
 * A device that answers queries for the names its records carry while {@link answering} is set, in the answer section.
 * With {@link rateLimited} it answers 20 ms after a query and drops an answer within a second of its last multicast, as
 * RFC 6762 §6 allows. A query arrives once per address family; the device answers its first copy only. Times are on
 * the monotonic clock.
 */
class Device {
    answering = true;
    rateLimited = false;
    /** When set, only the records this returns for a query's time are sent, or none for undefined. */
    respond?: (at: number) => DnsRecord[] | undefined;
    readonly queries = new Array<{ at: number; message: MdnsSocket.Message }>();
    answers = 0;
    #lastMulticastAt?: number;
    #lastQueryAt?: number;

    constructor(
        readonly socket: MdnsSocket,
        readonly records: DnsRecord[],
    ) {
        const names = new Set(records.map(record => record.name.toLowerCase()));
        socket.receipt.on(async message => {
            if (!DnsMessageType.isQuery(message.messageType)) {
                return;
            }
            if (!message.queries.some(query => names.has(query.name.toLowerCase()))) {
                return;
            }
            const firstCopy = this.#lastQueryAt === undefined || Time.nowUs - this.#lastQueryAt > 50;
            this.#lastQueryAt = Time.nowUs;
            if (!firstCopy) {
                return;
            }
            this.queries.push({ at: Time.nowUs, message });
            if (this.respond !== undefined) {
                const records = this.respond(Time.nowUs);
                if (records !== undefined) {
                    await this.announce(records);
                }
                return;
            }
            if (!this.answering) {
                return;
            }
            if (this.rateLimited) {
                await Time.sleep("rate-limited answer delay", Millis(20));
                if (this.#lastMulticastAt !== undefined && Time.nowUs - this.#lastMulticastAt < Seconds(1)) {
                    return;
                }
            }
            await this.announce();
        });
    }

    announce(records = this.records) {
        this.answers++;
        this.#lastMulticastAt = Time.nowUs;
        return this.socket.send({ messageType: DnsMessageType.Response, answers: records });
    }

    goodbye(records = this.records) {
        return this.socket.send({
            messageType: DnsMessageType.Response,
            answers: records.map(record => ({ ...record, ttl: Seconds(0) })),
        });
    }
}

/** A socket whose sends never leave the host: they reject as when no address family of the interface could send. */
class UnreachableSocket extends MdnsSocket {
    override async send(): Promise<UdpMulticastServer.Reach | undefined> {
        throw new NetworkError("no family of the interface could send");
    }
}

class Site {
    readonly #simulator = new NetworkSimulator();
    readonly #sockets = new Array<MdnsSocket>();

    async socket(mac = CHECK_MAC, ip = "abcd::2") {
        const socket = await MdnsSocket.create(new MockNetwork(this.#simulator, mac, ["10.10.10.2", ip]));
        this.#sockets.push(socket);
        return socket;
    }

    async device(records: DnsRecord[]) {
        return new Device(await this.socket(DEVICE_MAC, "abcd::1"), records);
    }

    async unreachableSocket() {
        const server = await UdpMulticastServer.create({
            network: new MockNetwork(this.#simulator, CHECK_MAC, ["10.10.10.2", "abcd::2"]),
            listeningPort: MdnsSocket.BROADCAST_PORT,
            broadcastAddressIpv4: MdnsSocket.BROADCAST_IPV4,
            broadcastAddressIpv6: MdnsSocket.BROADCAST_IPV6,
        });
        const socket = new UnreachableSocket(server);
        this.#sockets.push(socket);
        return socket;
    }

    async [Symbol.asyncDispose]() {
        for (const socket of this.#sockets) {
            await socket.close();
        }
    }
}

/** Lets the simulated network deliver what was sent. */
function deliver() {
    return MockTime.advance(10);
}

/** Runs `action` once `delay` ms of virtual time have passed, while the test resolves a running check. */
async function after(delay: number, action: () => unknown) {
    await Time.sleep("test action", Millis(delay));
    await action();
}

function run(socket: MdnsSocket, targets: MdnsProbeTarget[], options: MdnsProbeOptions) {
    return MockTime.resolve(probeMdns(socket, targets, options));
}

function presence(window = Seconds(5)): MdnsProbeOptions {
    return { expectsLive: true, window };
}

function absence(control: string[], window = Seconds(5)): MdnsProbeOptions {
    return { expectsLive: false, window, control };
}

describe("mdns-probe", () => {
    beforeEach(() => MockTime.enable());
    afterEach(() => MockTime.disable());

    const operational = operationalTarget(OPERATIONAL);

    describe("presence", () => {
        it("passes on an answer to a query without known answers, and names it as answered", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();

            const startedAt = Time.nowUs;
            const result = await run(socket, [operational], presence());

            expect(result.matched, result.detail).true;
            expect(result.answered).deep.equal([OPERATIONAL.toLowerCase()]);
            expect(Time.nowUs - startedAt, "settled on the first answer").lessThan(Seconds(2));
            expect(device.queries.length).greaterThan(0);
            for (const { message } of device.queries) {
                expect(message.answers).deep.equal([]);
            }
        });

        it("fails when no answer arrives after the start", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            await device.announce();
            await deliver();
            device.answering = false;

            const result = await run(socket, [operational], presence(Seconds(3)));

            expect(result.matched, result.detail).false;
            expect(result.answered).deep.equal([]);
            expect(result.detail).match(/no answer/);
        });

        it("counts an answer in the additional records of a response", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.respond = () => [];

            const running = run(socket, [operational], presence(Seconds(3)));
            const announcing = after(300, () =>
                device.socket.send({ messageType: DnsMessageType.Response, additionalRecords: device.records }),
            );
            const result = await running;
            await announcing;

            expect(result.matched, result.detail).true;
        });

        it("does not count a record another host lists as a known answer in its query", async () => {
            await using site = new Site();
            const other = await site.socket(OTHER_MAC, "abcd::3");
            const socket = await site.socket();

            const running = run(socket, [operational], presence(Seconds(3)));
            const querying = after(300, () =>
                other.send({
                    messageType: DnsMessageType.Query,
                    queries: [operational.query],
                    answers: operationalRecords(OPERATIONAL),
                }),
            );
            const result = await running;
            await querying;

            expect(result.matched, result.detail).false;
        });

        it("is not filtered away by another owner's relevant names on the socket", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            socket.registerRelevantNames("unrelated owner", ["_unrelated._tcp.local"]);

            const result = await run(socket, [operational], presence(Seconds(3)));

            expect(result.matched, result.detail).true;
        });

        it("needs every target to answer", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();

            const result = await run(socket, [operational, operationalTarget(OTHER_OPERATIONAL)], presence(Seconds(3)));

            expect(result.matched, result.detail).false;
            expect(result.answered).deep.equal([OPERATIONAL.toLowerCase()]);
        });
    });

    describe("absence", () => {
        const control = [OPERATIONAL.toLowerCase()];

        it("passes after 2 unanswered probes", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.answering = false;

            const startedAt = Time.nowUs;
            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/no answer, then 2 unanswered probes/);
            expect(device.queries.length).equal(2);
            expect(Time.nowUs - startedAt, "settled on the second unanswered probe").lessThan(Seconds(4));
        });

        it("fails with one unanswered probe", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.respond = () => (device.queries.length === 1 ? device.records : undefined);

            // Probes at 0, 2 and 4 s; the window ends before the third one's answer is due
            const result = await run(socket, [operational], absence(control, Seconds(4.5)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/then 1 unanswered probes/);
        });

        it("starts counting again after an answer", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            // Answers the second probe only, so the first unanswered probe is followed by an answer
            device.respond = () => (device.queries.length === 2 ? device.records : undefined);

            const result = await run(socket, [operational], absence(control, Seconds(5.5)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/last answer .* then 1 unanswered probes/);
        });

        it("fails when a rate-limited device skips a probe after answering another host", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const other = await site.socket(OTHER_MAC, "abcd::3");
            const socket = await site.socket();
            device.rateLimited = true;

            // The other host's answer goes out 0.5 s before the probe at 2 s, so the device drops that probe's answer
            const running = run(socket, [operational], absence(control));
            const querying = after(1_500, () =>
                other.send({ messageType: DnsMessageType.Query, queries: [operational.query] }),
            );
            const result = await running;
            await querying;

            expect(result.matched, result.detail).false;
            expect(device.queries.length - device.answers, "the probe at 2 s went unanswered").equal(1);
        });

        it("spaces its probes 2 s apart", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.answering = false;

            await run(socket, [operational], absence(control, Seconds(8)));

            expect(device.queries.length).greaterThan(1);
            for (let index = 1; index < device.queries.length; index++) {
                expect(device.queries[index].at - device.queries[index - 1].at).gte(Seconds(2));
            }
        });

        it("fails at once, without probing, for a target the control did not hear", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.answering = false;
            const wrongName = operationalTarget(OTHER_OPERATIONAL);
            const control = await run(socket, [wrongName], presence(Seconds(2)));
            expect(control.matched, "the wrong name does not answer").false;

            const result = await run(socket, [wrongName], absence(control.answered));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/did not answer the presence check/);
            expect(device.queries.length).equal(0);
        });

        it("refuses an absence check without a control", async () => {
            await using site = new Site();
            const socket = await site.socket();

            await expect(probeMdns(socket, [operational], { expectsLive: false, window: Seconds(5) })).rejectedWith(
                ImplementationError,
                /presence check/,
            );
        });

        it("refuses an absence window shorter than two probes need", async () => {
            await using site = new Site();
            const socket = await site.socket();

            await expect(probeMdns(socket, [operational], absence(control, Seconds(3)))).rejectedWith(
                ImplementationError,
                /at least 4s/,
            );
        });

        it("names a goodbye in the detail", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.answering = false;

            const running = run(socket, [operational], absence(control));
            const leaving = after(300, () => device.goodbye());
            const result = await running;
            await leaving;

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/goodbye \d+ms after the start/);
        });

        it("does not decide on a goodbye while the device keeps answering", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();

            const running = run(socket, [operational], absence(control));
            const leaving = after(300, () => device.goodbye());
            const result = await running;
            await leaving;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/goodbye/);
        });

        it("fails when no probe leaves the host", async () => {
            await using site = new Site();
            const socket = await site.unreachableSocket();

            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 probes left the host/);
        });
    });

    describe("commissionable", () => {
        const target = commissionableTarget(DISCRIMINATOR, []);
        const subtypePtr = PtrRecord(SUBTYPE, COMMISSIONABLE, TTL);

        it("counts a subtype PTR answer without additional records", async () => {
            await using site = new Site();
            const device = await site.device([subtypePtr]);
            const socket = await site.socket();

            const result = await run(socket, [target], presence(Seconds(3)));

            expect(result.matched, result.detail).true;
            expect(result.answered).deep.equal([SUBTYPE.toLowerCase()]);
            expect(device.queries[0].message.queries.map(({ name }) => name)).deep.equal([SUBTYPE]);
        });

        it("counts only a PTR that names one of the given instances", async () => {
            await using site = new Site();
            await site.device([subtypePtr, TxtRecord(COMMISSIONABLE, [`D=${DISCRIMINATOR}`], TTL)]);
            const socket = await site.socket();

            const own = await run(
                socket,
                [commissionableTarget(DISCRIMINATOR, [COMMISSIONABLE_ID.toLowerCase()])],
                presence(Seconds(3)),
            );
            const other = await run(
                socket,
                [commissionableTarget(DISCRIMINATOR, ["0000000000000000"])],
                presence(Seconds(3)),
            );

            expect(own.matched, own.detail).true;
            expect(other.matched, other.detail).false;
        });

        it("does not take a control scoped to an instance for an absence check of any instance", async () => {
            await using site = new Site();
            await site.device([subtypePtr]);
            const socket = await site.socket();
            const control = await run(
                socket,
                [commissionableTarget(DISCRIMINATOR, [COMMISSIONABLE_ID])],
                presence(Seconds(3)),
            );
            expect(control.matched, control.detail).true;

            const result = await run(socket, [target], absence(control.answered));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/did not answer the presence check/);
        });

        it("proves a withdrawn subtype", async () => {
            await using site = new Site();
            const device = await site.device([subtypePtr]);
            const socket = await site.socket();
            const control = await run(socket, [target], presence(Seconds(3)));
            device.answering = false;

            const result = await run(socket, [target], absence(control.answered));

            expect(result.matched, result.detail).true;
        });
    });

    it("stops probing and rejects when aborted", async () => {
        await using site = new Site();
        const device = await site.device(operationalRecords(OPERATIONAL));
        const socket = await site.socket();
        device.answering = false;
        const abort = new AbortController();

        const running = probeMdns(socket, [operational], { expectsLive: true, window: Seconds(30), abort });
        const rejected = expect(running).rejectedWith(AbortedError);
        await MockTime.advance(2_500);
        abort.abort(new AbortedError("test aborted the check"));
        await MockTime.resolve(rejected);
        const queries = device.queries.length;
        await MockTime.advance(5_000);

        expect(queries).lessThan(3);
        expect(device.queries.length, "no probe after the abort").equal(queries);
    });

    describe("expectMdns", () => {
        const device = { commissioning: { discriminator: DISCRIMINATOR } };

        it("refuses an operational count that is neither 0 nor the number of names", async () => {
            await expect(
                expectMdns(
                    device,
                    { operationalRecords: 1 },
                    { operationalInstanceName: [OPERATIONAL, OTHER_OPERATIONAL] },
                ),
            ).rejectedWith(ImplementationError, /neither 0 nor 2/);
        });

        it("refuses an absence check without a control", async () => {
            await expect(expectMdns(device, { commissionable: false }, { timeoutMs: 5_000 })).rejectedWith(
                ImplementationError,
                /presence check/,
            );
        });
    });
});
