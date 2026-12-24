/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PicsValues } from "../pics/values.js";
import type { LogSource } from "./cert-context.js";
import { resolveControllerImplementation } from "./device-config.js";
import type { ControllerImplementation } from "./device-config.js";
import type { LogFollower } from "./log-follower.js";

export type { LogSource };

/**
 * Opaque reference to a node commissioned through a {@link ControllerAdapter}.
 *
 * Adapters mint and interpret their own refs; a step never constructs or parses one, it only passes
 * back what {@link ControllerAdapter.commission} returned.
 */
export type CertNodeRef = string;

/**
 * Commissioning parameters a {@link ControllerAdapter} needs to pair a node.
 *
 * Structurally compatible with {@link Subject.CommissioningParameters} so a step can pass
 * `subject.commissioning` directly for a device's original setup code.
 *
 * A `qrPairingCode`, a `manualPairingCode`, or both `passcode`/`discriminator` must be present; an
 * adapter reads them in that order, so passing a whole `subject.commissioning` pairs through its
 * onboarding payload where the subject publishes one and through its setup code otherwise (a
 * subject that cannot render a payload reports it as an empty string).
 *
 * An enhanced commissioning window (`CertNodeApi.openCommissioningWindow({enhanced: true})`)
 * generates a fresh random discriminator/passcode pair that only the returned pairing codes carry —
 * a step commissioning through that window has no other way to obtain them.
 */
export interface CommissioningTarget {
    passcode?: number;
    discriminator?: number;
    qrPairingCode?: string;
    manualPairingCode?: string;

    /**
     * Bounds how long the controller looks for the commissionee before giving up.
     *
     * For a step whose code names a device that is not there, where the controller's own budget is
     * far longer than the step needs — matter.js waits out the specification's 3-minute minimum
     * commissioning window. A controller that cannot be bounded says so and reports whatever its own
     * policy produces.
     *
     * On matter.js this **also caps PASE establishment**, which otherwise gets 30 seconds of its own:
     * `CommissioningDiscovery.Options` merges the discovery and commissioning option sets and both
     * declare `timeout`. Harmless where no device is expected to answer; a step that sets this on a
     * target that does resolve is shortening its handshake budget too.
     */
    giveUpAfterMs?: number;

    /**
     * Leave the commissioned peer without the sustained wildcard subscription it otherwise holds, and do not wait
     * for one.
     *
     * Use it for a test case whose device cannot answer that subscription's priming read. The calls that go
     * straight to the device keep working: `invoke`, `invokeBatch`, `readAttribute`, `readAttributes`,
     * `writeAttribute`, `subscribe` and `decommission`. The controller's copy of the peer starts empty and holds
     * only what direct calls read, so the calls that answer from it — `clientEndpoints`, `clientAttribute`, event
     * observation, `openCommissioningWindow`, the ICD and OTA helpers — answer wrongly or fail.
     * `openCommissioningWindow` works once the caller has read the node's root endpoint (endpoint 0, every cluster).
     *
     * Advisory. An adapter whose controller holds no such subscription has nothing to do.
     */
    withoutSubscription?: boolean;
}

/**
 * An attribute (or, for {@link CertNodeApi.readAttribute}, wildcard attribute path).
 *
 * An absent field is a wildcard for that path segment. Reads and subscriptions support wildcards
 * (TC-IDM-2.1), and {@link CertNodeApi.writeAttributes} a wildcard endpoint; other operations
 * require a concrete path.
 */
export interface AttributePathSpec {
    endpoint?: number;
    cluster?: number;
    attribute?: number;
}

export interface SubscribeOptions {
    minIntervalFloorSeconds: number;
    maxIntervalCeilingSeconds: number;
    onUpdate?: (value: unknown) => void;

    /**
     * Invoked once when the subscription ends without the case ending it, with the cause, so a step waiting for a
     * report fails on that cause rather than on its own timeout. Nothing reaches {@link onUpdate} afterwards.
     *
     * Only an adapter whose controller tells it about the end calls this. Such an adapter also ends the subscription
     * with a report it cannot deliver: a status the device answered the subscribed path with, a value that does not
     * decode, or a throw from {@link onUpdate}.
     */
    onEnded?: (cause: Error) => void;
}

/** Options for {@link CertNodeApi.subscribeAttributes}. */
export interface SubscribeAttributesOptions extends Omit<SubscribeOptions, "onUpdate"> {
    /** Invoked for each attribute a report after the priming one carries, naming the attribute it reports. */
    onUpdate?: (entry: AttributeReadEntry) => void;
}

/**
 * An event path, wildcarded by omitting a field the same way {@link AttributePathSpec} is.
 */
export interface EventPathSpec {
    endpoint?: number;
    cluster?: number;
    event?: number;
}

/**
 * One event of a {@link CertNodeApi.readEvents} response or of a {@link CertNodeApi.subscribeEvents}
 * report.
 */
export interface EventReadEntry {
    endpoint: number;
    cluster: number;
    event: number;
    /** The publisher's own event number (Matter Core § 8.10.3), which orders a node's events. */
    eventNumber: bigint;
    value: unknown;
}

export interface ReadEventOptions {
    /** As {@link ReadAttributeOptions.fabricFiltered}. */
    fabricFiltered?: boolean;

    /**
     * Reports only events at or above this event number (Matter Core § 8.9.2.4's `EventFilters`).
     * Omitted, the request carries no filter at all, which is what the plan documents as the field's
     * optional case.
     */
    minEventNumber?: bigint;
}

/**
 * Options for {@link CertNodeApi.observeEvents}.
 *
 * Neither an event-number threshold nor a fabric filter, unlike {@link ReadEventOptions}: both would
 * describe the events this call answers with rather than the ones it goes on to report, because the
 * updates are the sustained subscription's and it sets its own filters.
 */
export interface ObserveEventOptions {
    /** Invoked for each event the node reports after the ones this call answers with. */
    onUpdate?: (event: EventReadEntry) => void;
}

export interface SubscribeEventOptions extends ReadEventOptions {
    minIntervalFloorSeconds: number;
    maxIntervalCeilingSeconds: number;
    onUpdate?: (event: EventReadEntry) => void;

    /** As {@link SubscribeOptions.onEnded}. */
    onEnded?: (cause: Error) => void;

    /**
     * Marks every path of the subscription urgent, which a step operating the device and then waiting
     * for the event needs: without it the publisher holds queued events until the subscription's
     * maximum interval elapses.
     *
     * Off by default because it is visible on the wire, and a step asserting the subscribe request it
     * sent describes the request it asked for.
     *
     * @see {@link MatterSpecification.v161.Core} § 8.5
     */
    urgent?: boolean;
}

/**
 * One attribute of a {@link CertNodeApi.writeAttributes} request.
 */
export interface AttributeWriteEntry {
    /**
     * Omitting `endpoint` writes the attribute on every endpoint that has the cluster (TC-IDM-3.1
     * step 2). `cluster` and `attribute` are always concrete: a write path has no other wildcard (Matter Core
     * § 8.9.2.7).
     */
    path: AttributePathSpec;

    value: unknown;

    /**
     * Writes only if the cluster still holds this data version (TC-IDM-3.1 step 15). Matter Core
     * § 8.9.2.8.1 forbids a data version on a wildcard path, so this requires a concrete `endpoint`.
     */
    dataVersion?: number;
}

/**
 * One attribute of a {@link CertNodeApi.readAttributes} response.
 */
export interface AttributeReadEntry {
    endpoint: number;
    cluster: number;
    attribute: number;
    value: unknown;
    /** The cluster's data version, which a version-conditional write sends back (TC-IDM-3.1 step 15). */
    version?: number;
}

/**
 * A concrete attribute path, spelled out rather than derived from {@link AttributePathSpec}: an
 * optional field added there later would silently become mandatory at every call site.
 */
export interface ClientAttributePath {
    endpoint: number;
    cluster: number;
    attribute: number;
}

/**
 * One endpoint of a node as a controller holds it.
 *
 * This is not what a read answers. A read reports what the node exposes now; this reports what the
 * controller believes, which is the only way to tell whether a controller noticed a bridge adding or
 * removing a device rather than merely being able to see it.
 */
export interface ClientEndpointEntry {
    endpoint: number;
    deviceTypes: number[];
    parts: number[];
}

/**
 * The device's per-path answer to one attribute of a write request.
 */
export interface AttributeWriteStatus {
    endpoint: number;
    cluster: number;
    attribute: number;
    /** Matter Core § 8.10 interaction status; `0` is success. */
    status: number;
}

/**
 * Asks for an interaction to be sent as a timed one (Matter Core § 8.7): the controller precedes it
 * with a `TimedRequest` carrying `timedInteractionTimeoutMs`, waits for the device's status response,
 * and must then deliver the interaction itself inside that window or the device rejects it.
 *
 * Omitted, the controller sends the interaction untimed unless the command or attribute requires
 * timed interaction on its own.
 *
 * The field is a `uint16` on the wire (§ 10.6.11's `TimedRequestMessage`). Zero, a value outside that
 * range, or a fractional one, is refused by every adapter before it issues anything.
 */
export interface TimedInteractionOptions {
    timedInteractionTimeoutMs?: number;
}

/**
 * One command of a {@link CertNodeApi.invokeBatch} request.
 */
export interface BatchCommandSpec {
    cluster: string | number;
    command: string;
    args?: object;
    /** Default 0, as {@link CertNodeApi.invoke}'s own endpoint argument. */
    endpoint?: number;
}

/**
 * The device's answer to one command of a {@link CertNodeApi.invokeBatch} request.
 */
export interface BatchCommandResult {
    /**
     * Position of the answered command in the request (Matter Core § 8.9.3's `CommandRef`, which the
     * device echoes). A device answering out of order — or not at all — is still attributable.
     */
    index: number;

    /** Interaction status; `0` is success. Absent when the device answered with a response payload. */
    status?: number;

    /** Cluster-specific status accompanying `status`, when the device sent one. */
    clusterStatus?: number;

    /** Response payload, for a command that has one. */
    data?: unknown;
}

export interface ReadAttributeOptions {
    /**
     * Whether the read is fabric-filtered (Matter Core § 8.9.2's `FabricFiltered` flag; default
     * true, the interaction-model default). Set false to read across all fabrics — a
     * fabric-scoped attribute like OperationalCredentials.fabrics otherwise returns only the
     * reading controller's own entry, useless for a multi-controller TC that must see fabrics it
     * didn't itself create.
     */
    fabricFiltered?: boolean;

    /**
     * Whether the read requires a session that permits payloads larger than the IPv6 MTU, which is a
     * session over TCP (Matter Core § 4.15.1).
     *
     * A hard requirement, not a preference: a controller that cannot establish such a session fails
     * the read, or refuses it naming `tcp-transport`, rather than reading over MRP
     * — so a step asking for one cannot pass on a transport it did not use. A broad read is the case
     * for it: the peer answers in a single report where MRP would have made it chunk.
     */
    largeMessage?: boolean;

    /**
     * The caller needs each entry's data version ({@link AttributeReadEntry.version}).
     *
     * A controller that cannot report versions declares the `data-versions` capability as a gap, so a step resting on
     * a version skips at its gate instead of failing. An adapter that can report them may fail a read whose answer
     * lacks the version of an entry, rather than answer without it.
     */
    dataVersions?: boolean;
}

/**
 * The transfer an initiator proposed in the `*Init` message a responder answered.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.22.5.1
 */
export interface BdxTransferProposal {
    /** Protocol version the initiator proposed, from the Transfer Control field's low nibble. */
    version: number;

    /** Driver modes the initiator offered; a responder chooses exactly one of those it set. */
    senderDrive: boolean;
    receiverDrive: boolean;
    asynchronousTransfer: boolean;

    /** Largest block, in bytes, the initiator said it can take. */
    maxBlockSize: number;

    /** Offset into the file the transfer is to start at, absent where the initiator named none. */
    startOffset?: number;

    /** The definite length proposed, absent where the initiator proposed an indefinite transfer. */
    definiteLength?: number;

    /**
     * File designator the initiator named, as the text its bytes carry. For an OTA download it is the
     * path out of the image URI the provider answered `QueryImage` with, `ota/<filename>`.
     */
    fileDesignator: string;

    /** Length of that designator in bytes, which is the message's own File Designator Length field. */
    fileDesignatorLength: number;
}

/**
 * What a responder granted in the `*Accept` message it answered a {@link BdxTransferProposal} with.
 *
 * Read back from the responder's own session rather than decoded from the wire, so a case whose DUT
 * *is* the responder states what the DUT sent rather than what the peer reports having received.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.22.5.2, § 11.22.5.3
 */
export interface BdxTransferAccept {
    /** Protocol version the responder chose, which may not be newer than the proposed one. */
    version: number;

    /** The one driver mode chosen, named as the proposal names them. */
    mode: "senderDrive" | "receiverDrive";

    /** Whether the responder granted asynchronous transfer. */
    asynchronousTransfer: boolean;

    /** Block size granted, which may not exceed the proposed maximum. */
    maxBlockSize: number;

    /**
     * The definite length granted, absent where the accept carried none.
     *
     * A `ReceiveAccept` carries no Range Control field of its own on the API surface: the flag is
     * derived from this length, so its presence *is* the definite-length bit the peer reads.
     */
    definiteLength?: number;
}

/**
 * The `QueryImage` a requestor sent this provider, as the provider received it (Matter Core
 * § 11.20.6.5.1).
 *
 * `protocolsSupported` and the optional fields are reported as the requestor set them, because a case
 * asserting on the DUT's answer has to be able to say what the answer was to.
 */
export interface OtaQueryImageRequestRecord {
    vendorId: number;
    productId: number;
    softwareVersion: number;
    protocolsSupported: number[];
    hardwareVersion?: number;
    location?: string;
    requestorCanConsent?: boolean;

    /** `MetadataForProvider` as hex, absent where the requestor sent none. */
    metadataForProvider?: string;
}

/** The `QueryImageResponse` this provider answered with (Matter Core § 11.20.6.5.2). */
export interface OtaQueryImageResponseRecord {
    /** `QueryStatus`, as the cluster enumerates it: 0 UpdateAvailable, 1 Busy, 2 NotAvailable, 3 DownloadProtocolNotSupported. */
    status: number;
    delayedActionTime?: number;
    imageUri?: string;
    softwareVersion?: number;
    softwareVersionString?: string;

    /** `UpdateToken` as hex, whose byte length is what the plan's 8–32 byte rule is about. */
    updateToken?: string;
    userConsentNeeded?: boolean;

    /** `MetadataForRequestor` as hex, absent where the provider sent none. */
    metadataForRequestor?: string;
}

/** One `QueryImage` a requestor sent this provider, with the answer it got. */
export interface OtaQueryImageExchange {
    request: OtaQueryImageRequestRecord;
    response: OtaQueryImageResponseRecord;

    /**
     * When the provider received the command, in milliseconds on the controller's monotonic clock.
     *
     * Only the difference between two exchanges means anything: it is how far apart the requestor
     * queried, measured on the side that received the queries (Matter Core § 11.20.3.2).
     */
    receivedAtMs: number;
}

/** One `ApplyUpdateRequest` a requestor sent this provider, with the answer it got (§ 11.20.6.5.3–4). */
export interface OtaApplyUpdateExchange {
    request: {
        /** `UpdateToken` as hex, which the plan compares with the one the `QueryImageResponse` carried. */
        updateToken: string;
        newVersion: number;
    };
    response: {
        /** `Action`: 0 Proceed, 1 AwaitNextAction, 2 Discontinue. */
        action: number;
        delayedActionTime: number;
    };

    /**
     * When the provider received the command, in milliseconds on the controller's monotonic clock, as
     * {@link OtaQueryImageExchange.receivedAtMs}.
     *
     * How far apart a requestor re-sent the request is what § 11.20.3.6 bounds after an
     * `AwaitNextAction`, and the provider is the only side that can time it.
     */
    receivedAtMs: number;
}

/** One `NotifyUpdateApplied` a requestor sent this provider (§ 11.20.6.5.5). */
export interface OtaNotifyUpdateAppliedRecord {
    /** `UpdateToken` as hex. */
    updateToken: string;
    softwareVersion: number;

    /**
     * When the provider received the command, in milliseconds on the controller's monotonic clock, as
     * {@link OtaQueryImageExchange.receivedAtMs}.
     *
     * Whether a requestor applied before or after some other command of the same update is what a case
     * about a deferral asks, and the order they arrive in is the only record of it.
     */
    receivedAtMs: number;
}

/**
 * Every OTA command the controller's provider answered during one served update, in the order it
 * answered them.
 *
 * A provider's own answer is not observable from outside it: the requestor's log says what it
 * received, and nothing says what the fields of the response were. So the cases whose DUT is the
 * provider read them here, and the requestor's log is what corroborates that they reached it.
 */
export interface OtaProviderExchanges {
    queryImage: OtaQueryImageExchange[];
    applyUpdate: OtaApplyUpdateExchange[];
    notifyUpdateApplied: OtaNotifyUpdateAppliedRecord[];
}

/**
 * One OTA image the controller served over BDX, and what its BDX session negotiated and moved.
 *
 * The controller answers a requestor's `ReceiveInit` here, so this is the sender's and responder's
 * own account: what it was asked for, what it granted, and how much it then sent.
 */
export interface OtaBdxTransfer {
    /** Endpoint on the controller that hosts the OTA provider which served the image. */
    providerEndpoint: number;

    /**
     * Operational node id the controller holds on the node's fabric, in the form
     * {@link ControllerAdapter.commission} answers with.
     *
     * A BDX image URI names this node as its authority, and the controller is the only side that can
     * state it: the requestor reads it out of the URI, so checking the URI against it there would be
     * checking the URI against itself. The URI's own rendering of it is the URI's business.
     */
    providerNodeId: CertNodeRef;

    /** Software version of the image staged and announced, one newer than the node reported. */
    softwareVersion: number;

    /** Size of the staged OTA file in bytes, which is the definite length the transfer carries. */
    fileSize: number;

    /** What the node proposed in the `ReceiveInit` that opened the transfer. */
    proposal: BdxTransferProposal;

    /** What the controller granted in the `ReceiveAccept` it answered with. */
    accept: BdxTransferAccept;

    /** Bytes the controller's BDX sender moved, counted by the sending flow itself. */
    transferredBytes: number;

    /**
     * Whether the node asked to apply what it downloaded and this provider allowed it, which is the
     * end of the OTA exchange as far as the node is concerned.
     *
     * A transfer can complete without it — a node may decide the image is not for it after all — so
     * this is reported rather than being a condition of serving.
     */
    applyAcknowledged: boolean;

    /**
     * How long the record was kept open after the OTA exchange settled, in milliseconds: at least what
     * {@link ServeOtaUpdateOptions.observeAfterMs} asked for, and zero where it was absent.
     *
     * A claim that the node sent nothing holds only for the window this covers, so a step making one
     * records this rather than trusting that any time passed at all.
     */
    observedMs: number;

    /**
     * The OTA commands the controller's own provider answered while serving this image.
     *
     * A copy taken when this resolved, covering this served update alone: the record is opened afresh
     * for each call, and an answer the provider gives afterwards cannot reach a case still holding
     * this one.
     */
    exchanges: OtaProviderExchanges;
}

/**
 * An answer the controller's OTA provider gives in place of the one it would compute.
 *
 * A plan step may be about an answer the provider gives only in a state the harness cannot arrange —
 * `Busy` while consent is outstanding, an `ApplyUpdateResponse` deferring the apply, an offer a
 * requestor must refuse. Where the controller is the DUT, the case proves that the cluster server
 * states these the way the specification requires; where the controller is the TH, that the requestor
 * acts on them. An absent field leaves the provider's own answer standing, except as {@link status}
 * describes for a scripted `UpdateAvailable`.
 */
export interface OtaScriptedQueryAnswer {
    /**
     * `QueryStatus` to answer with, in place of the provider's own (§ 11.20.6.5.2).
     *
     * A scripted `UpdateAvailable` (0) offers an image the provider does not hold, so a node that starts
     * the transfer is refused. Its mandatory fields are filled for a conformant offer unless
     * {@link softwareVersion} or {@link imageUri} state otherwise, which is how a case offers an update
     * the node must turn down.
     */
    status?: number;

    /** `DelayedActionTime` in seconds, which a `Busy` answer carries. */
    delayedActionTime?: number;

    /** `UserConsentNeeded` to set on the answer the provider computed. */
    userConsentNeeded?: boolean;

    /** `SoftwareVersion` of a scripted `UpdateAvailable`; absent, one newer than the node reported. */
    softwareVersion?: number;

    /** `ImageURI` of a scripted `UpdateAvailable`; absent, a BDX URI naming the provider. */
    imageUri?: string;
}

/**
 * An `ApplyUpdateResponse` the provider is to give (§ 11.20.6.5.4).
 *
 * Each action reaches the requestor a different way, because what the provider must be left believing
 * differs. `AwaitNextAction` (1) the provider has no path of its own to, so it is stated directly and
 * its side effects are suppressed — the requestor's next attempt needs the image it already
 * downloaded. `Discontinue` (2) it does have a path to, so the controller withdraws the update's
 * consent and lets the provider refuse for itself, which keeps the state it is left in agreeing with
 * the answer the requestor received. `Proceed` (0) is the provider's own successful path, so it runs
 * and only {@link delayedActionTime} is laid over what it answered: a scripted `Proceed` that
 * bypassed it would allow an apply the provider does not know it allowed. Anything else leaves the
 * provider's own answer.
 */
export interface OtaScriptedApplyAnswer {
    /** `Action`: 0 Proceed, 1 AwaitNextAction, 2 Discontinue. */
    action?: number;

    /**
     * `DelayedActionTime` in seconds.
     *
     * A stated `AwaitNextAction` carries it as written. With `Proceed` it replaces the zero the
     * provider answers, which is how a case asks the requestor to defer an apply it has allowed; the
     * provider still refuses an update it holds no consent for, and this is not laid over that
     * refusal.
     */
    delayedActionTime?: number;
}

/**
 * Answers the controller's provider gives to the next commands it receives, in order.
 *
 * One entry per command; once a list is spent the provider answers for itself again, which is how a
 * case scripts the first answer and lets the real one follow.
 */
export interface OtaProviderScript {
    queryImage?: OtaScriptedQueryAnswer[];
    applyUpdate?: OtaScriptedApplyAnswer[];
}

/** Options for {@link CertNodeApi.announceOtaProvider}. */
export interface AnnounceOtaProviderOptions {
    /** How long to wait for the node's own `QueryImage` once it has been announced to. */
    timeoutMs?: number;

    /**
     * Whether the node is expected to query the announced provider. Absent, it is.
     *
     * Only the controller's own provider can be waited for, so this has no effect at all where
     * {@link provider} names another node: that node answers the query, and nothing of the exchange
     * passes through this controller. A node that never queries rejects rather than leaving the step
     * to assert over an empty record.
     */
    expectQuery?: boolean;

    /**
     * Another commissioned node to name as the provider, rather than the controller itself.
     *
     * This is the administrator's role: the controller tells a requestor where to update from, and the
     * two nodes deal with each other afterwards. The provider's endpoint is resolved from what the
     * controller holds for that node.
     */
    provider?: CertNodeRef;

    /**
     * `AnnouncementReason` to send: 0 SimpleAnnouncement, 1 UpdateAvailable, 2 UrgentUpdateAvailable.
     *
     * Absent, `UpdateAvailable`, which asks the requestor to query now. A simple announcement leaves it
     * free to wait out its own query interval, so a case waiting on the query has to say it means that.
     */
    announcementReason?: number;

    /**
     * How long to keep recording, in milliseconds, for a case asserting what the node did *not* send in
     * that window. It starts once the node's `QueryImage` was answered, or at the announcement where
     * {@link expectQuery} is `false`.
     *
     * Absent, the record is read at once. Where {@link provider} names another node there is no record
     * to keep, so nothing is waited for.
     */
    observeMs?: number;
}

/** The `AnnounceOTAProvider` a controller sent, as the fields it put on the wire (§ 11.20.7.6). */
export interface OtaAnnouncementRecord {
    /** `ProviderNodeID`, in the form {@link ControllerAdapter.commission} answers with. */
    providerNodeId: CertNodeRef;

    /**
     * `VendorID`: the announcing controller's vendor id as it would appear in its Basic Information cluster. A
     * controller without that cluster sends its commissioner (admin) vendor id.
     *
     * @see {@link MatterSpecification.v161.Core} § 11.20.7.6.1.2
     */
    vendorId: number;

    /** `AnnouncementReason`: 0 SimpleAnnouncement, 1 UpdateAvailable, 2 UrgentUpdateAvailable. */
    announcementReason: number;

    /** `Endpoint` on the provider node that carries the OTA provider cluster. */
    endpoint: number;
}

/** What {@link CertNodeApi.announceOtaProvider} sent, and what the announced provider then answered. */
export interface OtaAnnouncement {
    announcement: OtaAnnouncementRecord;

    /**
     * What the controller's own provider answered afterwards, empty where another node was announced:
     * the requestor deals with that node directly, and nothing of the exchange passes through here.
     */
    exchanges: OtaProviderExchanges;

    /**
     * How long the record was kept open after the point {@link AnnounceOtaProviderOptions.observeMs}
     * counts from, in milliseconds: at least what was asked for, and zero where nothing was observed —
     * no `observeMs`, or another node announced as the provider. A claim that nothing arrived in a
     * window holds only for the window this covers.
     */
    observedMs: number;
}

/** Options for {@link CertNodeApi.serveOtaUpdate}. */
export interface ServeOtaUpdateOptions {
    /**
     * How long the whole exchange may take — the announcement, the node's `QueryImage`, and the BDX
     * transfer that follows. Expiry rejects; there is no partial result, because a transfer that did
     * not happen is the failure a BDX case exists to catch.
     */
    timeoutMs?: number;

    /**
     * Whether the node is expected to ask to apply what it downloaded, which is the last thing it
     * needs from the provider.
     *
     * Where it will not ask, waiting for it only delays the caller: chip's `ota-requestor-app` treats
     * the download as the end of the update unless started with `--autoApplyImage`, and chip's own
     * certification material starts it without that flag for the download cases (`Test_TC_SU_3_3`).
     * Absent, the node is expected to ask.
     */
    expectApply?: boolean;

    /**
     * How long to wait for the node's `ApplyUpdateRequest` once the transfer is complete.
     *
     * The request follows the last block immediately, so the default covers the two rather than a
     * node that decided against applying. A case whose provider defers the apply names the delay it
     * asked for plus room for the exchange that follows.
     */
    applyTimeoutMs?: number;

    /**
     * How long to keep recording after the OTA exchange settles, in milliseconds, for a case asserting
     * what the node did *not* send in that window.
     *
     * The waits above end on what the *provider* decided — it allowed an apply, or it refused one —
     * which a node it refused has not yet had time to react to. A case reading
     * the record at that point states what the node had not done yet rather than what it did not do, so
     * a case whose claim is a negative names the window here and checks
     * {@link OtaBdxTransfer.observedMs} against it.
     */
    observeAfterMs?: number;

    /**
     * How long to wait, once the apply was allowed, for the node's `NotifyUpdateApplied`, in
     * milliseconds.
     *
     * A node sends it once it runs the new version, so the wait covers the node restarting and
     * connecting back to the provider. Absent, the update ends at the apply. A node that never sends it
     * leaves {@link OtaProviderExchanges.notifyUpdateApplied} empty rather than rejecting, so a case can
     * record that as its own failure.
     */
    notifyAppliedTimeoutMs?: number;
}

/**
 * One live session a controller holds with a node.
 *
 * Held state, like {@link ClientEndpointEntry}: the controller's own view of a session it
 * established, which is the only side that can say whether the session *permits* a large payload —
 * a peer can only be observed carrying one.
 *
 * A controller may hold several sessions with one node at once, one per transport, so every claim
 * here is about the session {@link id} names. A case that reasoned about "the session" instead would
 * be answered by whichever session happened to be newest: a check for a severed session's absence
 * would pass on a sibling that was never severed, and a check for a large-payload session would fail
 * on a sibling that never claimed to be one.
 */
export interface CertSessionInfo {
    /**
     * The controller's own id for this session, unique among the sessions it holds with this node.
     *
     * This is the handle every other session operation takes: a step captures it once and names it
     * afterwards, rather than re-deriving which session it meant.
     */
    id: number;

    /** Transport beneath the session, as the controller's own channel reports it. */
    transport: "tcp" | "udp" | "ble";

    /**
     * Whether the session permits payloads larger than the IPv6 MTU — the property a case asserting
     * "the session allows large payloads" is about.
     */
    largePayload: boolean;

    /**
     * The session channel's payload ceiling, in bytes.
     *
     * For TCP the 4-byte length header does not count against it, as for MAX_TCP_MESSAGE_SIZE.
     */
    maxPayloadSize: number;
}

/**
 * What the controller's ICD Check-In client accepted from one node, in arrival order.
 *
 * A Check-In the client drops leaves no entry, so a step asserting a refusal checks that none arrived beside the
 * controller's own log.
 */
export type CertIcdEvent =
    | { kind: "checkIn"; counter: number }
    | {
          kind: "keyRefresh";

          /** The key the client re-registered with. */
          key: Uint8Array;

          /** The `ICDCounter` the node answered the re-registration with, the new key's starting value. */
          counterStart: number;
      };

/** What {@link CertIcdClientApi.register} sent, and what the node answered. */
export interface CertIcdRegistration {
    key: Uint8Array;

    /** The controller's own node id, which it sends as both `CheckInNodeID` and `MonitoredSubject`. */
    nodeId: bigint;

    icdCounter: number;
}

/**
 * The controller as the ICD Check-In client of one node.
 *
 * @see {@link MatterSpecification.v161.Core} § 4.22
 * @see {@link MatterSpecification.v161.Core} § 9.15.2, § 9.16
 */
export interface CertIcdClientApi {
    /**
     * Sends `RegisterClient` with this controller as Check-In target and monitored subject, and resolves with what it
     * sent (the key, and its own node id as `CheckInNodeID` and `MonitoredSubject`) and the `ICDCounter` the node
     * answered.
     */
    register(options?: { allowMultiAdmin?: boolean }): Promise<CertIcdRegistration>;

    /**
     * Sends `UnregisterClient` with the controller's node id as `CheckInNodeID` and its current key as
     * `VerificationKey`. Rejects without sending anything when the controller holds no registration with the node.
     */
    unregister(): Promise<void>;

    /**
     * Sends `StayActiveRequest` asking the node to stay active for `durationMs`, and resolves with the
     * `PromisedActiveDuration` in milliseconds the node answered.
     */
    stayActive(durationMs: number): Promise<number>;

    /**
     * Ends the controller's own subscription to the node and keeps it from subscribing again. An ICD sends Check-In
     * messages only to a registered client without an active subscription, so a step waiting for one has to drop it
     * first; and a controller auto-registers with a LIT node only while subscribed.
     */
    stopSubscription(): Promise<void>;

    /** Everything recorded since the controller first handed out this client for the node. */
    events(): CertIcdEvent[];

    /**
     * Resolves with the first event of `kind` at index `from` or later in {@link events}, and that index, and rejects
     * once `timeoutMs` passes without one.
     */
    waitFor<K extends CertIcdEvent["kind"]>(
        kind: K,
        from: number,
        timeoutMs: number,
    ): Promise<{ event: Extract<CertIcdEvent, { kind: K }>; index: number }>;
}

/**
 * Controller-side view of a single commissioned node.
 *
 * A method whose controller cannot express the requested operation throws
 * {@link UnsupportedByControllerError} rather than performing part of the interaction and returning
 * a partial result; a step that needs the capability declares it (see {@link ControllerCapability}), so it is
 * skipped before it runs where the controller lacks it.
 */
export interface CertNodeApi {
    invoke(
        cluster: string | number,
        command: string,
        args?: object,
        endpoint?: number,
        options?: TimedInteractionOptions,
    ): Promise<unknown>;

    /**
     * Invokes several commands in one request, an `InvokeRequests` list of more than one `CommandDataIB`, each
     * carrying its own `CommandRef` so the device's answers stay attributable.
     *
     * Results come back in **arrival** order, each naming the request position it answers, because that
     * order is itself evidence: TC-IDM-1.3 has the device answer a two-command batch in reverse, and in
     * separate response messages, and a step proving it needs to see what arrived when. A controller that
     * cannot see the arrival order returns them in request order and lacks `batch-arrival-order`.
     *
     * A command the device never answers yields `Status.NoCommandResponse` (0xcc) rather than being
     * omitted, so a step distinguishes "answered with a failure" from "not answered at all". Unlike
     * {@link invoke}, a failure status is reported rather than thrown — the whole point of the batch is
     * that its commands fail independently.
     *
     * A controller with no batch-invoke support lacks `batch-invoke` and throws {@link UnsupportedByControllerError}
     * (see {@link CertNodeApi}'s own doc for the general contract).
     *
     * @see {@link MatterSpecification.v161.Core} § 8.8.2
     */
    invokeBatch(commands: BatchCommandSpec[], options?: TimedInteractionOptions): Promise<BatchCommandResult[]>;

    readAttribute(path: AttributePathSpec, options?: ReadAttributeOptions): Promise<unknown>;

    /**
     * Reads several attribute paths in one request.
     *
     * A step needing the data versions of two clusters (TC-IDM-3.1 step 15) must obtain them from a
     * single `ReadRequest`, which is what the plan's procedure describes; issuing one read per cluster
     * would exercise a different interaction.
     *
     * A concrete path the device answers with a status **rejects**, matching {@link readAttribute}; a
     * wildcard path's statuses are per-item results of the expansion and are dropped.
     */
    readAttributes(paths: AttributePathSpec[], options?: ReadAttributeOptions): Promise<AttributeReadEntry[]>;
    writeAttribute(path: AttributePathSpec, value: unknown, options?: TimedInteractionOptions): Promise<void>;

    /**
     * Writes several attributes in one request, optionally on every endpoint (a path without `endpoint`, the only
     * wildcard a write path may carry) or conditional on a data version.
     *
     * Unlike {@link writeAttribute}, a rejected path is reported rather than thrown, so the step
     * decides which statuses it expected.
     *
     * A wildcard-endpoint path yields a status only for the attributes actually written: the device expands it to the
     * endpoints that have the attribute and discards, silently, each one it may not write. A path missing from the
     * result was therefore not written — it is not a protocol failure, and a step that needs to know an attribute
     * changed reads it back.
     *
     * An adapter whose controller cannot express the write throws {@link UnsupportedByControllerError} naming the
     * capability it lacks or does not offer, among them `multi-path-write`, `mixed-version-write`,
     * `typed-list-write-with-others` and `many-paths-per-request` (see {@link CertNodeApi}'s own doc for the general
     * contract).
     *
     * @see {@link MatterSpecification.v161.Core} § 8.9.2.7, § 8.7.3.2
     */
    writeAttributes(entries: AttributeWriteEntry[]): Promise<AttributeWriteStatus[]>;
    /**
     * Subscribes to `path`, resolving with the priming value (concrete path) or the priming entries
     * (wildcard path); later reports reach `opts.onUpdate`.
     *
     * A concrete path the device answers with a status **rejects**: the step asked to be notified about
     * that attribute and never will be, so resolving would only defer the failure until the step's own
     * report budget ran out. A wildcard path is different — the subscription exists, and a per-path
     * status is one item of its expansion rather than the subscription failing — so those statuses do
     * not reject; the entries carry only the values.
     *
     * Every adapter must agree on this: a step that fails under one controller and passes under another
     * is supposed to mean an interop finding, so a difference between adapters manufactures that signal
     * out of nothing.
     */
    subscribe(path: AttributePathSpec, opts: SubscribeOptions): Promise<unknown>;

    /**
     * Subscribes to every attribute `paths` selects in one request, resolving with the priming report's entries;
     * later reports reach `opts.onUpdate`, each naming its attribute.
     *
     * Rejects on a concrete path's status for the same reason {@link subscribe} does; a wildcard path's statuses
     * are dropped. An empty `paths` throws `ImplementationError`.
     *
     * @see {@link MatterSpecification.v161.Core} § 8.5
     */
    subscribeAttributes(paths: AttributePathSpec[], opts: SubscribeAttributesOptions): Promise<AttributeReadEntry[]>;

    /**
     * Reads every event `paths` selects in one request (Matter Core § 8.4).
     *
     * A concrete path the device answers with a status **rejects**, matching {@link readAttribute}: the
     * step asked for that event and got none. A wildcard path's statuses are per-item results of the
     * expansion instead, so those are dropped and whatever data arrived is returned.
     *
     * A node with no records for a selected path answers with neither data nor a status, so an empty
     * result is a successful read, not a failure.
     */
    readEvents(paths: EventPathSpec[], options?: ReadEventOptions): Promise<EventReadEntry[]>;

    /**
     * Subscribes to every event `paths` selects (Matter Core § 8.5), resolving with the priming
     * report's events; later reports reach `opts.onUpdate`.
     *
     * Rejects on a concrete path's status for the same reason {@link subscribe} does.
     */
    subscribeEvents(paths: EventPathSpec[], opts: SubscribeEventOptions): Promise<EventReadEntry[]>;

    /**
     * Every event `paths` selects that the node reports, through the subscription the controller already
     * sustains rather than one of this call's own.
     *
     * A subscription of its own is a second session, and a controller drops every session to a peer the
     * moment that peer reports `ShutDown` — so what the peer is still flushing arrives on a session its
     * controller has forgotten and is discarded. Observing through the sustained subscription is what
     * lets a case still see what a peer reports on its way down. An observation spans the restart that
     * follows for a peer that keeps numbering its events across it, as the specification requires, but
     * reports nothing until the controller's subscription is live again: the controller resubscribes, or
     * the peer resumes the subscription itself.
     *
     * A case whose subject is the subscribe request itself uses {@link subscribeEvents} instead.
     *
     * Resolves with the events a {@link readEvents} of `paths` answers with, and reports later ones to
     * {@link ObserveEventOptions.onUpdate}.
     *
     * A controller that keeps such a subscription only when the case declares the `sustained-subscription`
     * capability refuses this, {@link clientEndpoints} and {@link clientAttribute} with
     * {@link UnsupportedByControllerError} otherwise.
     * A node commissioned with {@link CommissioningTarget.withoutSubscription} has no such subscription, and a
     * controller that cannot answer without one throws `ImplementationError` for it.
     *
     * The two sides do not see quite the same thing: the events this answers with come off the wire,
     * while the later ones reach the controller's own client first, which drops an event it cannot name
     * in its model or whose cluster the endpoint does not carry. A path the model does not describe can
     * therefore appear in the answer and never again — {@link subscribeEvents} reports such a path.
     *
     * @see {@link MatterSpecification.v161.Core} § 7.14.1.1
     */
    observeEvents(paths: EventPathSpec[], opts: ObserveEventOptions): Promise<EventReadEntry[]>;

    /**
     * The endpoints the controller holds for this node, from its own state rather than from a read.
     *
     * See {@link ClientEndpointEntry} for why the distinction matters. A controller that keeps no
     * device list of its own refuses with {@link UnsupportedByControllerError}.
     */
    clientEndpoints(): Promise<ClientEndpointEntry[]>;

    /**
     * The value the controller holds for `path`, from its own state rather than from a read, and
     * `undefined` where it holds none.
     *
     * As {@link clientEndpoints}, and refused the same way.
     */
    clientAttribute(path: ClientAttributePath): Promise<unknown>;

    /**
     * Every live session the controller holds with this node, in no particular order, and empty when
     * it holds none.
     *
     * As {@link clientEndpoints}, and refused the same way — a controller that does not expose its own
     * session state throws {@link UnsupportedByControllerError}. A session the controller can no longer
     * describe (its channel already detached) is omitted rather than reported half-known.
     */
    sessions(): Promise<CertSessionInfo[]>;

    /**
     * The controller as this node's ICD Check-In client. The same object is returned for the node every time, so
     * what it recorded survives from one step to the next, until the node is commissioned anew.
     *
     * A controller that cannot act as a Check-In client throws {@link UnsupportedByControllerError}.
     */
    icdClient(): CertIcdClientApi;

    /**
     * Drop the transport connection beneath the session {@link CertSessionInfo.id} names, without
     * closing the session first, so the peer sees the connection go rather than a `CloseSession`.
     *
     * This is what "the TH closes the TCP connection" asks for: a session close would tell the peer
     * to forget the session, which is the case's own expected *outcome* and so cannot be its stimulus.
     *
     * Naming the session is what makes the operation unambiguous when the controller holds more than
     * one. A controller that cannot reach into its own sessions at all refuses with
     * {@link UnsupportedByControllerError}; being handed an id it does not hold, or one whose transport
     * has no connection to sever, is a *state* error and fails rather than refusing — a step that
     * reached either has already established something untrue about the session it captured.
     *
     * The session names the target; the *connection* is what goes. Where a transport shares one
     * connection between sessions, every session on it drops — so a case needing one session to
     * survive the sever must not assume this touches only the one it named.
     */
    severTransportConnection(sessionId: number): Promise<void>;

    /**
     * Stages an OTA image applicable to this node, announces the controller to it as an OTA provider,
     * and resolves once the node has pulled the image over BDX.
     *
     * This is what puts the controller in the BDX **sender and responder** role the BDX plans give
     * their DUT: the node opens the transfer with a `ReceiveInit` and the controller answers it. The
     * image is derived from what the controller already holds about the node — its vendor, product
     * and software version — so it is applicable by construction rather than by a constant a test
     * would have to keep in step with the subject.
     *
     * Resolves only for a transfer that completed. A node that never asked, one answered
     * `NotAvailable`, and one whose transfer stalled all reject, so a case cannot pass on an OTA
     * flow that never moved a byte.
     *
     * A controller with no OTA provider of its own refuses with {@link UnsupportedByControllerError}
     * (see {@link CertNodeApi}'s own doc for the general contract).
     */
    serveOtaUpdate(options?: ServeOtaUpdateOptions): Promise<OtaBdxTransfer>;

    /**
     * Invokes `AnnounceOTAProvider` on this node, naming the controller's own OTA provider, and
     * reports what that provider then answered.
     *
     * Unlike {@link serveOtaUpdate} this stages nothing, which is what makes it the way to observe a
     * provider with no image to offer: the node queries, and the provider answers `NotAvailable` out
     * of its own catalog rather than out of a state the case arranged.
     */
    announceOtaProvider(options?: AnnounceOtaProviderOptions): Promise<OtaAnnouncement>;

    /**
     * Has the controller's own OTA provider answer the next commands as `script` says.
     *
     * Replaces whatever a previous call installed, and an empty script clears it. The answers the
     * provider then gave are reported the same way its own are, so a step asserts on what went on the
     * wire rather than on what it asked for.
     */
    scriptOtaProvider(script: OtaProviderScript): Promise<void>;

    openCommissioningWindow(opts: {
        timeout: number;
        enhanced: boolean;
    }): Promise<{ manualPairingCode?: string; qrPairingCode?: string }>;
    decommission(): Promise<void>;

    /**
     * Replaces this node's operational certificate (NOC) with one the controller issues for a new operational key pair,
     * keeping the node ID and fabric.
     *
     * Over CASE, the controller arms the fail-safe, sends CSRRequest with IsForUpdateNOC set, issues a NOC for the
     * returned CSR, sends UpdateNOC, opens a new CASE session and sends CommissioningComplete. Resolves once
     * CommissioningComplete answered with success, or once a later read shows that a CommissioningComplete whose answer
     * was lost took effect. Rejects where any of these steps fails. A rejection does not prove that the node holds its
     * previous certificate: another operation of the same fabric may have committed the new one, or the outcome may be
     * unknown.
     *
     * Present where the controller can issue a certificate for a node it commissioned; a step that needs it declares
     * `noc-update` (see {@link ControllerCapability}).
     *
     * @see {@link MatterSpecification.v161.Core} § 11.18.6.9
     */
    updateOperationalCertificate?(): Promise<void>;

    /**
     * The operational mDNS instance name (`<compressed-fabric-id>-<node-id>._matter._tcp.local`) this node
     * advertises on the fabric it was commissioned onto — the same value matter.js's own advertiser computes
     * via `getOperationalDeviceQname` (`@matter/protocol`). A network check (see
     * `support/chip-testing/src/cert/mdns-check.ts`) uses this to attribute an operational SRV record to this
     * specific node rather than to whatever else is advertising `_matter._tcp` on the network.
     */
    operationalMdnsInstanceName(): Promise<string>;
}

/**
 * Thrown by a {@link ControllerAdapter} (or a {@link CertNodeApi} it returns) whose underlying
 * controller cannot express the requested operation — e.g. a {@link CertNodeApi.writeAttributes}
 * request chip-tool has no single command for.
 *
 * Raise this before the operation has any observable effect (a commission, a write, a recorded
 * check).
 *
 * Every refusal names the {@link ControllerCapability} it stands for, and is never a step outcome: the
 * implementation declares that capability as a gap or out of scope, so a step or test case that declares it is
 * skipped before it runs, and a refusal that still reaches the step runner means a declaration is missing on one
 * side. The runner reports that as a framework error, whatever the step already did. A step must never take this
 * error for an outcome of the device.
 *
 * `detail` says why the controller lacks the capability; an implementation passes the reason it registered.
 */
export class UnsupportedByControllerError extends Error {
    constructor(
        readonly operation: string,
        readonly controller: string,
        detail: string,
        readonly capability: ControllerCapability,
    ) {
        super(`not implementable on controller "${controller}": ${operation} — ${detail}`);
    }
}

/**
 * A controller identity participating in a cert test (e.g. "dut", "th_cr2").
 *
 * Pure interface: no matter.js type ever crosses this boundary, only plain string/number addressing
 * and plain data. Implementations wrap a real controller stack (see
 * `support/chip-testing/src/cert/InProcessControllerAdapter.ts`) but this package must stay free of
 * that dependency.
 */
export interface ControllerAdapter {
    id: string;
    start(): Promise<void>;
    close(): Promise<void>;

    /**
     * Names the build of an external controller this adapter drives (a version, the entry point it was started
     * from), so the evidence of a run says which build produced it. Read after {@link start}; absent for a controller
     * that runs in the test process, whose build is the matter.js commit the record already carries.
     */
    readonly build?: Record<string, string>;
    commission(target: CommissioningTarget): Promise<CertNodeRef>;

    /**
     * What the controller itself reads out of a QR onboarding payload, so a step asserts on the
     * controller's own parse rather than on one the step performed for it. Rejects a payload the
     * controller would refuse to commission from.
     */
    parseQrPayload(code: string): Promise<OnboardingPayloadFields>;

    /**
     * {@link parseQrPayload} for the digits of a manual pairing code. Separate because the two code
     * forms carry different fields: a manual code has only the 4-bit discriminator, states no
     * discovery capabilities, and names a vendor and product only in its 21-digit form.
     *
     * How much a controller validates while reading is its own: matter.js's codec applies § 5.1's
     * rules and refuses a code it would not commission from, where chip-tool's `parse-setup-payload`
     * reports the fields of any code its parser can decode. Assert a refusal through
     * {@link commission}, which every controller judges, rather than through this.
     */
    parseManualPairingCode(code: string): Promise<ManualPairingCodeFields>;

    /**
     * The commissionable nodes the controller finds through DNS-SD, without commissioning any of them.
     *
     * Each controller looks for as long as its own discovery does, and reports what it found then: matter.js for a
     * fixed window, matterjs-server for the window its `discover_commissionable_nodes` command uses, chip-tool until
     * its 30-second command timeout. A filter narrows the search where the controller can apply one; a controller that
     * cannot reports every node it found, so a caller still selects the node it is looking for. Where the controller
     * found nothing, resolves with an empty list, or rejects where the controller reports such a search as a failure
     * (chip-tool).
     *
     * Present where the controller can discover without commissioning; a step that needs it declares
     * `commissionable-discovery` (see {@link ControllerCapability}).
     *
     * @see {@link MatterSpecification.v161.Core} § 4.3.1
     */
    discoverCommissionableNodes?(filter?: CommissionableNodeFilter): Promise<DiscoveredCommissionableNode[]>;

    node(ref: CertNodeRef): CertNodeApi;

    /**
     * Addresses a group rather than a node, for a case whose subject is the groupcast itself
     * (TC-SC-5.3 step 5). The fabric's group key set and the group's membership are established by
     * ordinary unicast commands first; this only decides how the command that follows is addressed.
     */
    group(groupId: number): CertGroupApi;

    /**
     * Present only where the adapter was built with {@link ControllerAdapterOptions.webRtcRequestor}
     * and the controller can host the cluster.
     */
    webRtcRequestor?: WebRtcRequestorApi;

    /**
     * Device attestation as this controller judges it.
     *
     * Present only where the adapter was built with {@link ControllerAdapterOptions.attestation}.
     */
    attestation?: AttestationApi;

    log: LogFollower;
}

/**
 * Controller-side view of a group, which is a destination rather than a node: a groupcast is
 * unacknowledged and carries no response, so there is nothing to read back and no status to await.
 * What a step proves about one is proved from the sender's log and from the receiver's later state.
 *
 * @see {@link MatterSpecification.v161.Core} § 4.16
 */
export interface CertGroupApi {
    /**
     * Installs the key material the sender needs, which is the other half of the key set a step writes
     * to the device: a groupcast is encrypted with the group key, so a controller that only told the
     * device about the key cannot send one (Matter Core § 4.16.2).
     *
     * The plan has the controller *generate* this key, so a case provisions itself here with the same
     * key set it writes to the device. The key set must be the one {@link ControllerAdapterOptions.groups} declares
     * for this group; a controller refuses any other.
     */
    defineKeySet(keySet: GroupKeySetSpec): Promise<void>;

    /**
     * No endpoint: a group command's path names only the cluster and command, and the endpoints it
     * reaches are the ones the group's own membership names (Matter Core § 8.2.5.1).
     */
    invoke(cluster: string | number, command: string, args?: object): Promise<void>;
}

/**
 * The fields of a `GroupKeySetStruct` a cert test provisions on both sides.
 *
 * @see {@link MatterSpecification.v161.Core} § 11.2.5.4
 */
export interface GroupKeySetSpec {
    groupKeySetId: number;
    groupKeySecurityPolicy: number;
    /** The 16-byte epoch key, as the caller's own byte type renders it. */
    epochKey0: AllowSharedBufferSource;
    epochStartTime0: bigint;
}

/**
 * An onboarding payload's fixed fields, as {@link ControllerAdapter.parseQrPayload} reports them.
 *
 * @see {@link MatterSpecification.v161.Core} § 5.1.3.1
 */
export interface OnboardingPayloadFields {
    version: number;

    /** Absent where the payload states nothing, which § 2.5.2 / § 2.5.3 write as 0. */
    vendorId?: number;
    productId?: number;

    /** 0 standard, 1 user intent, 2 custom (§ 5.1.3.1 Table 59). */
    flowType: number;

    /** § 5.1.3.1 Table 60's bitmask, as it appears on the wire. */
    discoveryCapabilities: number;

    /** The full 12-bit form; a QR payload never carries the manual code's 4-bit one. */
    discriminator: number;

    passcode: number;
}

/**
 * A manual pairing code's fields, as {@link ControllerAdapter.parseManualPairingCode} reports them.
 *
 * @see {@link MatterSpecification.v161.Core} § 5.1.4.1
 */
export interface ManualPairingCodeFields {
    /** § 5.1.4.1 Table 62's 4-bit form, the 4 most significant bits of the device's discriminator. */
    shortDiscriminator: number;

    passcode: number;

    /** Present only in the 21-digit form, which sets `VID_PID_PRESENT`. */
    vendorId?: number;
    productId?: number;
}

/** What {@link ControllerAdapter.discoverCommissionableNodes} asks the controller to look for. */
export interface CommissionableNodeFilter {
    /** The 12-bit discriminator of the `_L` commissioning subtype (§ 4.3.1.3). */
    longDiscriminator?: number;
}

/**
 * A commissionable node as {@link ControllerAdapter.discoverCommissionableNodes} reports it: the values of its DNS-SD
 * advertisement, as the controller read them.
 *
 * @see {@link MatterSpecification.v161.Core} § 4.3.1
 */
export interface DiscoveredCommissionableNode {
    /** The DNS-SD service instance name. */
    instanceName: string;

    /** The `D` TXT key (§ 4.3.1.5). */
    longDiscriminator: number;

    /** From the `VP` TXT key (§ 4.3.1.6); absent where the node states none. */
    vendorId?: number;
    productId?: number;

    /** The `CM` TXT key (§ 4.3.1.7). */
    commissioningMode: number;
}

/**
 * How a controller reaches its peers. `"tcp"` asks for a TCP-backed session, which a large-payload
 * interaction requires; omitted, a controller keeps the transport every other TC's evidence and
 * timing were written against.
 */
export type ControllerTransport = "tcp";

/** What a test asks of the controller before it starts. */
export interface ControllerAdapterOptions {
    transport?: ControllerTransport;

    /**
     * Hosts a WebRTC transport requestor cluster on the controller, which a case whose peer initiates
     * signaling needs: a provider answers a solicited offer by invoking `Offer` back on the
     * controller, and a controller with no requestor cluster has nowhere for that command to land.
     *
     * Off by default. The cluster accepts signaling only for sessions the controller established
     * through {@link WebRtcRequestorApi}, so a controller that hosts it still refuses everything until
     * a case establishes one.
     *
     * Implies the transport the requestor's signaling needs: every WebRTC signaling command has the
     * Large Message quality, which requires a TCP session. A case does not also ask for
     * {@link ControllerAdapterOptions.transport}.
     *
     * @see {@link MatterSpecification.v161.Device} § 16.8
     */
    webRtcRequestor?: boolean;

    /**
     * Judges device attestation against a trust store and whatever revocation information the case
     * installs, rather than accepting what a test device presents.
     *
     * Off by default, because a cert device presents test certificates that a commissioner holding a
     * production trust policy has to refuse. With it on, the controller trusts the chip test roots and
     * nothing else, so an attestation a case expects to be refused is refused for the reason the case
     * is about.
     *
     * matterjs-server judges attestation by its own policy whether or not this is set; there it adds
     * {@link ControllerAdapter.attestation} only.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.2.3.1
     */
    attestation?: boolean;

    /**
     * The revocation set the case installs through {@link AttestationApi.installRevocations}, as the text of the
     * file the CHIP SDK's revocation-set tool writes. A controller that has to know it before it starts
     * (matterjs-server) is provisioned from this; the others install it when the case calls `installRevocations` and
     * refuse a set this does not declare, so every controller gets the set from one place.
     *
     * Needs {@link attestation}: a controller that does not judge attestation never consults it.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.2.4
     */
    revocationSet?: string;

    /**
     * The groups the controller sends on, each with the key set it encrypts with. A controller that has to know its
     * keys before it starts (matterjs-server) is provisioned from this; the others install a key set when the case
     * calls {@link CertGroupApi.defineKeySet} and refuse one this does not declare, so every controller gets the key
     * from one place.
     */
    groups?: readonly CertControllerGroup[];

    /**
     * Keeps the controller's own subscription to every node it commissions, active before `commission()` returns, so
     * what {@link CertNodeApi.clientEndpoints} and {@link CertNodeApi.clientAttribute} answer follows the node and
     * {@link CertNodeApi.observeEvents} has a subscription to report through. A change the node makes after
     * commissioning is then evidence the controller noticed on its own. A node commissioned with
     * {@link CommissioningTarget.withoutSubscription} gets none.
     *
     * The in-process controller keeps one whether or not this is set. matterjs-server keeps its own subscription to a
     * node off unless this is set, except while an OTA update or an ICD registration needs it. With it set, the server
     * refuses `subscribe` for the nodes the adapter commissioned.
     */
    sustainedSubscription?: boolean;
}

/**
 * A group the controller sends on and the key set it encrypts with.
 *
 * @see {@link MatterSpecification.v161.Core} § 4.16.2
 */
export interface CertControllerGroup {
    groupId: number;
    keySet: GroupKeySetSpec;

    /**
     * The multicast address the controller sends this group's messages to: the per-group address
     * `FF35:0040:FD<fabric id>00:<group id>` (`"perGroupId"`), or the site-local IANA address Groupcast uses
     * (`"ianaAddr"`). Absent, the per-group address.
     *
     * @see {@link MatterSpecification.v161.Core} § 2.5.6.2
     */
    addressPolicy?: "ianaAddr" | "perGroupId";
}

/** What a case can tell a controller about the certificates it will be shown. */
export interface AttestationApi {
    /**
     * Gives the controller revocation information, as a revocation set in the format the CHIP SDK's
     * revocation-set tool writes.
     *
     * A commissioner normally reads revocation from the DCL. A certification run is against a PKI the
     * DCL does not publish, so the set has to come from the case.
     *
     * The set must be the one {@link ControllerAdapterOptions.revocationSet} declares; a controller refuses any other.
     *
     * @see {@link MatterSpecification.v161.Core} § 6.2.4
     */
    installRevocations(revocationSet: string): Promise<void>;
}

/**
 * A new session a case asks the provider for, with `SolicitOffer` or `ProvideOffer`.
 *
 * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.1
 * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.3
 */
export interface WebRtcOfferRequest {
    /** The provider, as {@link ControllerAdapter.commission} named it. */
    peer: CertNodeRef;

    /** Provider endpoint. */
    endpoint: number;

    streamUsage: number;
    videoStreamId?: number | null;
    audioStreamId?: number | null;
}

/** A session the requestor cluster tracks, as it holds it. */
export interface WebRtcSessionRecord {
    id: number;
    videoStreamId: number | null;
    audioStreamId: number | null;
}

/**
 * An ICE candidate as the provider stated it, per RFC 8839's candidate-attribute.
 *
 * @see {@link MatterSpecification.v161.Cluster} § 11.4.5.4
 */
export interface WebRtcIceCandidate {
    candidate: string;
    sdpMid: string | null;
    sdpmLineIndex: number | null;
}

/** One signaling command the provider addressed at the controller's requestor cluster. */
export interface WebRtcSignalRecord {
    kind: "offer" | "answer" | "iceCandidates" | "end";

    /** The session id the provider named, which for a refusal is an id the controller does not track. */
    sessionId: number;

    /**
     * `"refused"` where the controller answered `NotFound` because it tracks no such session for this
     * peer and fabric. A case proving that refusal reads the id off this record rather than off the
     * peer's own log, which states the status without the id.
     *
     * Signaling refused before it reaches the cluster — a command whose fields break their own
     * constraints — is not recorded at all, so a case about one reads the controller's log instead.
     */
    outcome: "accepted" | "refused";

    /** Monotonic, for ordering records against each other rather than against wall-clock time. */
    at: number;

    /** The session description an accepted `offer` or `answer` carried, which a case feeds to its own peer connection. */
    sdp?: string;

    /** What an accepted `iceCandidates` carried. */
    candidates?: readonly WebRtcIceCandidate[];
}

/**
 * The controller's requestor-side view of WebRTC signaling, present when the adapter was built with
 * {@link ControllerAdapterOptions.webRtcRequestor}.
 */
export interface WebRtcRequestorApi {
    /** Endpoint the requestor cluster lives on, which a solicitation states as its originating endpoint. */
    readonly endpoint: number;

    /**
     * Sends `SolicitOffer` and resolves with the session id the provider allocated, once the requestor
     * holds that session.
     *
     * The provider's signaling for the new session can arrive before its response is processed: chip's
     * camera app sends its `Offer` from its local-SDP callback, which it schedules apart from the response.
     * Every implementation accepts that signaling: the in-process adapter holds unknown signaling from the provider
     * while it sends the request, and matterjs-server takes the same hold itself. Where the response names no
     * session id, it throws an error and holds no session for that solicitation.
     *
     * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.1
     */
    solicitOffer(request: WebRtcOfferRequest): Promise<number>;

    /**
     * Sends `ProvideOffer` for a new session. Same contract as {@link solicitOffer}: the provider may
     * send its `Answer` before the response arrives.
     *
     * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.3
     */
    provideOffer(request: WebRtcOfferRequest & { sdp: string }): Promise<number>;

    /**
     * Sends `ProvideAnswer` for session `id` to the provider at `peer`/`endpoint`.
     *
     * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.5
     */
    provideAnswer(peer: CertNodeRef, endpoint: number, id: number, sdp: string): Promise<void>;

    /**
     * Sends `ProvideICECandidates` for session `id` to the provider at `peer`/`endpoint`.
     *
     * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.6
     */
    provideIceCandidates(
        peer: CertNodeRef,
        endpoint: number,
        id: number,
        candidates: readonly WebRtcIceCandidate[],
    ): Promise<void>;

    /**
     * Sends `EndSession` to the provider, and resolves once the requestor no longer holds the session.
     *
     * The requestor cluster drops a session by itself only when the peer ends it, so the controller
     * has to remove it: the in-process adapter removes it after the command; matterjs-server removes
     * it while it handles the command, and its adapter waits for the server's log to show that.
     *
     * Throws where the command fails, and on matterjs-server also where the removal does not show
     * within the log wait. In both cases the requestor may still hold the session.
     *
     * @see {@link MatterSpecification.v161.Cluster} § 11.5.6.7
     */
    endSession(peer: CertNodeRef, endpoint: number, id: number, reason: number): Promise<void>;

    /** The sessions the cluster tracks, which is what a refusal was judged against. */
    sessions(): Promise<readonly WebRtcSessionRecord[]>;

    /**
     * Every signaling command the provider addressed here since {@link ControllerAdapter.start}, in the order the
     * requestor delivered or refused them.
     */
    signals(): readonly WebRtcSignalRecord[];

    /**
     * Resolves with the first signal matching `predicate`, or `undefined` where none arrives within
     * `timeoutMs`. Signals already recorded are matched too, so a case that establishes a session and
     * then waits does not race the provider.
     */
    nextSignal(
        predicate: (signal: WebRtcSignalRecord) => boolean,
        timeoutMs: number,
    ): Promise<WebRtcSignalRecord | undefined>;
}

/**
 * Builds a {@link ControllerAdapter} for the given id (e.g. "dut", "th_cr2").
 */
export type ControllerAdapterFactory = (id: string, options?: ControllerAdapterOptions) => ControllerAdapter;

/**
 * The kind of a controller role in a test case: `dut` is the controller under test, `helper` an auxiliary controller
 * such as a second commissioner.
 */
export type ControllerRoleKind = "dut" | "helper";

/**
 * Something a step can need of a controller that the {@link ControllerAdapter} interface cannot promise, because not
 * every controller behind it can do it:
 *
 * - `onboarding-payload-parse` — {@link ControllerAdapter.parseQrPayload} and
 *   {@link ControllerAdapter.parseManualPairingCode}
 * - `commissionable-discovery` — {@link ControllerAdapter.discoverCommissionableNodes}
 * - `multi-path-write` — {@link CertNodeApi.writeAttributes} with several entries or a data version
 * - `mixed-version-write` — {@link CertNodeApi.writeAttributes} in which some entries carry a data version and others
 *   do not
 * - `typed-list-write-with-others` — {@link CertNodeApi.writeAttributes} with several entries, one of them a list
 *   attribute the controller writes only through a command of its own for that attribute, which carries no other
 *   entry (the implementation's gap text names the attributes)
 * - `many-paths-per-request` — a read, subscription or write that names more paths in one request than a controller
 *   accepts in one command (the implementation's gap text names its limit)
 * - `chunked-write` — a write too large for one message sent as chunked WriteRequestMessages, each next one after the
 *   WriteResponse to the previous (Matter Core § 10.2.3)
 * - `batch-invoke` — {@link CertNodeApi.invokeBatch}: several commands in one InvokeRequest
 * - `batch-arrival-order` — {@link CertNodeApi.invokeBatch} results in the order the device's answers arrived
 * - `basic-commissioning-window` — {@link CertNodeApi.openCommissioningWindow} without `enhanced`
 * - `max-value-path-ids` — a concrete path naming endpoint 0xFFFF or a cluster, attribute or event id 0xFFFFFFFF
 * - `session-introspection` — {@link CertNodeApi.sessions} and {@link CertNodeApi.severTransportConnection}
 * - `group-messaging` — {@link ControllerAdapter.group}: a group key set of its own, and group-addressed commands
 * - `tcp-transport` — a TCP-backed session where {@link ControllerAdapterOptions.transport} asks for one
 * - `data-versions` — reads report data versions ({@link ReadAttributeOptions.dataVersions})
 * - `complete-priming` — the value {@link CertNodeApi.subscribe} resolves with is the device's full priming report for
 *   the path, which a controller that adds data version filters of its own to the request cannot promise
 * - `unmodeled-requests` — writes and invokes addressed to clusters and attributes outside the Matter model the
 *   controller was built with: a custom cert cluster, a CHIP test cluster, an attribute newer than the model
 * - `attestation` — {@link ControllerAdapterOptions.attestation}
 * - `webrtc-requestor` — {@link ControllerAdapterOptions.webRtcRequestor}
 * - `ota-provider` — an OTA provider of the controller's own that serves a case's update:
 *   {@link CertNodeApi.serveOtaUpdate}
 * - `ota-provider-script` — that provider driven beyond its own answers: {@link CertNodeApi.scriptOtaProvider}, and
 *   {@link CertNodeApi.announceOtaProvider} without {@link AnnounceOtaProviderOptions.provider}, which announces it
 *   with nothing staged
 * - `icd-client` — {@link CertNodeApi.icdClient}
 * - `sustained-subscription` — {@link ControllerAdapterOptions.sustainedSubscription}: a subscription the controller
 *   keeps to a node on its own, which {@link CertNodeApi.observeEvents} reports through and which keeps what
 *   {@link CertNodeApi.clientEndpoints} and {@link CertNodeApi.clientAttribute} answer following the node. Only a test
 *   case declares it, because the subscription has to exist from commissioning on
 * - `noc-update` — {@link CertNodeApi.updateOperationalCertificate}
 *
 * An implementation states the ones it lacks, and the ones it deliberately does not offer, when it registers (see
 * {@link registerControllerAdapterFactory}), and a step or test case states the ones it needs, so the engine skips it
 * before it acts rather than letting a refusal mid-step decide its verdict.
 *
 * @see {@link MatterSpecification.v161.Core} § 10.2.3 for `chunked-write`
 */
export type ControllerCapability =
    | "onboarding-payload-parse"
    | "commissionable-discovery"
    | "multi-path-write"
    | "mixed-version-write"
    | "typed-list-write-with-others"
    | "many-paths-per-request"
    | "chunked-write"
    | "batch-invoke"
    | "batch-arrival-order"
    | "basic-commissioning-window"
    | "max-value-path-ids"
    | "session-introspection"
    | "group-messaging"
    | "tcp-transport"
    | "data-versions"
    | "complete-priming"
    | "unmodeled-requests"
    | "attestation"
    | "webrtc-requestor"
    | "ota-provider"
    | "ota-provider-script"
    | "icd-client"
    | "sustained-subscription"
    | "noc-update";

/** The {@link ControllerCapability | capabilities} an implementation lacks, each with the reason it lacks it. */
export type ControllerCapabilityGaps = Readonly<Partial<Record<ControllerCapability, string>>>;

/**
 * The {@link ControllerCapability | capabilities} an implementation deliberately does not offer, each with the reason
 * the steps that need one do not apply to it. Unlike a gap, such a step is out of the controller's scope rather than
 * missing coverage, so it does not keep a run from passing.
 */
export type ControllerCapabilitiesOutOfScope = Readonly<Partial<Record<ControllerCapability, string>>>;

/** The capabilities a controller built with `options` has to have. */
export function capabilitiesFor(options?: ControllerAdapterOptions): ControllerCapability[] {
    const capabilities = new Array<ControllerCapability>();
    if (options?.transport === "tcp") {
        capabilities.push("tcp-transport");
    }
    if (options?.attestation) {
        capabilities.push("attestation");
    }
    if (options?.webRtcRequestor) {
        capabilities.push("webrtc-requestor");
    }
    if (options?.sustainedSubscription) {
        capabilities.push("sustained-subscription");
    }
    return capabilities;
}

/** What an implementation registers with {@link registerControllerAdapterFactory}. */
export interface ControllerAdapterRegistration {
    factory: ControllerAdapterFactory;

    /** The PICS entries the implementation declares about itself; see {@link controllerPicsOverridesFor}. */
    pics?: PicsValues;

    /** The capabilities it lacks; see {@link controllerCapabilityGap}. */
    gaps?: ControllerCapabilityGaps;

    /**
     * The capabilities it deliberately does not offer; see {@link controllerCapabilityOutOfScope}. None of them may
     * also be a gap.
     */
    outOfScope?: ControllerCapabilitiesOutOfScope;

    /**
     * The implementation that fills the helper roles of a run that selects this one. Absent, this implementation
     * fills every role. An implementation that can only be the DUT controller names the one that serves its helpers,
     * and a test case whose DUT is a device does not apply to it.
     */
    helperImplementation?: ControllerImplementation;
}

const registrations = new Map<ControllerImplementation, ControllerAdapterRegistration>();

/**
 * Registers how cert-test wiring constructs controllers for `implementation`, and what the implementation declares
 * about itself.
 *
 * `packages/testing` cannot construct a real controller itself (that needs matter.js, which this
 * package must stay free of — see the repo's dependency invariant); `support/chip-testing/src/cert`
 * registers its adapters here at load time instead, one per implementation. Re-registering the *same*
 * implementation throws, since a silent overwrite would swap the controller stack under a cert test
 * already declared; registering a *different* implementation is normal — a process can offer several,
 * and {@link resolveControllerImplementation} picks between them per run.
 */
export function registerControllerAdapterFactory(
    implementation: ControllerImplementation,
    registration: ControllerAdapterRegistration,
): void {
    if (registrations.has(implementation)) {
        throw new Error(
            `A ControllerAdapter factory is already registered for "${implementation}"; only one is supported ` +
                "per implementation per process",
        );
    }
    const both = Object.keys(registration.outOfScope ?? {}).filter(capability =>
        Object.hasOwn(registration.gaps ?? {}, capability),
    );
    if (both.length > 0) {
        throw new Error(
            `Controller "${implementation}" declares ${both.join(", ")} both as a gap and as out of scope; a step ` +
                "needing it would count against the run under one and not under the other",
        );
    }
    if (registration.helperImplementation === implementation) {
        throw new Error(
            `Controller "${implementation}" names itself as the implementation for its helpers; omit ` +
                "helperImplementation instead, since naming one marks the implementation as serving only the DUT role",
        );
    }
    registrations.set(implementation, registration);
}

/** The {@link ControllerCapabilityGaps} `implementation` was registered with; none where it has no registration. */
export function controllerCapabilityGapsFor(implementation: ControllerImplementation): ControllerCapabilityGaps {
    return registrations.get(implementation)?.gaps ?? {};
}

/**
 * Why the controllers filling roles of the given kinds in this run cannot serve every one of `required`, or
 * `undefined` where they can.
 *
 * Each kind is resolved through `selection`, so a helper role is judged by the implementation that actually fills it.
 */
export function controllerCapabilityGap(
    required: Iterable<ControllerCapability>,
    kinds: Iterable<ControllerRoleKind> = ["dut"],
    selection: ControllerSelection = resolveControllerSelection(),
): string | undefined {
    return firstDeclared(required, kinds, selection, controllerCapabilityGapsFor, "lacks");
}

/**
 * Why the DUT controller of this run does not offer one of `required` by design, or `undefined` where it declares none
 * of them out of scope (see {@link ControllerAdapterRegistration.outOfScope}), or no role of the given kinds is the
 * DUT's. A helper's declarations do not count: what is out of scope is the DUT's implementation of a capability.
 *
 * A caller checks {@link controllerCapabilityGap} first: a step needing a capability that is a gap is a gap, whatever
 * else it needs.
 */
export function controllerCapabilityOutOfScope(
    required: Iterable<ControllerCapability>,
    kinds: Iterable<ControllerRoleKind> = ["dut"],
    selection: ControllerSelection = resolveControllerSelection(),
): string | undefined {
    return firstDeclared(
        required,
        [...kinds].filter(kind => kind === "dut"),
        selection,
        implementation => registrations.get(implementation)?.outOfScope ?? {},
        "does not offer",
    );
}

function firstDeclared(
    required: Iterable<ControllerCapability>,
    kinds: Iterable<ControllerRoleKind>,
    selection: ControllerSelection,
    declaredBy: (implementation: ControllerImplementation) => Readonly<Partial<Record<ControllerCapability, string>>>,
    verb: string,
): string | undefined {
    const needed = [...required];
    for (const kind of new Set(kinds)) {
        const implementation = selection[kind];
        const declared = declaredBy(implementation);
        for (const capability of needed) {
            const reason = declared[capability];
            if (reason !== undefined) {
                return `controller "${implementation}" ${verb} ${capability}: ${reason}`;
            }
        }
    }
    return undefined;
}

/**
 * The implementation that serves the helper roles of a run selecting `implementation`, where it names one (see
 * {@link ControllerAdapterRegistration.helperImplementation}).
 */
export function helperImplementationFor(
    implementation: ControllerImplementation,
): ControllerImplementation | undefined {
    return registrations.get(implementation)?.helperImplementation;
}

/**
 * The implementation filling each controller role kind of a run: the
 * {@link resolveControllerImplementation | selected implementation} for the DUT role, and for helper roles the
 * implementation the selected one names for its helpers, or the selected one itself.
 *
 * The cert DSL resolves it once per case and judges its gates, builds its controllers, hands it to its steps
 * (`CertStepContext.controllerSelection`) and writes its records from that one value, so a selection that changes
 * while the case is under way cannot make them name different controllers.
 */
export type ControllerSelection = Readonly<Record<ControllerRoleKind, ControllerImplementation>>;

/** The {@link ControllerSelection} that `MATTER_CERT_CONTROLLER` and the registrations name at the time of the call. */
export function resolveControllerSelection(): ControllerSelection {
    const dut = resolveControllerImplementation();
    return { dut, helper: helperImplementationFor(dut) ?? dut };
}

/**
 * The PICS entries `implementation` declares about itself, which overlay the device's own PICS for the
 * run (see `cert-dsl.ts`'s test-level gate).
 *
 * A cert test's DUT is the controller, so a capability like batched invoke is the controller's to
 * declare — but the PICS file a run loads describes the device. An adapter declares its controller-side entries,
 * either written by hand as its client surface or taken from the controller side of its own certification
 * declaration.
 */
export function controllerPicsOverridesFor(implementation: ControllerImplementation): PicsValues {
    return registrations.get(implementation)?.pics ?? {};
}

/**
 * Constructs a {@link ControllerAdapter} for `role`, via the factory registered for the implementation `selection`
 * names for `kind`.
 */
export function createControllerAdapter(
    role: string,
    options?: ControllerAdapterOptions,
    kind: ControllerRoleKind = "dut",
    selection: ControllerSelection = resolveControllerSelection(),
): ControllerAdapter {
    const implementation = selection[kind];
    const registration = registrations.get(implementation);
    if (!registration) {
        throw new Error(
            `No ControllerAdapter factory registered for "${implementation}"; a consumer (e.g. ` +
                "support/chip-testing/src/cert/index.ts) must call registerControllerAdapterFactory() for it " +
                "before running a cert test",
        );
    }
    return registration.factory(role, options);
}

/**
 * Replaces `implementation`'s registration with `registration`, or removes it where that is `undefined`, and returns
 * the function that puts the previous one back. A test calls it in `finally`, so the registration the module load
 * made survives the test.
 */
export function replaceControllerAdapterRegistrationForTesting(
    implementation: ControllerImplementation,
    registration?: ControllerAdapterRegistration,
): () => void {
    const previous = registrations.get(implementation);
    if (registration === undefined) {
        registrations.delete(implementation);
    } else {
        registrations.set(implementation, registration);
    }
    return () => {
        if (previous === undefined) {
            registrations.delete(implementation);
        } else {
            registrations.set(implementation, previous);
        }
    };
}
