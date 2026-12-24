/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    AAAARecord,
    AbortedError,
    DnsMessageType,
    type DnsRecord,
    ImplementationError,
    MdnsSocket,
    Millis,
    MockNetwork,
    Network,
    NetworkError,
    NetworkSimulator,
    PtrRecord,
    Seconds,
    SrvRecord,
    Time,
    UdpMulticastServer,
    type UdpSocketOptions,
} from "@matter/general";
import { expect } from "chai";
import { expectMdns } from "../../src/cert/mdns-check.js";
import {
    commissionableTarget,
    MdnsControl,
    type MdnsProbeOptions,
    type MdnsProbeTarget,
    operationalTarget,
    probeMdns,
} from "../../src/cert/mdns-probe.js";

const DEVICE_MAC = "00:11:22:33:44:55";
const SECOND_DEVICE_MAC = "00:11:22:33:44:66";
const CHECK_MAC = "AA:BB:CC:DD:EE:FF";
const OTHER_MAC = "12:34:56:78:9A:BC";
const HOSTNAME = "0011223344550000.local";
const TTL = Seconds(120);
const OPERATIONAL = "7B3105DAA3B83C21-0000000000000001._matter._tcp.local";
const OTHER_OPERATIONAL = "7B3105DAA3B83C21-0000000000000002._matter._tcp.local";
const DISCRIMINATOR = 3840;
const SUBTYPE = `_L${DISCRIMINATOR}._sub._matterc._udp.local`;
const TH_INSTANCE = "245375FD9D5602FE";
const OTHER_INSTANCE = "0000000000000001";
const NEW_INSTANCE = "0000000000000002";

/** The interface every simulated packet arrives on. */
const DEVICE_INTF = "fake0";
/** A second interface the policy socket claims a send left on, although nothing listens there. */
const OTHER_INTF = "eth1";

function operationalRecords(qname: string, ttl = TTL): DnsRecord[] {
    return [
        SrvRecord(qname, { priority: 0, weight: 0, port: 5540, target: HOSTNAME }, ttl),
        AAAARecord(HOSTNAME, "abcd::1", ttl),
    ];
}

function subtypePtr(instance: string) {
    return PtrRecord(SUBTYPE, `${instance}._matterc._udp.local`, TTL);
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
    /** When set, only the records this returns for a query are sent, or none for undefined. */
    respond?: () => DnsRecord[] | undefined;
    readonly queries = new Array<{ at: number; message: MdnsSocket.Message }>();
    answers = 0;
    #lastMulticastAt?: number;
    #lastQueryAt?: number;

    constructor(
        readonly socket: MdnsSocket,
        public records: DnsRecord[],
    ) {
        socket.receipt.on(async message => {
            if (!DnsMessageType.isQuery(message.messageType)) {
                return;
            }
            const names = new Set(this.records.map(record => record.name.toLowerCase()));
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
                const records = this.respond();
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

/** What a {@link PolicySocket} does with a send on one interface. */
type SendPolicy = "send" | "some" | "none" | "reject" | "pretend" | "hang";

/** How long a send with the `hang` policy takes. */
const HANGING_SEND = Seconds(2);

/** A network with the simulator's interface and {@link OTHER_INTF}, where nothing listens. */
class TwoInterfaceNetwork extends MockNetwork {
    override getNetInterfaces() {
        return [{ name: DEVICE_INTF }, { name: OTHER_INTF }];
    }
}

/** `network`, except that listing its interfaces takes `delay` ms of virtual time. */
class SlowListingNetwork extends Network {
    constructor(
        readonly network: Network,
        readonly delay: number,
    ) {
        super();
    }

    override async getNetInterfaces() {
        await Time.sleep("slow interface listing", Millis(this.delay));
        return this.network.getNetInterfaces();
    }

    override getIpMac(netInterface: string) {
        return this.network.getIpMac(netInterface);
    }

    override createUdpSocket(options: UdpSocketOptions) {
        return this.network.createUdpSocket(options);
    }
}

/**
 * A socket whose send on each interface follows `policy(intf, index)`, `index` counting the sends on that interface:
 * `send` sends, `some` sends and reports a failure on one address family, `none` reports no family, `reject` throws,
 * `pretend` reports the send as left without sending, and `hang` does so after {@link HANGING_SEND}.
 */
class PolicySocket extends MdnsSocket {
    readonly #sends = new Map<string, number>();
    readonly #policy: (intf: string, index: number) => SendPolicy;

    constructor(server: UdpMulticastServer, policy: (intf: string, index: number) => SendPolicy) {
        super(server);
        this.#policy = policy;
    }

    override async send(...args: Parameters<MdnsSocket["send"]>): Promise<UdpMulticastServer.Reach | undefined> {
        const [message, intf] = args;
        if (intf === undefined) {
            return super.send(...args);
        }
        const index = this.#sends.get(intf) ?? 0;
        this.#sends.set(intf, index + 1);
        switch (this.#policy(intf, index)) {
            case "send":
                return super.send(message, intf);
            case "some":
                await super.send(message, intf);
                return { kind: "some", failure: new NetworkError("IPv4 send failed") };
            case "none":
                return { kind: "none" };
            case "reject":
                throw new NetworkError("no family of the interface could send");
            case "pretend":
                return { kind: "all" };
            case "hang":
                await Time.sleep("hanging send", HANGING_SEND);
                return { kind: "all" };
        }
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

    async device(records: DnsRecord[], mac = DEVICE_MAC, ip = "abcd::1") {
        return new Device(await this.socket(mac, ip), records);
    }

    /** A check socket on {@link TwoInterfaceNetwork} whose sends follow `policy`. */
    async policySocket(policy: (intf: string, index: number) => SendPolicy, listDelay = 0) {
        const twoInterfaces = new TwoInterfaceNetwork(this.#simulator, CHECK_MAC, ["10.10.10.2", "abcd::2"]);
        const network = listDelay ? new SlowListingNetwork(twoInterfaces, listDelay) : twoInterfaces;
        const server = await UdpMulticastServer.create({
            network,
            listeningPort: MdnsSocket.BROADCAST_PORT,
            broadcastAddressIpv4: MdnsSocket.BROADCAST_IPV4,
            broadcastAddressIpv6: MdnsSocket.BROADCAST_IPV6,
        });
        const socket = new PolicySocket(server, policy);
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

function absence(control: MdnsControl, window = Seconds(5)): MdnsProbeOptions {
    return { expectsLive: false, window, control };
}

/** The control of a presence check of `targets` against a device that answers now. */
async function controlOf(socket: MdnsSocket, targets: MdnsProbeTarget[]) {
    const result = await run(socket, targets, presence(Seconds(3)));
    expect(result.matched, result.detail).true;
    return result.control;
}

/** Whether a `_matter._tcp` response sent after the check still reaches an observer of `socket`. */
async function stillReceives(socket: MdnsSocket, device: Device) {
    let seen = false;
    const spy = (message: MdnsSocket.Message) => {
        if (!DnsMessageType.isQuery(message.messageType)) {
            seen = true;
        }
    };
    socket.receipt.on(spy);
    await device.announce();
    await deliver();
    socket.receipt.off(spy);
    return seen;
}

/** A response carrying `records`, as `socket` would emit it for a packet received on `sourceIntf`. */
function received(socket: MdnsSocket, records: DnsRecord[], sourceIntf: string) {
    return socket.receipt.emit({
        transactionId: 0,
        messageType: DnsMessageType.Response,
        queries: [],
        answers: records,
        authorities: [],
        additionalRecords: [],
        sourceIp: "abcd::1",
        sourceIntf,
    });
}

describe("mdns-probe", () => {
    beforeEach(() => MockTime.enable());
    afterEach(() => MockTime.disable());

    const operational = operationalTarget(OPERATIONAL);
    const key = OPERATIONAL.toLowerCase();

    describe("presence", () => {
        it("passes on an answer to its own probe, and proves the interface it came on", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();

            const startedAt = Time.nowUs;
            const result = await run(socket, [operational], presence());

            expect(result.matched, result.detail).true;
            expect([...result.control.interfacesOf(key)]).deep.equal([DEVICE_INTF]);
            expect(Time.nowUs - startedAt, "settled on the first answer").lessThan(Seconds(2));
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
            expect(result.control.interfacesOf(key).size).equal(0);
            expect(result.detail).match(/no answer/);
        });

        it("does not count an announcement that answers no probe of its own", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.answering = false;

            // Sending takes 100 ms here, so the first probe's 1 s grace ends at 1.1 s; the second probe leaves at 2 s
            const running = run(socket, [operational], presence(Seconds(1.9)));
            const announcing = after(1_500, () => device.announce());
            const result = await running;
            await announcing;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/last answer .*, answered no probe/);
        });

        it("does not count an answer on an interface its probe did not leave on", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.policySocket(intf => (intf === OTHER_INTF ? "pretend" : "reject"));
            device.answering = false;

            const running = run(socket, [operational], presence(Seconds(1.9)));
            const announcing = after(300, () => device.announce());
            const result = await running;
            await announcing;

            expect(result.matched, result.detail).false;
        });

        it("does not count an announcement received before the send on its interface started", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.policySocket(intf => (intf === OTHER_INTF ? "none" : "send"), 500);
            device.answering = false;

            // The interfaces are listed at 0.5 s, so the send on fake0 starts after the announcement at 0.2 s
            const running = run(socket, [operational], presence(Seconds(1.9)));
            const announcing = after(200, () => device.announce());
            const result = await running;
            await announcing;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/answered no probe/);
        });

        it("does not extend an interface's grace by a slow send on another interface", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.policySocket(intf => (intf === OTHER_INTF ? "hang" : "send"));
            device.answering = false;

            // The grace of the send on fake0 ends at about 1.1 s; the send on eth1 completes at 2 s
            const running = run(socket, [operational], presence(Seconds(1.9)));
            const announcing = after(1_600, () => device.announce());
            const result = await running;
            await announcing;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/last answer 1\.\ds after the start, answered no probe/);
        });

        it("counts an answer on a second interface inside that interface's own send window", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            // The send on eth1 completes at 2 s, after the one on fake0, so its grace ends at 3 s
            const socket = await site.policySocket(intf => (intf === OTHER_INTF ? "hang" : "send"));
            device.answering = false;

            const running = run(socket, [operational], presence());
            const answering = after(1_500, () => received(socket, device.records, OTHER_INTF));
            const result = await running;
            await answering;

            expect(result.matched, result.detail).true;
            expect([...result.control.interfacesOf(key)]).deep.equal([OTHER_INTF]);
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

        it("needs every target to answer", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();

            const result = await run(socket, [operational, operationalTarget(OTHER_OPERATIONAL)], presence(Seconds(3)));

            expect(result.matched, result.detail).false;
            expect(result.control.interfacesOf(key).size).equal(1);
            expect(result.control.interfacesOf(OTHER_OPERATIONAL.toLowerCase()).size).equal(0);
        });

        it("stops at the deadline without sending another probe", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            device.answering = false;

            // The deadline falls between the first probe's grace and the second probe
            await run(socket, [operational], presence(Seconds(1.5)));

            expect(device.queries.length).equal(1);
        });

        it("refuses a check without targets", async () => {
            await using site = new Site();
            const socket = await site.socket();

            await expect(probeMdns(socket, [], presence())).rejectedWith(ImplementationError, /at least one target/);
        });
    });

    describe("absence", () => {
        it("passes after 2 unanswered probes", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
            device.answering = false;
            const queriesBefore = device.queries.length;

            const startedAt = Time.nowUs;
            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/no answer, answered no probe, 2 unanswered probes since the start/);
            expect(device.queries.length - queriesBefore).equal(2);
            expect(Time.nowUs - startedAt, "settled on the second unanswered probe").lessThan(Seconds(4));
        });

        it("fails with one unanswered probe", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
            const answeredBefore = device.queries.length;
            device.respond = () => (device.queries.length === answeredBefore + 1 ? device.records : undefined);

            // Probes at 0, 2 and 4 s; the window ends before the third one's answer is due
            const result = await run(socket, [operational], absence(control, Seconds(4.5)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/1 unanswered probe since that answer/);
        });

        it("starts counting again after an answer", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
            const answeredBefore = device.queries.length;
            // Answers the second probe only, so the first unanswered probe is followed by an answer
            device.respond = () => (device.queries.length === answeredBefore + 2 ? device.records : undefined);

            const result = await run(socket, [operational], absence(control, Seconds(5.5)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/last answer .*, 1 unanswered probe since that answer/);
        });

        it("fails when a rate-limited device skips a probe after answering another host", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const other = await site.socket(OTHER_MAC, "abcd::3");
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
            await MockTime.advance(2_000);
            device.rateLimited = true;
            const before = device.queries.length - device.answers;

            // The device answers the other host's query 0.5 s before the probe at 2 s, so it drops that probe's answer
            const running = run(socket, [operational], absence(control));
            const querying = after(1_500, () =>
                other.send({ messageType: DnsMessageType.Query, queries: [operational.query] }),
            );
            const result = await running;
            await querying;

            expect(result.matched, result.detail).false;
            expect(device.queries.length - device.answers - before, "the probe at 2 s went unanswered").equal(1);
        });

        it("spaces its probes 2 s apart", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
            device.answering = false;
            const queriesBefore = device.queries.length;

            await run(socket, [operational], absence(control, Seconds(8)));

            const queries = device.queries.slice(queriesBefore);
            expect(queries.length).greaterThan(1);
            for (let index = 1; index < queries.length; index++) {
                expect(queries[index].at - queries[index - 1].at).gte(Seconds(2));
            }
        });

        it("fails at once, without probing, for a target the control did not prove", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            let sends = 0;
            const socket = await site.policySocket(() => {
                sends++;
                return "send";
            });
            const wrongName = operationalTarget(OTHER_OPERATIONAL);
            const control = await run(socket, [wrongName], presence(Seconds(2)));
            expect(control.matched, "the wrong name does not answer").false;
            const sendsBefore = sends;

            const result = await run(socket, [wrongName], absence(control.control));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/answered no probe of the presence check/);
            expect(sends - sendsBefore, "no probe left").equal(0);
        });

        it("counts only probes that left on an interface the control proved", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            // The control's probes reach the device; later ones fail on its interface and leave only on the other
            let afterControl = false;
            const socket = await site.policySocket(intf =>
                intf === OTHER_INTF ? "pretend" : afterControl ? "reject" : "send",
            );
            const control = await controlOf(socket, [operational]);
            expect([...control.interfacesOf(key)]).deep.equal([DEVICE_INTF]);
            afterControl = true;
            device.answering = false;

            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 unanswered probes since the start, counting probes on fake0/);
        });

        it("proves presence, but not silence, with a probe that left on only one address family", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.policySocket(intf => (intf === OTHER_INTF ? "none" : "some"));
            const control = await controlOf(socket, [operational]);
            device.answering = false;

            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 unanswered probes since/);
        });

        it("counts silence on a proven interface whose probes left on every address family", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.policySocket(intf => (intf === OTHER_INTF ? "none" : "send"));
            const control = await controlOf(socket, [operational]);
            device.answering = false;

            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).true;
        });

        it("starts counting again after an answer on an interface outside the control", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
            device.answering = false;

            const running = run(socket, [operational], absence(control));
            const answering = after(2_500, () => received(socket, device.records, OTHER_INTF));
            const result = await running;
            await answering;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/last answer 2.5s after the start, answered no probe/);
        });

        it("does not count a send as silent when an answer arrived while it was still sending", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            let afterControl = false;
            const socket = await site.policySocket(intf =>
                intf === OTHER_INTF ? "none" : afterControl ? "hang" : "send",
            );
            const control = await controlOf(socket, [operational]);
            afterControl = true;
            device.answering = false;

            // The first send on fake0 starts at 0 s and completes at 2 s; the answer arrives in between
            const running = run(socket, [operational], absence(control, Seconds(7)));
            const answering = after(1_000, () => received(socket, device.records, DEVICE_INTF));
            const result = await running;
            await answering;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/1 unanswered probe since that answer/);
        });

        it("rejects with the abort reason before deciding on an unproven target", async () => {
            await using site = new Site();
            const socket = await site.socket();
            const abort = new AbortController();
            abort.abort(new AbortedError("aborted before the check"));

            await expect(probeMdns(socket, [operational], { ...absence(new MdnsControl()), abort })).rejectedWith(
                AbortedError,
                /aborted before the check/,
            );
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

            await expect(probeMdns(socket, [operational], absence(new MdnsControl(), Seconds(3)))).rejectedWith(
                ImplementationError,
                /at least 4s/,
            );
        });

        it("names a goodbye in the detail", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            const control = await controlOf(socket, [operational]);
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
            const control = await controlOf(socket, [operational]);

            const running = run(socket, [operational], absence(control));
            const leaving = after(300, () => device.goodbye());
            const result = await running;
            await leaving;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/goodbye/);
        });

        it("fails when no probe leaves the host", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            let afterControl = false;
            const socket = await site.policySocket(() => (afterControl ? "reject" : "send"));
            const control = await controlOf(socket, [operational]);
            afterControl = true;

            const result = await run(socket, [operational], absence(control));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 probes left the host/);
        });
    });

    describe("commissionable", () => {
        const target = commissionableTarget(DISCRIMINATOR, []);
        const subtype = SUBTYPE.toLowerCase();

        it("counts a subtype PTR answer without additional records", async () => {
            await using site = new Site();
            const device = await site.device([subtypePtr(TH_INSTANCE)]);
            const socket = await site.socket();

            const result = await run(socket, [target], presence(Seconds(3)));

            expect(result.matched, result.detail).true;
            expect(result.control.interfacesOf(subtype).size).equal(1);
            expect(device.queries[0].message.queries.map(({ name }) => name)).deep.equal([SUBTYPE]);
        });

        it("counts only a PTR that names one of the given instances", async () => {
            await using site = new Site();
            await site.device([subtypePtr(TH_INSTANCE)]);
            const socket = await site.socket();
            await site.device([subtypePtr(OTHER_INSTANCE)], SECOND_DEVICE_MAC, "abcd::5");

            const own = await run(
                socket,
                [commissionableTarget(DISCRIMINATOR, [TH_INSTANCE.toLowerCase()])],
                presence(Seconds(3)),
            );
            const other = await run(
                socket,
                [commissionableTarget(DISCRIMINATOR, ["ffffffffffffffff"])],
                presence(Seconds(3)),
            );

            expect(own.matched, own.detail).true;
            expect(other.matched, other.detail).false;
        });

        it("proves a withdrawn subtype with a control scoped to the device's instance", async () => {
            await using site = new Site();
            const th = await site.device([subtypePtr(TH_INSTANCE)]);
            const socket = await site.socket();
            const control = await controlOf(socket, [commissionableTarget(DISCRIMINATOR, [TH_INSTANCE])]);
            th.answering = false;

            const result = await run(socket, [target], absence(control));

            expect(result.matched, result.detail).true;
        });

        it("fails while another device with the discriminator answers", async () => {
            await using site = new Site();
            const th = await site.device([subtypePtr(TH_INSTANCE)]);
            await site.device([subtypePtr(OTHER_INSTANCE)], SECOND_DEVICE_MAC, "abcd::5");
            const socket = await site.socket();
            const control = await controlOf(socket, [commissionableTarget(DISCRIMINATOR, [TH_INSTANCE])]);
            th.answering = false;

            const result = await run(socket, [target], absence(control));

            expect(result.matched, result.detail).false;
        });

        it("fails when the device advertises again under a new instance name", async () => {
            await using site = new Site();
            const th = await site.device([subtypePtr(TH_INSTANCE)]);
            const socket = await site.socket();
            const control = await controlOf(socket, [commissionableTarget(DISCRIMINATOR, [TH_INSTANCE])]);
            th.records = [subtypePtr(NEW_INSTANCE)];

            const result = await run(socket, [target], absence(control));

            expect(result.matched, result.detail).false;
        });
    });

    describe("cleanup", () => {
        it("leaves no observer and no relevant names behind after a check", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            socket.registerRelevantNames("bystander", ["_unrelated._tcp.local"]);
            const observedBefore = socket.receipt.isObserved;

            await run(socket, [operational], presence(Seconds(3)));

            expect(socket.receipt.isObserved).equal(observedBefore);
            expect(await stillReceives(socket, device), "the probe's names left the filter").false;
        });

        it("leaves no observer and no relevant names behind after an abort", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const socket = await site.socket();
            socket.registerRelevantNames("bystander", ["_unrelated._tcp.local"]);
            device.answering = false;
            const observedBefore = socket.receipt.isObserved;
            const abort = new AbortController();

            const running = probeMdns(socket, [operational], { ...presence(Seconds(30)), abort });
            const rejected = expect(running).rejectedWith(AbortedError);
            await MockTime.advance(2_500);
            abort.abort(new AbortedError("test aborted the check"));
            await MockTime.resolve(rejected);

            expect(socket.receipt.isObserved).equal(observedBefore);
            expect(await stillReceives(socket, device), "the probe's names left the filter").false;
        });

        it("keeps a concurrent check's relevant names when another check ends", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            const late = await site.device(operationalRecords(OTHER_OPERATIONAL), SECOND_DEVICE_MAC, "abcd::5");
            const socket = await site.socket();
            socket.registerRelevantNames("bystander", ["_unrelated._tcp.local"]);
            late.answering = false;

            const short = probeMdns(socket, [operational], presence(Seconds(3)));
            const long = probeMdns(socket, [operationalTarget(OTHER_OPERATIONAL)], presence(Seconds(10)));
            const answering = after(4_000, () => (late.answering = true));
            const [first, second] = await MockTime.resolve(Promise.all([short, long, answering]));

            expect(first.matched, first.detail).true;
            expect(second.matched, second.detail).true;
        });
    });

    it("stops probing and rejects when aborted", async () => {
        await using site = new Site();
        const device = await site.device(operationalRecords(OPERATIONAL));
        const socket = await site.socket();
        device.answering = false;
        const abort = new AbortController();

        const running = probeMdns(socket, [operational], { ...presence(Seconds(30)), abort });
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

        it("refuses instance names for a commissionable absence check", async () => {
            await expect(
                expectMdns(
                    device,
                    { commissionable: false },
                    { timeoutMs: 5_000, control: new MdnsControl(), commissionableInstanceNames: [TH_INSTANCE] },
                ),
            ).rejectedWith(ImplementationError, /scope from options.control/);
        });
    });
});
