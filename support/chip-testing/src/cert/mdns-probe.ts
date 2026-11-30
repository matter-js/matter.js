/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    Abort,
    DnsMessageType,
    DnsQuery,
    DnsRecord,
    DnsRecordClass,
    DnsRecordType,
    Duration,
    ImplementationError,
    Logger,
    MdnsSocket,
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
 * How long a probe waits for its answer: RFC 6762 §6 lets a responder delay an answer by up to 500 ms, and the other
 * 500 ms cover transit and processing on a loaded host.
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
    /** Names the target in a check's detail and in {@link MdnsProbeResult.answered}; lower case. */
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
 * A target for the `_L<discriminator>` subtype PTR of `_matterc._udp` (Matter Core § 4.3.1.3), answered by a PTR record
 * that names an instance whose first label is one of `instanceNames`, or any instance if `instanceNames` is empty. The
 * key carries the instance names, so a control matches only an absence check with the same scope.
 */
export function commissionableTarget(discriminator: number, instanceNames: string[]): MdnsProbeTarget {
    const qname = getLongDiscriminatorQname(discriminator);
    const subtype = qname.toLowerCase();
    const accepted = new Set(instanceNames.map(name => name.toLowerCase()));
    const scope = [...accepted].sort().join(" or ");
    return {
        key: scope ? `${subtype} (instance ${scope})` : subtype,
        query: { name: qname, recordType: DnsRecordType.PTR, recordClass: DnsRecordClass.IN },
        answers: ({ name, recordType, value }) =>
            recordType === DnsRecordType.PTR &&
            name.toLowerCase() === subtype &&
            typeof value === "string" &&
            (accepted.size === 0 || accepted.has(value.split(".")[0].toLowerCase())),
    };
}

export interface MdnsProbeOptions {
    /** Whether the check expects every target to answer (presence) or every target to stop answering (absence). */
    expectsLive: boolean;

    /** How long the check probes before it fails; an absence window needs at least {@link MIN_ABSENCE_WINDOW}. */
    window: Duration;

    /**
     * Absence only: the {@link MdnsProbeTarget.key}s that answered a presence check run before the action under test.
     * A target missing here fails the absence check, because silence proves nothing about a name that was never heard.
     */
    control?: readonly string[];

    /** Stops the probes; the check then rejects with the signal's reason. */
    abort?: Abort.Signal;
}

/** The outcome of {@link probeMdns}. */
export interface MdnsProbeResult {
    matched: boolean;
    detail: string;
    /** The keys of the targets that answered during the check, for use as a later absence check's control. */
    answered: string[];
}

/** One probe that left the host. Times are on the monotonic clock. */
interface Probe {
    /** When sending started; an answer received from here on answers the probe. */
    sentAt: Timestamp;
    /** When a live responder has answered the probe at the latest. */
    answerableAt: Timestamp;
}

/** What one target's responder sent since the check started, on the monotonic clock. */
class Observation {
    lastAnswerAt?: Timestamp;
    goodbyeAt?: Timestamp;

    constructor(readonly target: MdnsProbeTarget) {}

    /**
     * The verdict rule, the only place it is written:
     *
     * | Field     | True when                                                                                       |
     * |-----------|-------------------------------------------------------------------------------------------------|
     * | `live`    | a record with TTL > 0 answering the target arrived after the check started                      |
     * | `silent`  | {@link SILENT_PROBES} probes sent after the last such answer (or the start) were not answered    |
     * |           | within {@link ANSWER_GRACE}                                                                     |
     *
     * A goodbye (TTL 0, RFC 6762 §10.1) is named in the detail but decides nothing: the probes after it decide.
     */
    stateAt(now: Timestamp, probes: readonly Probe[]) {
        const since = this.lastAnswerAt;
        const unanswered = probes.filter(
            ({ sentAt, answerableAt }) => (since === undefined || sentAt > since) && answerableAt <= now,
        ).length;
        return { live: since !== undefined, silent: unanswered >= SILENT_PROBES, unanswered };
    }

    describe(now: Timestamp, probes: readonly Probe[], startedAt: Timestamp) {
        const after = (at: Timestamp) => `${Duration.format(Millis(at - startedAt))} after the start`;
        const { unanswered } = this.stateAt(now, probes);
        const answer = this.lastAnswerAt === undefined ? "no answer" : `last answer ${after(this.lastAnswerAt)}`;
        const goodbye = this.goodbyeAt === undefined ? "" : `, goodbye ${after(this.goodbyeAt)}`;
        return `${this.target.key}: ${answer}, then ${unanswered} unanswered probes${goodbye}`;
    }
}

/**
 * Probes `targets` on the wire and decides whether all answer now (`expectsLive`) or all stopped answering.
 *
 * Every {@link PROBE_INTERVAL} the check sends one query for all targets, without known answers, so a live responder
 * answers even while some cache holds its records (RFC 6762 §7.1). Only mDNS responses received from `socket` after the
 * check started are evidence; no cache is read. {@link Observation.stateAt} holds the verdict rule. The check settles
 * when it evaluates after a probe's {@link ANSWER_GRACE}: it passes once every target is live (presence) or silent
 * (absence), and fails at the end of the window otherwise. A probe that left on no interface counts for nothing.
 *
 * An absence check first needs every target in `options.control`, and fails at once without probing otherwise. That
 * makes a wrong name, or a query that leaves on an interface the device does not hear, fail the check instead of
 * passing it as withdrawn.
 *
 * @throws ImplementationError for an absence check without `options.control` or with a window shorter than
 * {@link MIN_ABSENCE_WINDOW}
 */
export async function probeMdns(
    socket: MdnsSocket,
    targets: MdnsProbeTarget[],
    options: MdnsProbeOptions,
): Promise<MdnsProbeResult> {
    const { expectsLive, window, control, abort } = options;
    assertProbeOptions(expectsLive, window, control);
    if (!expectsLive && control !== undefined) {
        const unheard = targets.filter(({ key }) => !control.includes(key));
        if (unheard.length) {
            return {
                matched: false,
                detail:
                    `${unheard.map(({ key }) => key).join(", ")} did not answer the presence check before the ` +
                    "action, so silence now would prove nothing",
                answered: [],
            };
        }
    }

    const startedAt = Time.nowUs;
    const deadline = Timestamp(startedAt + window);
    const observations = targets.map(target => new Observation(target));
    const probes = new Array<Probe>();
    const throwIfAborted = Abort.checkerFor(abort);

    const onMessage = ({ messageType, answers, additionalRecords }: MdnsSocket.Message) => {
        if (DnsMessageType.isQuery(messageType)) {
            return;
        }
        const now = Time.nowUs;
        for (const record of [...answers, ...additionalRecords]) {
            for (const observation of observations) {
                if (!observation.target.answers(record)) {
                    continue;
                }
                if (record.ttl > 0) {
                    observation.lastAnswerAt = now;
                } else {
                    observation.goodbyeAt = now;
                }
            }
        }
    };

    const evaluate = (): MdnsProbeResult => {
        const now = Time.nowUs;
        const states = observations.map(observation => observation.stateAt(now, probes));
        const perTarget = observations.map(observation => observation.describe(now, probes, startedAt));
        return {
            matched: states.every(state => (expectsLive ? state.live : state.silent)),
            detail:
                `expected ${expectsLive ? "answering" : "silent"}: ${perTarget.join("; ")}; ` +
                `${probes.length} probes left the host`,
            answered: observations.filter((_, index) => states[index].live).map(({ target }) => target.key),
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
    const send = new ProbeSender(socket);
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
            if (await send.query(queries)) {
                probes.push({ sentAt, answerableAt: Timestamp(Time.nowUs + ANSWER_GRACE) });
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

/**
 * @throws ImplementationError for an absence check without `control` or with a window shorter than
 * {@link MIN_ABSENCE_WINDOW}
 */
export function assertProbeOptions(expectsLive: boolean, window: Duration, control?: readonly string[]) {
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
            "An mDNS absence check needs the result of a presence check for the same names, run before the action",
        );
    }
}

/**
 * Sends queries without known answers on every interface the socket uses. A send failure on one interface logs at
 * debug level; a probe that left on no interface logs at warn level, once per process.
 */
class ProbeSender {
    static #warnedNotSent = false;

    constructor(readonly socket: MdnsSocket) {}

    /**
     * Resolves to whether the query left on at least one interface. That interface need not be the one the device
     * listens on; the presence check an absence check needs catches that case.
     */
    async query(queries: DnsQuery[]) {
        const { socket } = this;
        let interfaces: string[];
        try {
            interfaces =
                socket.netInterface === undefined
                    ? (await socket.network.getNetInterfaces()).map(({ name }) => name)
                    : [socket.netInterface];
        } catch (error) {
            this.#fail(error);
            return false;
        }
        const sends = await Promise.allSettled(
            interfaces.map(intf => socket.send({ messageType: DnsMessageType.Query, queries }, intf)),
        );
        let left = false;
        for (const send of sends) {
            if (send.status === "rejected") {
                this.#fail(send.reason);
            } else if (send.value !== undefined && send.value.kind !== "none") {
                left = true;
                if (send.value.kind === "some") {
                    this.#fail(send.value.failure);
                }
            }
        }
        if (!left && !ProbeSender.#warnedNotSent) {
            ProbeSender.#warnedNotSent = true;
            logger.warn("An mDNS probe left the host on no interface; checks cannot see any device until one does");
        }
        return left;
    }

    #fail(error: unknown) {
        logger.debug("mDNS probe could not send its query on an interface:", error);
    }
}
