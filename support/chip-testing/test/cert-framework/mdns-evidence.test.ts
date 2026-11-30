/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    AAAARecord,
    DnsMessageType,
    DnsRecord,
    DnsRecordType,
    DnssdNames,
    ImplementationError,
    MdnsSocket,
    Millis,
    MockCrypto,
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
import { checkCommissionable, checkOperationalRecords, MdnsMark } from "../../src/cert/mdns-evidence.js";

const DEVICE_MAC = "00:11:22:33:44:55";
const CHECK_MAC = "AA:BB:CC:DD:EE:FF";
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

function commissionableRecords(ttl = TTL): DnsRecord[] {
    return [
        PtrRecord(SUBTYPE, COMMISSIONABLE, ttl),
        TxtRecord(COMMISSIONABLE, [`D=${DISCRIMINATOR}`, "CM=1"], ttl),
        SrvRecord(COMMISSIONABLE, { priority: 0, weight: 0, port: 5540, target: HOSTNAME }, ttl),
        AAAARecord(HOSTNAME, "abcd::1", ttl),
    ];
}

/**
 * A device that answers queries for the names its records carry while {@link answering} is set. With
 * {@link rateLimited} it answers 20 ms after a query and drops an answer within a second of its last multicast, as
 * RFC 6762 §6 allows. With {@link answersOnce} it answers the first query that arrives at or after `from`, after
 * `delay`, even while {@link answering} is cleared; a query arrives once per address family, so counting messages
 * would not count queries.
 */
class Device {
    answering = true;
    rateLimited = false;
    answersOnce?: { from: number; delay: number };
    readonly queries = new Array<MdnsSocket.Message>();
    #lastMulticastAt?: number;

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
            this.queries.push(message);
            if (this.answersOnce !== undefined) {
                const { from, delay } = this.answersOnce;
                if (Time.nowMs >= from) {
                    this.answersOnce = undefined;
                    await Time.sleep("selected answer delay", Millis(delay));
                    await this.announce();
                }
                return;
            }
            if (!this.answering) {
                return;
            }
            if (this.rateLimited) {
                await Time.sleep("rate-limited answer delay", Millis(20));
                if (this.#lastMulticastAt !== undefined && Time.nowMs - this.#lastMulticastAt < Seconds(1)) {
                    return;
                }
            }
            await this.announce();
        });
    }

    announce() {
        this.#lastMulticastAt = Time.nowMs;
        return this.socket.send({ messageType: DnsMessageType.Response, answers: this.records });
    }

    goodbye() {
        return this.socket.send({
            messageType: DnsMessageType.Response,
            answers: this.records.map(record => ({ ...record, ttl: Seconds(0) })),
        });
    }
}

/**
 * A socket whose sends leave the host only where `reaches(index)` holds for the send's index. The others fail as the
 * real socket reports a named interface: rejected when no address family could send, `none` when the interface has no
 * family it uses.
 */
class UnreachableSocket extends MdnsSocket {
    #sends = 0;
    readonly #reaches: (index: number) => boolean;
    readonly #failure: "rejected" | "none";

    constructor(server: UdpMulticastServer, reaches: (index: number) => boolean, failure: "rejected" | "none") {
        super(server);
        this.#reaches = reaches;
        this.#failure = failure;
    }

    override async send(...args: Parameters<MdnsSocket["send"]>): Promise<UdpMulticastServer.Reach | undefined> {
        if (this.#reaches(this.#sends++)) {
            return super.send(...args);
        }
        if (this.#failure === "none") {
            return { kind: "none" };
        }
        throw new NetworkError("no family of the interface could send");
    }
}

/** The ingress filter `MdnsService` gives its `DnssdNames`, so the checks run against what production takes in. */
const MATTER_SERVICE_SUFFIXES = ["._matter._tcp.local", "._matterc._udp.local", "._matterd._udp.local"];

class Site {
    readonly #simulator = new NetworkSimulator();
    readonly #sockets = new Array<MdnsSocket>();
    #names?: DnssdNames;

    async device(records: DnsRecord[], mac = DEVICE_MAC, ip = "abcd::1") {
        const socket = await MdnsSocket.create(new MockNetwork(this.#simulator, mac, ["10.10.10.1", ip]));
        this.#sockets.push(socket);
        return new Device(socket, records);
    }

    async names(socket?: MdnsSocket) {
        if (socket === undefined) {
            socket = await MdnsSocket.create(new MockNetwork(this.#simulator, CHECK_MAC, ["10.10.10.2", "abcd::2"]));
        }
        this.#sockets.push(socket);
        return (this.#names = new DnssdNames({
            socket,
            entropy: MockCrypto(0x01),
            filter: ({ name }) => MATTER_SERVICE_SUFFIXES.some(suffix => name.toLowerCase().endsWith(suffix)),
            filterNames: MATTER_SERVICE_SUFFIXES.map(suffix => suffix.slice(1)),
        }));
    }

    async unreachableNames(
        reaches: (index: number) => boolean = () => false,
        failure: "rejected" | "none" = "rejected",
    ) {
        const network = new MockNetwork(this.#simulator, CHECK_MAC, ["10.10.10.2", "abcd::2"]);
        const server = await UdpMulticastServer.create({
            network,
            listeningPort: MdnsSocket.BROADCAST_PORT,
            broadcastAddressIpv4: MdnsSocket.BROADCAST_IPV4,
            broadcastAddressIpv6: MdnsSocket.BROADCAST_IPV6,
        });
        return this.names(new UnreachableSocket(server, reaches, failure));
    }

    async [Symbol.asyncDispose]() {
        await this.#names?.close();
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

function check<T>(running: Promise<T>) {
    return MockTime.resolve(running);
}

describe("mdns-evidence", () => {
    beforeEach(() => MockTime.enable());
    afterEach(() => MockTime.disable());

    describe("checkOperationalRecords", () => {
        it("queries without known answers and counts the answer", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            await device.announce();
            await deliver();

            const startedAt = Time.nowMs;
            const result = await check(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(5)));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/answered/);
            expect(Time.nowMs - startedAt, "settled on the answer").lessThan(Seconds(5));
            expect(device.queries.length).greaterThan(0);
            for (const query of device.queries) {
                expect(query.answers).deep.equal([]);
            }
        });

        it("does not count a record cached before the check as presence", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const result = await check(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(3)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/no answer and no goodbye/);
        });

        it("proves a withdrawal without goodbye while the cache still holds the record", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/unanswered since/);
            expect([...(names.maybeGet(OPERATIONAL)?.records ?? [])].length, "record still cached").equal(1);
        });

        it("fails an absence check while the device answers", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/answered/);
            expect(device.queries.length).greaterThan(0);
        });

        it("ignores an answer that arrives within a second of an absence check's start", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            device.answering = false;

            const running = checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4));
            const announcing = after(300, () => device.announce());

            const result = await check(running);
            await announcing;

            expect(result.matched, result.detail).true;
        });

        it("names a goodbye received after the mark and before the check started", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await device.goodbye();
            await MockTime.advance(500);

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4), mark));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/SRV goodbye/);
        });

        it("ignores an answer between the mark and the start of an absence check", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await MockTime.advance(Millis(1_500));
            await device.announce();
            await MockTime.advance(500);

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4), mark));

            expect(result.matched, result.detail).true;
        });

        it("refuses a mark taken on another name cache", async () => {
            await using site = new Site();
            const names = await site.names();
            await using other = new Site();
            const mark = MdnsMark.take(await other.names());

            await expect(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(3), mark)).rejectedWith(
                ImplementationError,
            );
        });

        it("does not name a goodbye that arrived before the mark", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            MdnsMark.take(names);
            await device.goodbye();
            await deliver();
            const mark = MdnsMark.take(names);

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4), mark));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/unanswered since/);
        });

        it("lets a goodbye withdraw an earlier answer", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await device.announce();
            await deliver();
            await device.goodbye();
            await deliver();

            const result = await check(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(3), mark));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/goodbye/);
        });

        it("counts an answer that follows a goodbye", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await device.goodbye();
            await deliver();
            await device.announce();
            await deliver();

            const result = await check(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(3), mark));

            expect(result.matched, result.detail).true;
        });

        it("counts an answer that arrives in the packet of a goodbye it replaces", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const mark = MdnsMark.take(names);
            const [srv] = operationalRecords(OPERATIONAL);
            await device.socket.send({
                messageType: DnsMessageType.Response,
                answers: [
                    { ...srv, ttl: Seconds(0) },
                    SrvRecord(OPERATIONAL, { priority: 0, weight: 0, port: 5541, target: HOSTNAME }, TTL),
                ],
            });
            await deliver();

            const result = await check(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(3), mark));

            expect(result.matched, result.detail).true;
        });

        it("holds the window when fewer names than given are expected live", async () => {
            await using site = new Site();
            await site.device(operationalRecords(OPERATIONAL));
            const late = await site.device(operationalRecords(OTHER_OPERATIONAL), "00:11:22:33:44:66", "abcd::3");
            late.answering = false;
            const names = await site.names();

            const running = checkOperationalRecords(names, 1, [OPERATIONAL, OTHER_OPERATIONAL], Seconds(4));
            const answering = after(1_500, () => (late.answering = true));

            const result = await check(running);
            await answering;

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/observed 2/);
        });

        it("refuses an absence window too short to hold a fresh query", async () => {
            await using site = new Site();
            const names = await site.names();

            await expect(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(3))).rejectedWith(
                ImplementationError,
            );
        });

        it("does not prove an absence when no query left the host", async () => {
            await using site = new Site();
            const names = await site.unreachableNames();

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 counted queries/);
        });

        it("does not prove an absence by a query that reached no interface", async () => {
            await using site = new Site();
            const names = await site.unreachableNames(() => false, "none");

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 counted queries/);
        });

        it("does not prove an absence by one counted query", async () => {
            await using site = new Site();
            const names = await site.unreachableNames(index => index < 2);

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/no answer and no goodbye; 1 counted queries/);
        });

        it("reads a rate-limited responder that drops answers within a second as live", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            device.rateLimited = true;
            const names = await site.names();

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/answered/);
        });

        it("reads a late answer followed by silence as withdrawn", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            device.answering = false;
            const names = await site.names();

            const running = checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4));
            const announcing = after(1_500, () => device.announce());

            const result = await check(running);
            await announcing;

            expect(result.matched, result.detail).true;
            expect(result.detail).match(/2 queries without known answers unanswered since/);
        });

        it("does not read silence from two queries within 1.5 s of the last answer", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            // Answers 800 ms after the first counted query, shortly before the next, so the two queries after it span less than 1.5 s
            device.answering = false;
            device.answersOnce = { from: Time.nowMs + 1_000, delay: 800 };
            const names = await site.names();

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/answered/);
        });

        it("needs two unanswered queries after the last answer, not one", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            device.answering = false;
            device.answersOnce = { from: Time.nowMs + 1_000, delay: 0 };
            // The query at 2 s does not leave, so only the one at 3 s follows the answer to the query at 1 s
            const names = await site.unreachableNames(index => index !== 2);

            const result = await check(checkOperationalRecords(names, 0, [OPERATIONAL], Seconds(4)));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/answered/);
        });

        it("does not take a TTL 0 known answer in another querier's query as a goodbye", async () => {
            await using site = new Site();
            const device = await site.device(operationalRecords(OPERATIONAL));
            const names = await site.names();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await device.announce();
            await deliver();
            const [srv] = operationalRecords(OPERATIONAL);
            await device.socket.send({
                messageType: DnsMessageType.Query,
                queries: [{ name: OPERATIONAL, recordType: DnsRecordType.SRV, recordClass: srv.recordClass }],
                answers: [{ ...srv, ttl: Seconds(0) }],
            });
            await deliver();

            const result = await check(checkOperationalRecords(names, 1, [OPERATIONAL], Seconds(3), mark));

            expect(result.matched, result.detail).true;
        });
    });

    describe("checkCommissionable", () => {
        it("counts a device that answers the query without known answers", async () => {
            await using site = new Site();
            const device = await site.device(commissionableRecords());
            const names = await site.names();
            await device.announce();
            await deliver();

            const startedAt = Time.nowMs;
            const result = await check(checkCommissionable(names, DISCRIMINATOR, true, Seconds(5), []));

            expect(result.matched, result.detail).true;
            expect(Time.nowMs - startedAt, "settled on the answer").lessThan(Seconds(5));
            expect(result.detail).match(new RegExp(`${COMMISSIONABLE}: answered`));
            // A query that carried the cached PTR as a known answer would not count here
            const unsuppressed = device.queries.filter(
                ({ answers, queries }) => answers.length === 0 && queries.some(({ name }) => name === SUBTYPE),
            );
            expect(unsuppressed.length).greaterThan(0);
        });

        it("does not count a commissionable record cached before the check", async () => {
            await using site = new Site();
            const device = await site.device(commissionableRecords());
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const result = await check(checkCommissionable(names, DISCRIMINATOR, true, Seconds(3), []));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(new RegExp(`${COMMISSIONABLE}: no answer and no goodbye`));
        });

        it("passes an absence check while a stale record is cached", async () => {
            await using site = new Site();
            const device = await site.device(commissionableRecords());
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const result = await check(checkCommissionable(names, DISCRIMINATOR, false, Seconds(4), []));

            expect(result.matched, result.detail).true;
        });

        it("fails an absence check while the device answers", async () => {
            await using site = new Site();
            await site.device(commissionableRecords());
            const names = await site.names();

            const result = await check(checkCommissionable(names, DISCRIMINATOR, false, Seconds(4), []));

            expect(result.matched, result.detail).false;
        });

        it("does not let a TXT or subtype PTR goodbye withdraw an instance", async () => {
            await using site = new Site();
            const device = await site.device(commissionableRecords());
            const names = await site.names();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await device.announce();
            await deliver();
            await device.socket.send({
                messageType: DnsMessageType.Response,
                answers: commissionableRecords(Seconds(0)).filter(
                    ({ recordType }) => recordType === DnsRecordType.PTR || recordType === DnsRecordType.TXT,
                ),
            });
            await deliver();

            const result = await check(checkCommissionable(names, DISCRIMINATOR, true, Seconds(3), [], mark));

            expect(result.matched, result.detail).true;
        });

        it("accepts a named instance in any case", async () => {
            await using site = new Site();
            await site.device(commissionableRecords());
            const names = await site.names();

            const result = await check(
                checkCommissionable(names, DISCRIMINATOR, true, Seconds(3), [COMMISSIONABLE_ID.toLowerCase()]),
            );

            expect(result.matched, result.detail).true;
        });

        it("counts only the named instances", async () => {
            await using site = new Site();
            await site.device(commissionableRecords());
            const names = await site.names();

            const result = await check(
                checkCommissionable(names, DISCRIMINATOR, true, Seconds(3), ["0000000000000000"]),
            );

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/no instance seen/);
        });

        it("does not prove an absence when no query left the host", async () => {
            await using site = new Site();
            const names = await site.unreachableNames();

            const result = await check(checkCommissionable(names, DISCRIMINATOR, false, Seconds(4), []));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(/0 counted queries/);
        });

        it("finds an instance by its TXT discriminator, also without addresses", async () => {
            await using site = new Site();
            const device = await site.device(
                commissionableRecords().filter(
                    ({ recordType }) => recordType === DnsRecordType.TXT || recordType === DnsRecordType.SRV,
                ),
            );
            const names = await site.names();
            await device.announce();
            await deliver();

            const result = await check(checkCommissionable(names, DISCRIMINATOR, false, Seconds(4), []));

            expect(result.matched, result.detail).false;
            expect(result.detail).match(new RegExp(`${COMMISSIONABLE}: answered`));
        });

        it("finds an instance by the discriminator's subtype PTR", async () => {
            await using site = new Site();
            await site.device(commissionableRecords().filter(({ recordType }) => recordType !== DnsRecordType.TXT));
            const names = await site.names();

            const result = await check(checkCommissionable(names, DISCRIMINATOR, true, Seconds(3), []));

            expect(result.matched, result.detail).true;
        });

        it("names a commissionable goodbye", async () => {
            await using site = new Site();
            const device = await site.device(commissionableRecords());
            const names = await site.names();
            await device.announce();
            await deliver();
            device.answering = false;

            const mark = MdnsMark.take(names);
            await device.goodbye();
            await deliver();

            const result = await check(checkCommissionable(names, DISCRIMINATOR, false, Seconds(4), [], mark));

            expect(result.matched, result.detail).true;
            expect(result.detail).match(new RegExp(`${COMMISSIONABLE}: SRV goodbye`));
        });
    });
});
