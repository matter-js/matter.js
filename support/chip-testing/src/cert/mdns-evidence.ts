/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    DnsMessageType,
    DnsQuery,
    DnsRecordClass,
    DnsRecordType,
    DnssdName,
    DnssdNames,
    Duration,
    ImplementationError,
    Logger,
    MdnsSocket,
    Millis,
    Seconds,
    Time,
    Timestamp,
} from "@matter/main";
import {
    getCommissionableDeviceQname,
    getLongDiscriminatorQname,
    MATTER_COMMISSION_SERVICE_QNAME,
    parseTxtDecimal,
} from "@matter/main/protocol";

const logger = Logger.get("MdnsEvidence");

/** Spacing of a check's own queries. RFC 6762 §5.2 asks for at least one second between the first two. */
const QUERY_INTERVAL = Seconds(1);

/**
 * How long after an absence check starts an answer may still reply to a query sent before it, such as one of an
 * earlier presence check. RFC 6762 §6 lets a responder delay an answer by up to 500 ms.
 */
const STALE_ANSWER_WINDOW = Seconds(1);

/**
 * How many unanswered queries, and over how long a span, show that an instance stopped answering. RFC 6762 §6 lets a
 * responder hold back a record for one second after it last multicast it, so one query within that second may go
 * unanswered although the device is live; the second query, 1.5 s or more after the last answer, is outside it.
 */
const SILENCE_QUERIES = 2;
const SILENCE_SPAN = Millis(1500);

/**
 * The shortest absence window. With no answer, the queries after the answer mark go out at the start plus 2 s and 3 s;
 * the one at 3 s is the first {@link SILENCE_SPAN} after the mark, and the last second leaves time for its answer.
 */
const MIN_ABSENCE_WINDOW = Seconds(4);

/** The outcome of one expectation of {@link checkOperationalRecords} or {@link checkCommissionable}. */
export interface ExpectationResult {
    matched: boolean;
    detail: string;
}

/** A goodbye (TTL 0) for the SRV record of a DNS-SD instance. */
export interface MdnsGoodbye {
    at: Timestamp;
    intf: string;

    /**
     * The `installedAt` of the newest SRV record the cache held for the instance when the goodbye arrived, so the
     * answers it retracts compare with the cache's own receive times. Undefined when the cache held none.
     */
    retires?: Timestamp;
}

/**
 * The latest SRV goodbye per instance name that a socket received. The {@link DnssdName} cache applies a goodbye by
 * shortening the record's lifetime and keeps no trace of it once the record is gone, so the checks record it here.
 *
 * Only an SRV goodbye withdraws an instance: the SRV record is what makes the instance reachable. A responder sends
 * goodbyes for a TXT record or a subtype PTR while the instance stays live, for example when its commissioning mode
 * changes. A goodbye that comes in one packet with a new SRV record for the same instance replaces that record and is
 * not recorded.
 *
 * The log observes the socket for as long as the socket lives. It holds one entry per instance that sent an SRV
 * goodbye, and only names that pass the socket's relevance filter reach it, which keeps it at the number of Matter
 * instances seen in a run. The names the checks look at are tracked or match the `MdnsService` filter.
 */
class GoodbyeLog {
    readonly #names: DnssdNames;
    readonly #goodbyes = new Map<string, MdnsGoodbye>();

    constructor(names: DnssdNames) {
        this.#names = names;
        names.socket.receipt.on(message => this.#record(message));
    }

    get(qname: string) {
        return this.#goodbyes.get(qname.toLowerCase());
    }

    /** Runs after the {@link DnssdNames} observer of the same socket, so the cache already holds the packet. */
    #record({ messageType, answers, additionalRecords, sourceIntf }: MdnsSocket.Message) {
        if (!DnsMessageType.isResponse(messageType)) {
            return;
        }
        const records = [...answers, ...additionalRecords];
        const replaced = new Set<string>();
        for (const record of records) {
            if (record.ttl !== 0 && record.recordType === DnsRecordType.SRV) {
                replaced.add(record.name.toLowerCase());
            }
        }
        for (const record of records) {
            const qname = record.name.toLowerCase();
            if (record.ttl !== 0 || record.recordType !== DnsRecordType.SRV || replaced.has(qname)) {
                continue;
            }
            this.#goodbyes.set(qname, {
                at: Time.nowMs,
                intf: sourceIntf,
                retires: lastInstalledAt(this.#names.maybeGet(qname), [DnsRecordType.SRV]),
            });
        }
    }
}

const goodbyeLogs = new WeakMap<DnssdNames, GoodbyeLog>();

function goodbyeLogOf(names: DnssdNames) {
    let log = goodbyeLogs.get(names);
    if (log === undefined) {
        log = new GoodbyeLog(names);
        goodbyeLogs.set(names, log);
    }
    return log;
}

/**
 * The point from which a check counts mDNS evidence.
 *
 * Taking a mark also starts recording the SRV goodbyes the socket of the {@link DnssdNames} receives, for the life of
 * that socket. A check given the mark therefore sees a goodbye that arrived before the check itself started. A mark
 * belongs to the {@link DnssdNames} it was taken on.
 */
export class MdnsMark {
    readonly #names: DnssdNames;

    private constructor(
        names: DnssdNames,
        readonly at: Timestamp,
    ) {
        this.#names = names;
    }

    /** Marks now. Take the mark before the action whose effect a check proves. */
    static take(names: DnssdNames) {
        goodbyeLogOf(names);
        return new MdnsMark(names, Time.nowMs);
    }

    /**
     * @throws ImplementationError when the mark was taken on other `names`, such as an `MdnsService` that was closed
     * and created again since; goodbyes received in between would be lost without notice
     */
    assertTakenOn(names: DnssdNames) {
        if (names !== this.#names) {
            throw new ImplementationError("This mDNS mark was taken on another DNS-SD name cache");
        }
    }
}

/**
 * What a check established about one DNS-SD instance:
 *
 * | Kind         | Meaning                                                                            |
 * |--------------|------------------------------------------------------------------------------------|
 * | `answered`   | its last counted answer is not withdrawn                                           |
 * | `goodbye`    | an SRV goodbye retracted its last counted answer, or came with no answer counted   |
 * | `silent`     | queries without known answers went unanswered after its last counted answer        |
 * | `unanswered` | no counted answer, and too few unanswered queries to show it stopped answering     |
 */
export type InstanceEvidence =
    | { kind: "answered"; at: Timestamp }
    | { kind: "goodbye"; goodbye: MdnsGoodbye }
    | { kind: "silent"; queries: number; since: Timestamp }
    | { kind: "unanswered" };

/** Where a check's evidence starts. */
interface EvidenceWindow {
    mark: MdnsMark;
    /** Answers count from here, inclusive; goodbyes count from {@link mark}. */
    answersFrom: Timestamp;
    deadline: Timestamp;
}

/**
 * @throws ImplementationError for an absence check with a window shorter than {@link MIN_ABSENCE_WINDOW}
 */
export function assertCheckWindow(expectsPresence: boolean, window: Duration) {
    if (!expectsPresence && window < MIN_ABSENCE_WINDOW) {
        throw new ImplementationError(
            `An mDNS absence check needs a window of at least ${Duration.format(MIN_ABSENCE_WINDOW)}, got ` +
                Duration.format(window),
        );
    }
}

function evidenceWindow(names: DnssdNames, window: Duration, expectsPresence: boolean, since?: MdnsMark) {
    assertCheckWindow(expectsPresence, window);
    since?.assertTakenOn(names);
    const startedAt = Time.nowMs;
    const mark = since ?? MdnsMark.take(names);
    return {
        mark,
        answersFrom: expectsPresence ? mark.at : Timestamp(startedAt + STALE_ANSWER_WINDOW),
        deadline: Timestamp(startedAt + window),
    } satisfies EvidenceWindow;
}

function lastInstalledAt(name: DnssdName | undefined, recordTypes: DnsRecordType[], from?: Timestamp) {
    let last: Timestamp | undefined;
    for (const record of name?.records ?? []) {
        if (
            recordTypes.includes(record.recordType) &&
            (from === undefined || record.installedAt >= from) &&
            (last === undefined || record.installedAt > last)
        ) {
            last = record.installedAt;
        }
    }
    return last;
}

/** The SRV goodbye received after the mark that retracts `lastAnswer`, or any such goodbye if no answer counted. */
function retractingGoodbye(names: DnssdNames, qname: string, window: EvidenceWindow, lastAnswer?: Timestamp) {
    const goodbye = goodbyeLogOf(names).get(qname);
    if (goodbye === undefined || goodbye.at < window.mark.at) {
        return;
    }
    if (lastAnswer !== undefined && (goodbye.retires === undefined || goodbye.retires < lastAnswer)) {
        return;
    }
    return goodbye;
}

/** Presence evidence: an answer received at or after the answer mark that no later goodbye retracted. */
function presenceOf(names: DnssdNames, qname: string, recordTypes: DnsRecordType[], window: EvidenceWindow) {
    const lastAnswer = lastInstalledAt(names.maybeGet(qname), recordTypes, window.answersFrom);
    const goodbye = retractingGoodbye(names, qname, window, lastAnswer);
    if (goodbye !== undefined) {
        return { kind: "goodbye", goodbye } satisfies InstanceEvidence;
    }
    return lastAnswer === undefined
        ? ({ kind: "unanswered" } satisfies InstanceEvidence)
        : ({ kind: "answered", at: lastAnswer } satisfies InstanceEvidence);
}

/**
 * Absence evidence at the end of the window. The instance is withdrawn when an SRV goodbye retracted its last counted
 * answer, or when queries went unanswered after it: {@link SILENCE_QUERIES} counted queries sent after it, the last
 * {@link SILENCE_SPAN} or more after it. With no counted answer, the queries count from the answer mark.
 */
function absenceOf(
    names: DnssdNames,
    qname: string,
    recordTypes: DnsRecordType[],
    window: EvidenceWindow,
    queriesSentAt: Timestamp[],
): InstanceEvidence {
    const lastAnswer = lastInstalledAt(names.maybeGet(qname), recordTypes, window.answersFrom);
    const goodbye = retractingGoodbye(names, qname, window, lastAnswer);
    if (goodbye !== undefined) {
        return { kind: "goodbye", goodbye };
    }
    return silenceAfter(queriesSentAt, window, lastAnswer) ?? lastAnswerEvidence(lastAnswer);
}

function lastAnswerEvidence(lastAnswer: Timestamp | undefined): InstanceEvidence {
    return lastAnswer === undefined ? { kind: "unanswered" } : { kind: "answered", at: lastAnswer };
}

function silenceAfter(
    queriesSentAt: Timestamp[],
    window: EvidenceWindow,
    lastAnswer?: Timestamp,
): InstanceEvidence | undefined {
    const since = lastAnswer ?? window.answersFrom;
    const after = queriesSentAt.filter(at => at > since);
    if (after.length >= SILENCE_QUERIES && after[after.length - 1] - since >= SILENCE_SPAN) {
        return { kind: "silent", queries: after.length, since };
    }
}

function describeEvidence(evidence: InstanceEvidence, mark: MdnsMark) {
    const afterMark = (at: Timestamp) => `${Duration.format(Millis(at - mark.at))} after the mark`;
    switch (evidence.kind) {
        case "answered":
            return `answered ${afterMark(evidence.at)}`;
        case "goodbye": {
            const { intf, at } = evidence.goodbye;
            return `SRV goodbye on ${intf} ${afterMark(at)}`;
        }
        case "silent":
            return `${evidence.queries} queries without known answers unanswered since ${afterMark(evidence.since)}`;
        case "unanswered":
            return "no answer and no goodbye";
    }
}

/**
 * Sends `queries` with no known answers on every interface the socket uses, so a live responder answers even while our
 * cache holds its records (RFC 6762 §7.1 known-answer suppression). Resolves to whether the query left on at least one
 * interface; every failure, also on an interface where the query left on only some address families, is passed to
 * `onFailure`.
 *
 * A query that left on any interface counts, not necessarily on the one the device listens on. The interface a record
 * arrived on is known only for AAAA records, and a withdrawn instance often has none cached any more, so the checks
 * cannot require it. On a host with several interfaces, pin mDNS to one with `MATTER_MDNS_NETWORKINTERFACE`.
 */
async function queryWithoutKnownAnswers(names: DnssdNames, queries: DnsQuery[], onFailure: (error: unknown) => void) {
    const { socket } = names;
    let interfaces: string[];
    try {
        interfaces =
            socket.netInterface === undefined
                ? (await socket.network.getNetInterfaces()).map(({ name }) => name)
                : [socket.netInterface];
    } catch (error) {
        onFailure(error);
        return false;
    }
    const sends = await Promise.allSettled(
        interfaces.map(intf => socket.send({ messageType: DnsMessageType.Query, queries }, intf)),
    );
    let left = false;
    for (const send of sends) {
        if (send.status === "rejected") {
            onFailure(send.reason);
        } else if (send.value !== undefined && send.value.kind !== "none") {
            left = true;
            if (send.value.kind === "some") {
                onFailure(send.value.failure);
            }
        }
    }
    return left;
}

function queriesFor(qnames: Iterable<string>, recordTypes: DnsRecordType[]) {
    const queries = new Array<DnsQuery>();
    for (const name of qnames) {
        for (const recordType of recordTypes) {
            queries.push({ name, recordType, recordClass: DnsRecordClass.IN });
        }
    }
    return queries;
}

/**
 * Runs `evaluate` once per query round until it settles, or once more at the deadline with `final` set.
 * `queriesSentAt` holds when each query that left the host at or after the window's answer mark was sent.
 */
async function probe(
    names: DnssdNames,
    window: EvidenceWindow,
    queries: () => DnsQuery[],
    evaluate: (final: boolean, queriesSentAt: Timestamp[]) => ExpectationResult | undefined,
): Promise<ExpectationResult> {
    const queriesSentAt = new Array<Timestamp>();
    let failureLogged = false;
    const onFailure = (error: unknown) => {
        if (!failureLogged) {
            failureLogged = true;
            logger.warn("mDNS check could not send its query on every interface:", error);
        }
    };
    for (;;) {
        const final = Time.nowMs >= window.deadline;
        const result = evaluate(final, queriesSentAt);
        if (result !== undefined) {
            return result;
        }
        const sentAt = Time.nowMs;
        if ((await queryWithoutKnownAnswers(names, queries(), onFailure)) && sentAt >= window.answersFrom) {
            queriesSentAt.push(sentAt);
        }
        const remaining = Math.max(0, window.deadline - Time.nowMs);
        await Time.sleep("mdns-check query interval", Millis(Math.min(QUERY_INTERVAL, remaining)));
    }
}

function isWithdrawn({ kind }: InstanceEvidence) {
    return kind === "goodbye" || kind === "silent";
}

/**
 * Checks that exactly `expected` of `instanceNames` (operational `_matter._tcp` instance qnames) are live.
 *
 * Every second the check queries the SRV records of all names without known answers, so a live device answers even
 * while the cache holds its records. A record cached before the window is never evidence.
 *
 * - `expected > 0` (presence): an instance is live when it answered at or after `since` (default: the start) and no
 *   later SRV goodbye retracted that answer. The check settles as soon as `expected` equals the number of names and
 *   all are live; otherwise it holds the window.
 * - `expected: 0` (absence) settles at the end of the window, which must be at least 4 s, on the state at that end.
 *   Answers count from 1 s after the start, inclusive, so an answer to an earlier check's query does not. An instance
 *   is withdrawn when an SRV goodbye received after `since` retracted its last counted answer, or when 2 counted
 *   queries sent after that answer went unanswered, the last of them 1.5 s or more after it. With no counted answer,
 *   the queries sent after the 1 s point count. Otherwise the instance counts as not withdrawn. Two queries, because
 *   RFC 6762 §6 lets a live responder hold back a record for one second after it last multicast it.
 *
 * The detail names per instance what decided it: when it answered, the SRV goodbye, the unanswered queries, or that
 * there was neither an answer nor enough queries.
 *
 * @throws ImplementationError for an absence check with a window shorter than {@link MIN_ABSENCE_WINDOW}
 */
export async function checkOperationalRecords(
    names: DnssdNames,
    expected: number,
    instanceNames: string[],
    timeout: Duration,
    since?: MdnsMark,
): Promise<ExpectationResult> {
    const window = evidenceWindow(names, timeout, expected > 0, since);

    // A name `get` created deletes itself again on `off()` only if it was observed; unobserved it stays in the cache
    const keepTracked = () => {};
    const tracked = instanceNames.map(instanceName => names.get(instanceName));
    for (const name of tracked) {
        name.on(keepTracked);
    }

    try {
        return await probe(
            names,
            window,
            () =>
                queriesFor(
                    tracked.map(name => name.qname),
                    [DnsRecordType.SRV],
                ),
            (final, queriesSentAt) => {
                const evidence = tracked.map(({ qname }) =>
                    expected === 0
                        ? absenceOf(names, qname, [DnsRecordType.SRV], window, queriesSentAt)
                        : presenceOf(names, qname, [DnsRecordType.SRV], window),
                );
                const observed =
                    expected === 0
                        ? evidence.filter(item => !isWithdrawn(item)).length
                        : evidence.filter(({ kind }) => kind === "answered").length;
                const allLive = observed === instanceNames.length && observed === expected;
                if (!final && !allLive) {
                    return;
                }
                const perName = tracked.map(
                    (name, index) => `${name.qname}: ${describeEvidence(evidence[index], window.mark)}`,
                );
                return {
                    matched: observed === expected,
                    detail:
                        `operationalRecords (${instanceNames.join(", ")}): expected ${expected}, observed ${observed}; ` +
                        `${perName.join("; ")}; ${queriesSentAt.length} counted queries without known answers`,
                };
            },
        );
    } finally {
        for (const name of tracked) {
            name.off(keepTracked);
        }
    }
}

function isCommissionableName(name: string) {
    const lower = name.toLowerCase();
    return lower === MATTER_COMMISSION_SERVICE_QNAME || lower.endsWith(`.${MATTER_COMMISSION_SERVICE_QNAME}`);
}

/**
 * The commissionable instances for `discriminator` the cache knows of, at any age: the targets of the discriminator's
 * subtype PTR, and the instances whose TXT `D` is the discriminator.
 */
function commissionableInstances(names: DnssdNames, discriminator: number, subtype: DnssdName) {
    const instances = new Set<string>();
    for (const record of subtype.records) {
        if (record.recordType === DnsRecordType.PTR) {
            instances.add(record.value);
        }
    }
    for (const name of names.discoveredNames) {
        if (
            !name.qname.startsWith("_") &&
            isCommissionableName(name.qname) &&
            parseTxtDecimal(name.parameters.get("D"), 0xfff) === discriminator
        ) {
            instances.add(name.qname);
        }
    }
    return instances;
}

/**
 * Checks whether an instance for `discriminator` is advertised under `_matterc._udp`, by one of `instanceNames` (the
 * first label of the instance qname) if that names any.
 *
 * An instance carries the discriminator when the discriminator's subtype PTR points to it or its TXT `D` names it.
 * Every second the check queries the subtype PTR and the SRV and TXT records of those instances and of
 * `instanceNames` without known answers. An answer of either record type counts. Each instance is judged with the
 * rules of {@link checkOperationalRecords}: `expected: true` settles on the first live instance, and `expected: false`
 * needs every instance seen in the window withdrawn at its end. With no instance seen, the unanswered subtype queries
 * must meet the same count.
 *
 * The instances' SRV and TXT records reach the cache only if `names` takes in `._matterc._udp.local` names: the
 * `DnssdNames` of `MdnsService` has an ingress filter for them, and a `DnssdNames` without any filter takes in every
 * record.
 *
 * @throws ImplementationError for an absence check with a window shorter than {@link MIN_ABSENCE_WINDOW}
 */
export async function checkCommissionable(
    names: DnssdNames,
    discriminator: number,
    expected: boolean,
    timeout: Duration,
    instanceNames: string[],
    since?: MdnsMark,
): Promise<ExpectationResult> {
    const window = evidenceWindow(names, timeout, expected, since);
    const named = new Set(instanceNames.map(name => name.toLowerCase()));
    const accept = (qname: string) => named.size === 0 || named.has(qname.split(".")[0].toLowerCase());
    const scope = instanceNames.length === 0 ? "" : `, instance ${instanceNames.join(" or ")}`;
    const recordTypes = [DnsRecordType.SRV, DnsRecordType.TXT];

    // A name `get` created deletes itself again on `off()` only if it was observed; unobserved it stays in the cache
    const keepTracked = () => {};
    const subtype = names.get(getLongDiscriminatorQname(discriminator));
    subtype.on(keepTracked);

    // Instances seen in this window stay in the detail after their records expire
    const seen = new Set<string>();
    try {
        return await probe(
            names,
            window,
            () => {
                const qnames = new Set(seen);
                for (const name of instanceNames) {
                    qnames.add(getCommissionableDeviceQname(name));
                }
                return [...queriesFor([subtype.qname], [DnsRecordType.PTR]), ...queriesFor(qnames, recordTypes)];
            },
            (final, queriesSentAt) => {
                for (const qname of commissionableInstances(names, discriminator, subtype)) {
                    if (accept(qname)) {
                        seen.add(qname);
                    }
                }
                const evidence = [...seen].map(qname => ({
                    qname,
                    evidence: expected
                        ? presenceOf(names, qname, recordTypes, window)
                        : absenceOf(names, qname, recordTypes, window, queriesSentAt),
                }));
                let observed: boolean;
                if (expected) {
                    observed = evidence.some(item => item.evidence.kind === "answered");
                } else if (evidence.length === 0) {
                    observed = silenceAfter(queriesSentAt, window) === undefined;
                } else {
                    observed = evidence.some(item => !isWithdrawn(item.evidence));
                }
                if (!final && !(expected && observed)) {
                    return;
                }
                const perInstance = evidence.length
                    ? evidence.map(item => `${item.qname}: ${describeEvidence(item.evidence, window.mark)}`).join("; ")
                    : `no instance seen${observed ? ", too few unanswered queries to show none answers" : ""}`;
                return {
                    matched: observed === expected,
                    detail:
                        `commissionable (discriminator ${discriminator}${scope}): expected ${expected}, observed ` +
                        `${observed}; ${perInstance}; ${queriesSentAt.length} counted queries without known answers`,
                };
            },
        );
    } finally {
        subtype.off(keepTracked);
    }
}
