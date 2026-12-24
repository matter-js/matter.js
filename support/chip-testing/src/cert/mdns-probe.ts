/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    Abort,
    DnsMessageType,
    type DnsQuery,
    type DnsRecord,
    DnsRecordClass,
    DnsRecordType,
    Duration,
    ImplementationError,
    Logger,
    type MdnsSocket,
    Millis,
    Seconds,
    Time,
    Timestamp,
} from "@matter/main";
import { getLongDiscriminatorQname } from "@matter/main/protocol";

const logger = Logger.get("MdnsProbe");

/**
 * Spacing of a check's probes. RFC 6762 §6 lets a responder hold back a record for one second after it last multicast
 * it, so of two probes this far apart at least one reaches a live responder outside that second. The constant interval
 * departs from the growing intervals RFC 6762 §5.2 asks of continuous querying, which a check bounded by its window
 * accepts.
 */
const PROBE_INTERVAL = Seconds(2);

/**
 * How long a probe waits for its answer. RFC 6762 §6 has a responder delay an answer to a shared record by 20-120 ms
 * (400-500 ms only for a query with the TC bit, which a probe never sets), and §6.4 lets it add up to 500 ms to
 * aggregate responses; the rest covers transit and a loaded host.
 */
const ANSWER_GRACE = Seconds(1);

/** Unanswered probes in a row that show a target stopped answering. */
const SILENT_PROBES = 2;

/**
 * The shortest absence window: {@link SILENT_PROBES} probes {@link PROBE_INTERVAL} apart, the last one with its
 * {@link ANSWER_GRACE}, and one second of margin for the time sending takes.
 */
export const MIN_ABSENCE_WINDOW = Millis((SILENT_PROBES - 1) * PROBE_INTERVAL + ANSWER_GRACE + Seconds(1));

/** What a probe asks for, and which received records answer it. */
export interface MdnsProbeTarget {
    /** Names the target in a check's detail and in {@link MdnsControl}; lower case. */
    readonly key: string;

    readonly query: DnsQuery;

    /** Whether `record`, received in an mDNS response, answers {@link query}. Its TTL is not looked at. */
    answers(record: DnsRecord): boolean;
}

/** A target for the `_matter._tcp` SRV record of the operational instance `instanceQname`. */
export function operationalTarget(instanceQname: string): MdnsProbeTarget {
    const key = instanceQname.toLowerCase();
    return {
        key,
        query: { name: instanceQname, recordType: DnsRecordType.SRV, recordClass: DnsRecordClass.IN },
        answers: ({ name, recordType }) => recordType === DnsRecordType.SRV && name.toLowerCase() === key,
    };
}

/**
 * A target for the `_L<discriminator>` subtype PTR of `_matterc._udp` (Matter Core § 4.3.1.3), answered by a PTR
 * record that names an instance whose first label is one of `instanceNames`, or any instance if `instanceNames` is
 * empty.
 */
export function commissionableTarget(discriminator: number, instanceNames: readonly string[]): MdnsProbeTarget {
    const qname = getLongDiscriminatorQname(discriminator);
    const key = qname.toLowerCase();
    const accepted = new Set(instanceNames.map(name => name.toLowerCase()));
    return {
        key,
        query: { name: qname, recordType: DnsRecordType.PTR, recordClass: DnsRecordClass.IN },
        answers: ({ name, recordType, value }) =>
            recordType === DnsRecordType.PTR &&
            name.toLowerCase() === key &&
            typeof value === "string" &&
            (accepted.size === 0 || accepted.has(value.split(".")[0].toLowerCase())),
    };
}

/**
 * What a presence check proved, for a later absence check of the same targets: per target key, the interfaces on which
 * an answer to one of the check's own probes arrived.
 */
export class MdnsControl {
    readonly #proven: ReadonlyMap<string, ReadonlySet<string>>;

    constructor(proven: ReadonlyMap<string, ReadonlySet<string>> = new Map()) {
        this.#proven = proven;
    }

    /** The interfaces on which the target `key` answered a probe; empty when it never did. */
    interfacesOf(key: string): ReadonlySet<string> {
        return this.#proven.get(key) ?? new Set();
    }

    /** A control that proves, per target, every interface this one or `other` proves. */
    with(other: MdnsControl) {
        const merged = new Map(this.#proven);
        for (const [key, interfaces] of other.#proven) {
            merged.set(key, new Set([...(merged.get(key) ?? []), ...interfaces]));
        }
        return new MdnsControl(merged);
    }
}

export interface MdnsProbeOptions {
    /** Whether the check expects every target to answer (presence) or every target to stop answering (absence). */
    expectsLive: boolean;

    /** How long the check probes before it fails; an absence window needs at least {@link MIN_ABSENCE_WINDOW}. */
    window: Duration;

    /**
     * Absence only: the result of a presence check of the same targets, run before the action under test. Only probes
     * that left on an interface the control proved for a target count for that target's silence.
     */
    control?: MdnsControl;

    /** Stops the probes; the check then rejects with the signal's reason. */
    abort?: Abort.Signal;
}

/** The outcome of {@link probeMdns}. */
export interface MdnsProbeResult {
    matched: boolean;
    detail: string;
    /** What the check proved; an absence check of the same targets takes it as its control. */
    control: MdnsControl;
}

/** One round of probes, on the monotonic clock. */
interface Round {
    /** The query of the round per interface it left on, on at least one address family. */
    sends: ReadonlyMap<string, Send>;
}

/** The query of a round on one interface, on the monotonic clock. */
interface Send {
    /** When sending on the interface started; an answer received on it from here on may answer the query. */
    sentAt: Timestamp;
    /** When a live responder has answered the query at the latest: the send's completion plus the grace. */
    answerableAt: Timestamp;
    /** Whether the query left on every address family of the interface. */
    complete: boolean;
}

/** A record with TTL > 0 that answered a target. */
interface Answer {
    at: Timestamp;
    intf: string;
}

/** What one target's responders sent since the check started. */
class Observation {
    readonly answers = new Array<Answer>();
    goodbyeAt?: Timestamp;

    constructor(
        readonly target: MdnsProbeTarget,
        /** Absence only: the interfaces whose probes can show silence. */
        readonly reach?: ReadonlySet<string>,
    ) {}

    /**
     * The verdict rule. Presence needs `live`, absence needs `silent`; nothing else decides.
     *
     * | Field    | True when                                                                                       |
     * |----------|-------------------------------------------------------------------------------------------------|
     * | `live`   | an answer with TTL > 0 arrived on interface X between the start of a round's send on X and the  |
     * |          | end of that send's {@link ANSWER_GRACE}                                                          |
     * | `silent` | {@link SILENT_PROBES} rounds each have a send on a `reach` interface that left on every address  |
     * |          | family, started after the last answer with TTL > 0 on any interface, and is past its grace       |
     *
     * `liveOn` lists the interfaces that made the target `live`. A goodbye (TTL 0, RFC 6762 §10.1) is named in the
     * detail and decides nothing.
     */
    stateAt(now: Timestamp, rounds: readonly Round[]) {
        const liveOn = new Set<string>();
        for (const { at, intf } of this.answers) {
            if (
                rounds.some(({ sends }) => {
                    const send = sends.get(intf);
                    return send !== undefined && send.sentAt <= at && at <= send.answerableAt;
                })
            ) {
                liveOn.add(intf);
            }
        }
        const lastAnswerAt = this.answers.at(-1)?.at;
        const unanswered = rounds.filter(({ sends }) =>
            [...sends].some(
                ([intf, { sentAt, answerableAt, complete }]) =>
                    complete &&
                    (this.reach === undefined || this.reach.has(intf)) &&
                    (lastAnswerAt === undefined || sentAt > lastAnswerAt) &&
                    answerableAt <= now,
            ),
        ).length;
        return { live: liveOn.size > 0, liveOn, silent: unanswered >= SILENT_PROBES, unanswered };
    }

    describe(now: Timestamp, rounds: readonly Round[], startedAt: Timestamp) {
        const after = (at: Timestamp) => `${Duration.format(Millis(at - startedAt))} after the start`;
        const { unanswered, liveOn } = this.stateAt(now, rounds);
        const lastAnswerAt = this.answers.at(-1)?.at;
        const since = lastAnswerAt === undefined ? "the start" : "that answer";
        const parts = [
            lastAnswerAt === undefined ? "no answer" : `last answer ${after(lastAnswerAt)}`,
            liveOn.size ? `answered a probe on ${[...liveOn].join(", ")}` : "answered no probe",
            `${count(unanswered, "unanswered probe")} since ${since}`,
        ];
        if (this.reach !== undefined) {
            parts.push(`counting probes on ${this.reach.size ? [...this.reach].join(", ") : "no interface"}`);
        }
        if (this.goodbyeAt !== undefined) {
            parts.push(`goodbye ${after(this.goodbyeAt)}`);
        }
        return `${this.target.key}: ${parts.join(", ")}`;
    }
}

/**
 * Probes `targets` on the wire and decides whether all answer now (`expectsLive`) or all stopped answering.
 *
 * Every {@link PROBE_INTERVAL} the check sends one query for all targets, without known answers (RFC 6762 §7.1), on
 * every interface the socket uses, and reads the records of mDNS responses `socket` receives after the start. No
 * cache is read. {@link Observation.stateAt} holds the verdict rule. The check evaluates after each round's
 * {@link ANSWER_GRACE}, passes once the rule holds for every target, and fails at the end of the window otherwise.
 *
 * An absence check counts, per target, only rounds that left on every address family of an interface on which the
 * target answered a probe of `options.control`. A target the control did not prove therefore cannot pass as
 * withdrawn: a wrong name, or a device our probes do not reach, fails the check.
 *
 * @throws ImplementationError for no targets, or an absence check without `options.control` or with a window shorter
 * than {@link MIN_ABSENCE_WINDOW}
 * @throws the reason of `options.abort` when it is aborted before or while the check runs
 */
export async function probeMdns(
    socket: MdnsSocket,
    targets: MdnsProbeTarget[],
    options: MdnsProbeOptions,
): Promise<MdnsProbeResult> {
    const { expectsLive, window, control, abort } = options;
    if (targets.length === 0) {
        throw new ImplementationError("An mDNS probe needs at least one target");
    }
    assertProbeOptions(expectsLive, window, control);
    Abort.checkerFor(abort)();
    if (!expectsLive) {
        const unproven = targets.filter(({ key }) => control?.interfacesOf(key).size === 0);
        if (unproven.length) {
            return {
                matched: false,
                detail:
                    `${unproven.map(({ key }) => key).join(", ")} answered no probe of the presence check before ` +
                    "the action, so silence now would prove nothing",
                control: new MdnsControl(),
            };
        }
    }

    const startedAt = Time.nowUs;
    const deadline = Timestamp(startedAt + window);
    const observations = targets.map(
        target => new Observation(target, expectsLive ? undefined : control?.interfacesOf(target.key)),
    );
    const rounds = new Array<Round>();
    const throwIfAborted = Abort.checkerFor(abort);

    const onMessage = ({ messageType, answers, additionalRecords, sourceIntf }: MdnsSocket.Message) => {
        if (DnsMessageType.isQuery(messageType)) {
            return;
        }
        const at = Time.nowUs;
        for (const record of [...answers, ...additionalRecords]) {
            for (const observation of observations) {
                if (!observation.target.answers(record)) {
                    continue;
                }
                if (record.ttl > 0) {
                    observation.answers.push({ at, intf: sourceIntf });
                } else {
                    observation.goodbyeAt = at;
                }
            }
        }
    };

    const evaluate = (): MdnsProbeResult => {
        const now = Time.nowUs;
        const proven = new Map<string, ReadonlySet<string>>();
        let matched = true;
        for (const observation of observations) {
            const state = observation.stateAt(now, rounds);
            matched &&= expectsLive ? state.live : state.silent;
            if (state.live) {
                proven.set(observation.target.key, state.liveOn);
            }
        }
        const perTarget = observations.map(observation => observation.describe(now, rounds, startedAt));
        return {
            matched,
            detail:
                `expected ${expectsLive ? "answering" : "silent"}: ${perTarget.join("; ")}; ` +
                `${count(rounds.length, "probe")} left the host`,
            control: new MdnsControl(proven),
        };
    };

    const pauseUntil = async (until: number) => {
        const duration = Math.min(until, deadline) - Time.nowUs;
        if (duration > 0) {
            await Abort.sleep("mDNS probe", abort, Millis(duration));
        }
        throwIfAborted();
    };

    const queries = targets.map(({ query }) => query);
    const sender = new ProbeSender(socket);
    const relevanceOwner = `mdns-probe-${++probeCount}`;
    try {
        throwIfAborted();
        socket.registerRelevantNames(
            relevanceOwner,
            queries.map(({ name }) => name),
        );
        socket.receipt.on(onMessage);
        for (;;) {
            const sentAt = Time.nowUs;
            const sends = await sender.query(queries);
            if (sends.size) {
                rounds.push({ sends });
            }
            await pauseUntil(Time.nowUs + ANSWER_GRACE);
            const result = evaluate();
            if (result.matched || Time.nowUs >= deadline) {
                return result;
            }
            await pauseUntil(sentAt + PROBE_INTERVAL);
            if (Time.nowUs >= deadline) {
                return evaluate();
            }
        }
    } finally {
        socket.receipt.off(onMessage);
        socket.unregisterRelevantNames(relevanceOwner);
    }
}

let probeCount = 0;

function count(n: number, noun: string) {
    return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * @throws ImplementationError for an absence check without `control` or with a window shorter than
 * {@link MIN_ABSENCE_WINDOW}
 */
export function assertProbeOptions(expectsLive: boolean, window: Duration, control?: MdnsControl) {
    if (expectsLive) {
        return;
    }
    if (window < MIN_ABSENCE_WINDOW) {
        throw new ImplementationError(
            `An mDNS absence check needs a window of at least ${Duration.format(MIN_ABSENCE_WINDOW)}, got ` +
                Duration.format(window),
        );
    }
    if (control === undefined) {
        throw new ImplementationError(
            "An mDNS absence check needs the control of a presence check for the same names, run before the action",
        );
    }
}

/** Sockets on which a probe left on no interface since a notice said so; cleared once a probe leaves again. */
const unsentNoticed = new WeakSet<MdnsSocket>();

/**
 * Sends queries without known answers on every interface the socket uses. A send failure on one interface logs at
 * debug level. A probe that left on no interface logs one notice per socket, again only after a probe left since.
 */
class ProbeSender {
    constructor(readonly socket: MdnsSocket) {}

    /** Resolves to the query's {@link Send} per interface it left on, on at least one address family. */
    async query(queries: DnsQuery[]) {
        const { socket } = this;
        const sends = new Map<string, Send>();
        let interfaces: string[];
        try {
            interfaces =
                socket.netInterface === undefined
                    ? (await socket.network.getNetInterfaces()).map(({ name }) => name)
                    : [socket.netInterface];
        } catch (error) {
            this.#fail(error);
            interfaces = [];
        }
        await Promise.all(
            interfaces.map(async intf => {
                try {
                    const sentAt = Time.nowUs;
                    const reach = await socket.send({ messageType: DnsMessageType.Query, queries }, intf);
                    if (reach === undefined || reach.kind === "none") {
                        return;
                    }
                    const answerableAt = Timestamp(Time.nowUs + ANSWER_GRACE);
                    sends.set(intf, { sentAt, answerableAt, complete: reach.kind === "all" });
                    if (reach.kind === "some") {
                        this.#fail(reach.failure);
                    }
                } catch (error) {
                    this.#fail(error);
                }
            }),
        );
        if (sends.size) {
            unsentNoticed.delete(socket);
        } else if (!unsentNoticed.has(socket)) {
            unsentNoticed.add(socket);
            logger.notice("An mDNS probe left the host on no interface; checks see no device until one does");
        }
        return sends;
    }

    #fail(error: unknown) {
        logger.debug("mDNS probe could not send its query on an interface:", error);
    }
}
