/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

// Cert-test seams are exported explicitly rather than via a wildcard `export *`, so the public
// surface stays deliberate. Most stay package-internal (tests within this package import them
// relatively); the ones below marked "test seam — not API" are re-exported anyway because
// support/chip-testing's own cert-framework tests (a separate package, `@matter/testing` consumer)
// need them and can only reach this module's `.` entrypoint.
export type {
    CertAppArgs,
    CertDevice,
    CertDeviceFactory,
    CertRunSetup,
    CertStepContext,
    CertStepDefinition,
    CertControllerGroupsSetting,
    CertStepSetting,
    CertStepWiring,
    CertTestDefinition,
    CheckRecord,
    DeviceExitInfo,
    DeviceFlavor,
    LogSource,
    SelectableDeviceFlavor,
    StepRecorder,
    StepVerdict,
} from "./cert/cert-context.js";
export { certTest, skipOnControllerGap } from "./cert/cert-dsl.js";
/** @internal Test seam — not API. Per-device identity assignment for a multi-device run. */
export { DeviceIdentityExhaustedError, identityFor } from "./cert/cert-dsl.js";
export type { CertAppVariant, CertStepOptions, CertTestBuilder, CertTestOptions } from "./cert/cert-dsl.js";
/** @internal Test seam — not API. Which app build a flavor runs, given a per-source declaration. */
export { appVariantFor } from "./cert/cert-dsl.js";
/** @internal Test seam — not API. The provenance a run's evidence bundle states for each of its devices. */
export { deviceRecordsFor } from "./cert/cert-dsl.js";
/** @internal Test seam — not API. Selects the device a declared role runs. */
export { subjectFactoryFor } from "./cert/cert-dsl.js";
/** @internal Test seam — not API. The gate `certTest()` applies before a test's device starts. */
export { certPicsFile, unmetControllerCapabilities, unmetTestPics } from "./cert/cert-dsl.js";
/** @internal Test seam — not API. Production cert tests go through the `certTest()` DSL, not this class directly. */
export { CertTest } from "./cert/cert-test.js";
export {
    CertControllerGapError,
    CertFrameworkError,
    CertStepNotApplicableError,
    PicsUnansweredError,
} from "./cert/cert-test.js";
/** @internal Test seam — not API. The wired test a `certTest()` declaration registered. */
export { createRegisteredCertTest } from "./cert/cert-test.js";
export { ChipDockerSubject, ChipLocalSubject } from "./cert/chip-app-subject.js";
/** @internal Test seam — not API. What a chip-local test case runs before its first device starts. */
export { ChipPlatformStateError, clearChipLocalPlatformState } from "./cert/chip-app-subject.js";
/** @internal Test seam — not API. `ChipDockerDevice`'s own constructor, and its Docker collaborator types. */
export { ChipDockerDevice, HARNESS_DBUS_CONTAINER } from "./cert/chip-app-subject.js";
/** @internal Test seam — not API. */
export type { CompositionHandle, DockerHandle } from "./cert/chip-app-subject.js";
export { certAppPicsOverridesFor, registerCertAppPics } from "./cert/cert-app-pics.js";
/** @internal Test seam — not API. Registration has no other way to be undone. */
export { unregisterCertAppPics } from "./cert/cert-app-pics.js";
export {
    capabilitiesFor,
    controllerCapabilityGap,
    controllerCapabilityGapsFor,
    controllerCapabilityOutOfScope,
    controllerPicsOverridesFor,
    helperImplementationFor,
    registerControllerAdapterFactory,
    resolveControllerSelection,
    UnsupportedByControllerError,
} from "./cert/controller-adapter.js";
export type {
    ControllerAdapterRegistration,
    ControllerCapabilitiesOutOfScope,
    ControllerCapability,
    ControllerCapabilityGaps,
    ControllerRoleKind,
    ControllerSelection,
} from "./cert/controller-adapter.js";
/** @internal Test seam — not API. Cert-test wiring calls this from `cert-dsl.ts`; direct use is for registry tests. */
export { createControllerAdapter } from "./cert/controller-adapter.js";
/** @internal Test seam — not API. */
export { replaceControllerAdapterRegistrationForTesting } from "./cert/controller-adapter.js";
/** @internal Test seam — not API. */
export { StdinPacer } from "./cert/chip-app-subject.js";
/** @internal Test seam — not API. */
export { requiredAppArgs } from "./cert/chip-app-subject.js";
export type {
    AnnounceOtaProviderOptions,
    AttributePathSpec,
    AttributeReadEntry,
    AttributeWriteEntry,
    AttributeWriteStatus,
    BatchCommandResult,
    BatchCommandSpec,
    BdxTransferAccept,
    BdxTransferProposal,
    CertControllerGroup,
    CertGroupApi,
    CertIcdClientApi,
    CertIcdEvent,
    CertIcdRegistration,
    GroupKeySetSpec,
    CertNodeApi,
    AttestationApi,
    CertNodeRef,
    CertSessionInfo,
    ClientAttributePath,
    ClientEndpointEntry,
    CommissionableNodeFilter,
    CommissioningTarget,
    ControllerAdapter,
    ControllerAdapterFactory,
    ControllerAdapterOptions,
    ControllerTransport,
    DiscoveredCommissionableNode,
    EventPathSpec,
    EventReadEntry,
    ManualPairingCodeFields,
    ObserveEventOptions,
    OnboardingPayloadFields,
    OtaAnnouncement,
    OtaAnnouncementRecord,
    OtaApplyUpdateExchange,
    OtaBdxTransfer,
    OtaNotifyUpdateAppliedRecord,
    OtaProviderExchanges,
    OtaProviderScript,
    OtaQueryImageExchange,
    OtaQueryImageRequestRecord,
    OtaQueryImageResponseRecord,
    OtaScriptedApplyAnswer,
    OtaScriptedQueryAnswer,
    ReadAttributeOptions,
    ReadEventOptions,
    ServeOtaUpdateOptions,
    SubscribeAttributesOptions,
    SubscribeEventOptions,
    SubscribeOptions,
    TimedInteractionOptions,
    WebRtcIceCandidate,
    WebRtcOfferRequest,
    WebRtcRequestorApi,
    WebRtcSessionRecord,
    WebRtcSignalRecord,
} from "./cert/controller-adapter.js";
export { CertConfigError, resolveControllerImplementation, resolveDeviceFlavor } from "./cert/device-config.js";
export type { ControllerImplementation } from "./cert/device-config.js";
export { EvidenceRecorder } from "./cert/evidence.js";
export type { RunDeviceRecord, RunRecord, StepRecord } from "./cert/evidence.js";
export { CertLogClosedError, CertLogTimeoutError, flavorFamily, forFlavor, LogFollower } from "./cert/log-follower.js";
export type {
    FlavorFamily,
    LogExpectOptions,
    LogExpectPatterns,
    LogExpectResult,
    LogExpectSequences,
    LogFlavor,
    LogLine,
} from "./cert/log-follower.js";
export { registerMatterJsCertSubject } from "./cert/matterjs-subject-registry.js";
export {
    ChipCertTestSkippedError,
    ChipCertTestUndrivenError,
    ChipTestNoVerdictError,
    skippedStepCountOf,
    stepOf,
} from "./chip-test-common.js";
export { STEP_BANNER_RULE, testEvidenceRoot, TestEvidenceWriter, writeEvidenceSummary } from "./test-evidence.js";
export type {
    TestEvidenceMeta,
    TestEvidenceOutcome,
    TestEvidenceRecord,
    TestEvidenceStep,
    TestEvidenceSummaryEntry,
} from "./test-evidence.js";
export { PromptDrivenPythonTest } from "./cert/prompt-driven-python-test.js";
export type { PromptHandler } from "./cert/prompt-driven-python-test.js";
export {
    assertChipBinsDirOwnership,
    CERT_BINS_IMAGE,
    CERT_BINS_PLATFORM,
    ChipBinsOwnershipError,
    ChipBinsPermissionError,
    chipBinsDir,
    chipBinsExtractionDir,
    chipBinsPlatformSupported,
    chipBinsSourceFor,
    DEFAULT_CERT_BINS_TAG,
    ensureChipBins,
    prepareChipBins,
    requestedChipBinsTag,
    resolveChipBinsSource,
    resolveChipBinsTag,
} from "./chip-bins.js";
export type { ChipBinsSource, EnsureChipBinsResult } from "./chip-bins.js";
/** @internal Test seam — not API. */
export { parseDockerHubTagsResponse, resetChipBinsPrepareCacheForTesting } from "./chip-bins.js";
/** @internal Test seam — not API. */
export type { ChipBinsDockerHandle } from "./chip-bins.js";
export { UnresolvedAppPlaceholderError } from "./app-reference.js";
export { HarnessBusyError } from "./harness-lock.js";
/** @internal Test seam — not API. Exported for the Docker-backed lock test in support/chip-testing. */
export { acquireHarnessLock } from "./harness-lock.js";
export { ManagedChildProcess, probeFreePort } from "./child-process.js";
export type { ChildExit, ManagedChildProcessOptions } from "./child-process.js";
export * from "./chip.js";
export * from "./command-pipe.js";
export * from "./pics/index.js";
