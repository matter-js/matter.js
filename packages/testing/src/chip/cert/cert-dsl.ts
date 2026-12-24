/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { promisify } from "node:util";
import type { Subject } from "../../device/subject.js";
import type { Container } from "../../docker/container.js";
import { Docker } from "../../docker/docker.js";
import { Image } from "../../docker/image.js";
import { afterOne, beforeOne } from "../../mocha.js";
import type { TestFileDescriptor } from "../../test-descriptor.js";
import { type ChipBinsSource, chipBinsSourceFor, resolveChipBinsSource } from "../chip-bins.js";
import { chip } from "../chip.js";
import { PicsExpression } from "../pics/expression.js";
import { State } from "../state.js";
import { picsWithOverrides } from "./cert-app-pics.js";
import {
    type CertDevice,
    type CertDeviceFactory,
    type CertStepContext,
    type CertStepDefinition,
    type CertStepSetting,
    appArgsFor,
    type CertAppArgs,
    type CertControllerGroupsSetting,
    type CertStepWiring,
    type CertTestDefinition,
    type DeviceFlavor,
    type SelectableDeviceFlavor,
} from "./cert-context.js";
import { CertControllerGapError, CertTest, registerCertTestFactory } from "./cert-test.js";
import {
    chipImageBase,
    ChipDockerSubject,
    ChipLocalSubject,
    clearChipLocalPlatformState,
    resolveChipLocalAppDir,
} from "./chip-app-subject.js";
import type {
    ControllerCapability,
    ControllerRoleKind,
    ControllerSelection,
    ControllerTransport,
} from "./controller-adapter.js";
import {
    capabilitiesFor,
    type ControllerAdapter,
    controllerCapabilityGap,
    controllerCapabilityOutOfScope,
    createControllerAdapter,
    resolveControllerSelection,
} from "./controller-adapter.js";
import { type ControllerImplementation, resolveDeviceFlavor } from "./device-config.js";
import { EvidenceRecorder, type RunDeviceRecord } from "./evidence.js";
import { matterJsCertSubjectFor } from "./matterjs-subject-registry.js";

const execFileAsync = promisify(execFile);

/**
 * Which build of a test's app to run.
 *
 * A plain name applies to every chip binary source.  Naming sources instead runs the variant only where that source
 * provides it: a variant this project builds does not exist in the released certification binaries, and asking for one
 * there leaves the case looking for a binary that was never shipped.
 */
export type CertAppVariant = string | Partial<Record<ChipBinsSource, string>>;

export interface CertTestOptions {
    plan: string;
    pics: string[];
    app: string;

    /**
     * Selects a variant of `app` CHIP builds as its own binary — `nlfaultinject`, whose fault-injection
     * hooks TC-IDM-1.3 arms. Only the `chip-local` flavor can run one, so a test declaring a variant
     * declares `flavors` to match.
     *
     * It qualifies `app` and nothing else: a role in {@link CertTestOptions.devices} naming a different
     * app runs that app's plain binary, since no variant of it was asked for.
     */
    appVariant?: CertAppVariant;

    /**
     * Device flavors this test supports; absent runs on every flavor.
     *
     * Unlike the per-step option of the same name, this is decided before the device starts, so a test
     * whose device cannot exist on a flavor (an app variant only `chip-local` can spawn) skips rather
     * than failing to activate.
     */
    flavors?: SelectableDeviceFlavor[];

    /**
     * Chip binary sources this test supports; absent runs on every source.
     *
     * The two sources are different CHIP versions, not two builds of one: `cert-bins` is the released
     * certification image, `matterjs` is a build of CHIP master.  A test of behaviour master has changed
     * passes against one and fails against the other, and the source is the only thing that says which.
     */
    chipBinsSources?: ChipBinsSource[];
    /**
     * Role name → "dut" (device under test) or "helper" (auxiliary controller). Default: `{ dut: "dut" }`.
     *
     * When the selected controller names another implementation for its helpers (`matterjs-server`), every helper
     * role runs on that one.
     */
    controllers?: Record<string, ControllerRoleKind>;
    /**
     * Role name → app name. Default: `{ th: options.app }`.
     *
     * Roles may name different apps — an OTA requestor and an OTA provider in one run. The evidence
     * bundle names each role's binary and the revision it came from, so a reader can say what every
     * device in the run actually was. One of the roles must name {@link CertTestOptions.app}, which is
     * the device the harness itself activates.
     */
    devices?: Record<string, string>;

    /**
     * Role name → arguments for that role's app, for a role {@link CertTestOptions.devices} declares
     * (or `th`, the default role).
     *
     * A chip example app takes behaviour a cert case depends on from its command line:
     * `chip-ota-requestor-app` ends an update at the download unless started with `--autoApplyImage`,
     * and chip's own certification material passes that flag for the apply cases alone. A matter.js
     * subject reaches its own equivalent through `TestInstanceConfig.appArgs`, and ignores an argument
     * it does not implement — the evidence bundle records what each role was started with, so a flag
     * that meant nothing on the running flavor is visible rather than assumed. A flag only one
     * implementation knows goes under its key ({@link CertAppArgs}), since a chip app will not start
     * on an argument it does not know.
     */
    appArgs?: Record<string, CertAppArgs>;

    /**
     * How this test's controllers reach their peers. `"tcp"` asks for a TCP-backed session, which the
     * TCP test cases are about and which a large-payload interaction requires. Omitted, a controller
     * keeps the transport every other test's evidence and timing were written against.
     */
    transport?: ControllerTransport;

    /**
     * Has the test's controllers judge device attestation against the chip test roots
     * (`ControllerAdapterOptions.attestation`), for a case about which attestations a commissioner accepts or refuses.
     * Implies the `attestation` capability, so a case with a controller that cannot judge attestation is skipped.
     */
    attestation?: boolean;

    /**
     * What the whole test needs of its controllers beyond the {@link ControllerAdapter} interface. Where a
     * controller filling one of its roles lacks one, the test is skipped before any device starts. Declare it here
     * rather than per step where later steps rest on what a step needing it sets up, so that none of them runs
     * without it. `transport: "tcp"` implies `tcp-transport`.
     */
    controllerCapabilities?: readonly ControllerCapability[];

    /**
     * The groups the DUT controller sends on, with their key sets (`ControllerAdapterOptions.groups`). Declare
     * them for a case that sends a groupcast: a controller that has to know its keys before it starts is provisioned
     * from this, and the others refuse a key set it does not declare. Only the controllers in a `"dut"` role get them.
     * A function decides them from what the case was collected for.
     */
    controllerGroups?: CertControllerGroupsSetting;
}

export interface CertStepOptions {
    pics?: string;
    expected?: string;
    /**
     * Restricts this step to the listed device flavors — the minimal declaration mechanism for a TC
     * whose TH app lacks a cluster/command on some flavors (see `TC-ACT-3.2.test.ts`'s AGENTS.md
     * entry). Absent runs the step on every flavor, matching prior behavior.
     */
    flavors?: SelectableDeviceFlavor[];
    /**
     * Marks a step the certification harness cannot execute — no attribute of the required data type
     * exists to write, or the plan itself declares the step out of scope. The engine skips it with
     * this text as the reason, so the evidence bundle carries why rather than an unexplained gap.
     *
     * A function decides it from what the case was collected for; `undefined` from it runs the step.
     */
    notApplicable?: CertStepSetting;

    /**
     * Decides from what only the run can observe whether the plan applies this step, such as the transport of the
     * DUT's session to the TH. A reason skips the step with it, as a plan condition (`RunRecord.planConditionSkips`);
     * `undefined` lets the step run.
     *
     * The engine calls it inside the step, after its `pics`, controller capability, out-of-scope and long-running
     * gates, so a step the controller cannot run skips as such without the decision's reads. It may read through the
     * controllers and the logs, but it may not record a check or make a controller call that may change the device:
     * either is a framework error. A step that learns the same from its own first read throws
     * `CertStepNotApplicableError` instead.
     */
    notApplicableAtRun?: (cx: CertStepContext) => Promise<string | undefined>;

    /**
     * Marks a step whose stimulus costs minutes of real time, and why.
     *
     * A plan step may have the TH wait out a delay the DUT named — minutes, by the plan's own numbers
     * — and nothing about that wait is the DUT's behaviour under test. Such a step runs only where the
     * run asked for it (`MATTER_CERT_LONG_RUNNING=1`), which is how a scheduled run covers it without
     * every push paying for it. A case that can shorten the wait on the running flavor declares
     * nothing here, so the step runs as usual: a function decides that from what the case was collected for, and
     * `undefined` from it means the step is not long-running.
     */
    longRunning?: CertStepSetting;

    /**
     * What this step needs of its controllers beyond the {@link ControllerAdapter} interface. Where a controller
     * filling one of the test's roles lacks one, the step is skipped before it runs, and counted as a coverage gap of
     * the controller. A refusal of one this step does not declare, nor its test case, is a framework error.
     */
    controllerCapabilities?: readonly ControllerCapability[];
}

export interface CertTestBuilder {
    step(
        number: number | string,
        text: string,
        run: (cx: CertStepContext) => Promise<void>,
        opts?: CertStepOptions,
    ): CertTestBuilder;

    /**
     * Registers this TC's cleanup. The engine runs it exactly once, after the last step and before
     * the evidence is flushed, whether the steps passed, failed, were skipped by a
     * `pics`/`flavors`/`notApplicable` gate, or were aborted. A throw is recorded as run-level
     * evidence and fails the run, but never displaces an earlier step failure.
     */
    finalize(run: (cx: CertStepContext) => Promise<void>): CertTestBuilder;
}

/**
 * A role name reaches a subject as part of its id, and every flavor constrains those differently — a
 * matter.js subject rejects a dot outright, because an id becomes an endpoint id. Rather than guess
 * each flavor's rules, roles are held to the intersection every flavor accepts.
 */
function assertUsableRoleName(tc: string, role: string) {
    if (!/^[a-z][a-z0-9_]*$/i.test(role)) {
        throw new Error(
            `certTest "${tc}" declares a device role "${role}"; a role name becomes part of the subject's id, so ` +
                "it must start with a letter and carry only letters, digits and underscores",
        );
    }
}

/**
 * Holds {@link CertTestOptions.appArgs} to the roles the same declaration names.
 *
 * A role that does not exist takes no arguments and reports nothing, so the case would run against a
 * device started the default way while its declaration says otherwise — which is the whole failure
 * the option exists to prevent.
 */
function assertAppArgsRoles(tc: string, deviceRoles: Record<string, string>, appArgs?: Record<string, CertAppArgs>) {
    if (appArgs === undefined) {
        return;
    }
    for (const role of Object.keys(appArgs)) {
        if (!Object.hasOwn(deviceRoles, role)) {
            throw new Error(
                `certTest "${tc}" declares appArgs for the role "${role}", which none of its devices use ` +
                    `(declared: ${Object.keys(deviceRoles).join(", ")})`,
            );
        }
    }
}

/**
 * Thrown when a cert test declares more devices than there are discriminators left to give them.
 *
 * Its own type, so a caller can tell it from an unrelated failure during test collection — and so the
 * boundary test asserts the condition rather than a message. A plain `Error` because
 * `packages/testing` carries no dependency on the library and therefore no `MatterError`.
 */
export class DeviceIdentityExhaustedError extends Error {
    constructor(index: number, discriminator: number) {
        super(
            `A cert test cannot declare this many devices: device ${index} would take discriminator ` +
                `${discriminator}, which does not fit the 12 bits Matter gives it`,
        );
    }
}

/**
 * The onboarding identity every flavor uses for a single-subject run: chip's own example-app defaults,
 * which the whole cert suite and its evidence are written against.
 */
const PRIMARY_IDENTITY: Subject.Identity = { discriminator: 3840, passcode: 20202021, port: 5540 };

/**
 * Identities for a run's non-primary devices, one per role, in declaration order.
 *
 * The primary keeps {@link PRIMARY_IDENTITY} so every existing single-device test case is untouched
 * — same discriminator in its evidence, same port, same payload. Only a test case that declares a
 * second device gets new values, and only for that second device.
 *
 * Deterministic by position rather than random, so a bundle's discriminator means the same thing
 * across runs and a failure is reproducible. The cost is that a collision with an unrelated device on
 * the LAN repeats every run instead of clearing on the next one; that is the better failure, because
 * it is diagnosable.
 *
 * Discriminators stay inside the 12 bits § 5.1.1.1 gives them. Passcodes step by one from chip's
 * default, which cannot reach any value § 5.1.7.1 forbids — those are the repeated-digit and
 * sequential codes, none of which is adjacent to 20202021.
 */
export function identityFor(index: number): Subject.Identity {
    if (index === 0) {
        return PRIMARY_IDENTITY;
    }

    const discriminator = PRIMARY_IDENTITY.discriminator + index;
    if (discriminator > 0xfff) {
        throw new DeviceIdentityExhaustedError(index, discriminator);
    }

    return {
        discriminator,
        passcode: PRIMARY_IDENTITY.passcode + index,
        port: (PRIMARY_IDENTITY.port ?? 5540) + index,
    };
}

/**
 * Declares a cert test. Registers a mocha `it()` for `tc` immediately (mirroring
 * `chip.ts`'s `defineTest`); the returned builder's `.step()` calls append to the step list that
 * `it()`'s test body reads once mocha actually runs it, so step declarations may continue after
 * this call returns.
 */
export function certTest(tc: string, options: CertTestOptions): CertTestBuilder {
    const controllerRoles: Record<string, ControllerRoleKind> = options.controllers ?? { dut: "dut" };
    const deviceRoles = options.devices ?? { th: options.app };

    // Both of these are pure properties of the declaration, so they are knowable now rather than
    // after the primary device is already running — a failure inside #buildContext writes no evidence
    // bundle at all.
    Object.keys(deviceRoles).forEach((role, index) => {
        identityFor(index);
        assertUsableRoleName(tc, role);
    });
    primaryDeviceRole(deviceRoles, options.app);
    assertAppArgsRoles(tc, deviceRoles, options.appArgs);

    const dutIsDevice = !Object.values(controllerRoles).includes("dut");
    const definition: CertTestDefinition = {
        tc,
        plan: options.plan,
        pics: options.pics,
        app: options.app,
        dutIsDevice,
        dutApp: dutIsDevice ? deviceRoles.dut : undefined,
        appVariant: options.appVariant,
        flavors: options.flavors,
        chipBinsSources: options.chipBinsSources,
        transport: options.transport,
        attestation: options.attestation,
        controllers: controllerRoles,
        controllerCapabilities: options.controllerCapabilities,
        controllerGroups: options.controllerGroups,
        appArgs: options.appArgs,
        steps: new Array<CertStepDefinition>(),
    };

    const descriptor: TestFileDescriptor = {
        kind: "cert",
        name: tc,
        path: tc,
        app: options.app,
        // PicsExpression's grammar conjoins with a single "&"; "&&" fails to parse
        pics: options.pics.length ? options.pics.join(" & ") : undefined,
    };

    defineCertTest(descriptor, definition, deviceRoles);

    const builder: CertTestBuilder = {
        step(number, text, run, opts) {
            // Declaration-time: an empty list is a defect of the test definition, not a run-time
            // condition of any one flavor.
            if (opts?.flavors !== undefined && opts.flavors.length === 0) {
                throw new Error(
                    `certTest "${tc}" step ${number} declares an empty "flavors" list, which would skip it on ` +
                        "every flavor — omit the option instead if that's genuinely intended",
                );
            }

            if (typeof opts?.longRunning === "string" && opts.longRunning.trim() === "") {
                throw new Error(
                    `certTest "${tc}" step ${number} declares a long-running step with no reason, which would skip ` +
                        "it with nothing recorded to explain why — give the reason, or omit the option",
                );
            }

            if (opts?.controllerCapabilities?.includes("sustained-subscription")) {
                throw new Error(
                    `certTest "${tc}" step ${number} declares sustained-subscription, which a controller has to hold ` +
                        "from commissioning on — only certTest() takes it, so declare it there and not on the step",
                );
            }

            if (typeof opts?.notApplicable === "string" && opts.notApplicable.trim() === "") {
                throw new Error(
                    `certTest "${tc}" step ${number} declares an empty "notApplicable" reason, which would skip it ` +
                        "with nothing recorded to explain why — give the reason, or omit the option to run the step",
                );
            }

            // Constructing the expression is the validation: unparsed until the run, a malformed one
            // is caught by the per-step handler and recorded as the step failing, i.e. as a defect of
            // the device under test.
            if (opts?.pics !== undefined) {
                new PicsExpression(opts.pics);
            }

            definition.steps.push({
                number,
                text,
                run,
                pics: opts?.pics,
                expected: opts?.expected,
                flavors: opts?.flavors,
                notApplicable: opts?.notApplicable,
                notApplicableAtRun: opts?.notApplicableAtRun,
                longRunning: opts?.longRunning,
                controllerCapabilities: opts?.controllerCapabilities,
            });
            return builder;
        },

        finalize(run) {
            if (definition.finalize !== undefined) {
                throw new Error(
                    `certTest "${tc}" declares finalize() twice; the engine runs one finalizer, so the second ` +
                        "declaration would silently replace the first — combine them into one callback",
                );
            }
            definition.finalize = run;
            return builder;
        },
    };

    return builder;
}

/**
 * The role the harness activates itself: the first that names `app`, so declaration order decides
 * which of several roles running the same app is primary.
 *
 * The harness activates exactly one device for `app` whatever the declaration says, so a declaration
 * no role of which names it would record every role as running some other binary than the one it was
 * handed.
 */
function primaryDeviceRole(deviceRoles: Record<string, string>, app: string): string {
    for (const [role, roleApp] of Object.entries(deviceRoles)) {
        if (roleApp === app) {
            return role;
        }
    }
    throw new Error(`certTest options.devices has no role for app "${app}" (the app the harness activates)`);
}

/**
 * The variant name a flavor actually runs, resolving a per-source declaration against the source that flavor uses.
 *
 * Only `chip-local` names a binary beside the ordinary one, so only it can honour a per-source declaration: a
 * `chip-docker` image runs its own binary as its entry point and rejects any variant outright.
 */
export function appVariantFor(flavor: DeviceFlavor, variant?: CertAppVariant) {
    if (variant === undefined || typeof variant === "string") {
        return variant;
    }

    return flavor === "chip-local" ? variant[resolveChipBinsSource()] : undefined;
}

/**
 * The factory for a role running `app` in a run of `definition`.
 *
 * {@link CertTestDefinition.appVariant} qualifies `definition.app` alone: a variant is a binary CHIP
 * builds under its own name, and only the test's own app was declared to have one.
 *
 * @internal Test seam — not API.
 */
export function subjectFactoryFor(
    flavor: SelectableDeviceFlavor,
    definition: Pick<CertTestDefinition, "app" | "appVariant">,
    app: string,
): CertDeviceFactory {
    const appVariant = app === definition.app ? appVariantFor(flavor, definition.appVariant) : undefined;

    switch (flavor) {
        case "chip-docker":
            return ChipDockerSubject(app, appVariant);

        case "chip-local":
            return ChipLocalSubject(app, appVariant);

        // A matterjs subject has no binary to vary, so `appVariant` does not apply to it; a TC needing a
        // variant gates its steps on the flavor instead.
        case "matterjs": {
            const factory = matterJsCertSubjectFor(app);
            if (!factory) {
                throw new Error(
                    `No matterjs cert subject registered for app "${app}"; a consumer (e.g. ` +
                        `support/chip-testing/src/cert/index.ts) must call registerMatterJsCertSubject(...) first`,
                );
            }
            return factory;
        }
    }
}

/**
 * Registers the mocha test for `descriptor`, mirroring `chip.ts`'s `defineTest` (`it()` body only
 * calls `State.run`; activation/deactivation happen in `beforeOne`/`afterOne` so a failure there
 * doesn't read as a failure of the test itself).
 *
 * Cert devices always start uncommissioned (`startCommissioned = false`): a step commissions
 * explicitly via `cx.controllers`, so the harness must hand it a factory-reset device, not a cached
 * paired one.
 *
 * Wraps the `it()` in its own `describe()` rather than registering it at whatever level `certTest()`
 * was called from. `mocha.ts`'s `instrumentSuites` only attaches the per-suite `Boot.reboot`/`Boot.reset`
 * hooks to direct children of the root suite — a test registered straight on the root suite (no
 * enclosing `describe`) never gets them. Without them, a mock/global-state reset a *different* file's
 * test depends on can go missing, and that shows up as an unrelated test hanging, not as a failure in
 * the cert test itself (observed empirically: running this file's test alongside another cert-free
 * suite stalled the other suite's teardown for a full 30s mocha timeout).
 */
function defineCertTest(
    descriptor: TestFileDescriptor,
    definition: CertTestDefinition,
    deviceRoles: Record<string, string>,
) {
    describe(descriptor.name, () => {
        // Resolved once, at collection: every gate, controller, step and evidence record of this case reads these
        // values, so a skip reason and the bundle always name the device flavor and controllers the case was judged by
        const flavor = resolveDeviceFlavor();
        const selection = resolveControllerSelection();

        if (definition.flavors !== undefined && !definition.flavors.includes(flavor)) {
            // Before registration, not inside the test: the device cannot start on this flavor at all,
            // and the activation hook a registered test carries would try anyway.
            it.skip(`${descriptor.name} (unsupported on device flavor "${flavor}")`, () => {});
            return;
        }

        if (definition.chipBinsSources !== undefined) {
            const binsSource = chipBinsSourceFor(flavor);
            if (binsSource !== undefined && !definition.chipBinsSources.includes(binsSource)) {
                it.skip(`${descriptor.name} (unsupported against chip binaries from "${binsSource}")`, () => {});
                return;
            }
        }

        const notApplicable = controllerNotApplicable(definition, selection);
        if (notApplicable !== undefined) {
            it.skip(`${descriptor.name} (${notApplicable})`, () => {});
            return;
        }

        const capabilityGap = unmetControllerCapabilities(definition, selection);
        if (capabilityGap !== undefined) {
            // A test that runs, so the run records a bundle naming the gap; PICS resolve only once the run started,
            // and a case its PICS exclude does not apply here, so it records no gap
            State.install();
            it(`${descriptor.name} (${capabilityGap})`, async function () {
                if (unmetTestPics(definition, certPicsFile(definition, selection, flavor)) === undefined) {
                    await recordSkippedRun(definition, selection, recorder =>
                        recorder.recordControllerGap(capabilityGap),
                    );
                }
                this.skip();
            });
            return;
        }

        const outOfScope = outOfControllerScope(definition, selection);
        if (outOfScope !== undefined) {
            // A test that runs, so the run records a bundle naming why the case does not apply
            State.install();
            it(`${descriptor.name} (${outOfScope})`, async function () {
                if (unmetTestPics(definition, certPicsFile(definition, selection, flavor)) === undefined) {
                    await recordSkippedRun(definition, selection, recorder => recorder.recordOutOfScope(outOfScope));
                }
                this.skip();
            });
            return;
        }

        const primaryRole = primaryDeviceRole(deviceRoles, definition.app);
        const factory = subjectFactoryFor(flavor, definition, definition.app);

        registerCertTestFactory(
            descriptor,
            () =>
                new WiredCertTest(definition, descriptor, State.container, selection, flavor, primaryRole, deviceRoles),
        );

        State.install();
        const test = chip.testFor(descriptor);

        const mochaTest = it(descriptor.name, async function () {
            this.timeout(descriptor.timeoutMs ?? chip.defaultTimeoutMs);
            try {
                await State.run(test, [], async () => {});
            } catch (e) {
                if (e instanceof CertControllerGapError) {
                    console.warn(e.message);
                    this.skip();
                }
                throw e;
            }
        });

        beforeOne(mochaTest, async function (this: Mocha.Context) {
            // PICS resolves only once the container is up, so this gate cannot live beside the flavor
            // gate above. It still precedes activation: a test the PICS excludes must not start a
            // device, and its skip is the run's own record that it never ran.
            const pics = certPicsFile(definition, selection, flavor);

            // The report renders a test's PICS against this file rather than the device's alone, so a
            // capability the controller declares reads as met there too.
            descriptor.picsValues = pics;

            if (unmetTestPics(definition, pics) !== undefined) {
                this.skip();
            }

            await State.mdnsWithdrawal.recordsExpired();

            // The primary role starts first and #buildContext starts the other roles after it
            if (flavor === "chip-local") {
                await clearChipLocalPlatformState();
            }

            await State.activateSubject(
                factory,
                false,
                test,
                undefined,
                appArgsFor(definition.appArgs?.[primaryRole], flavor),
            );
        });

        mochaTest.descriptor = test.descriptor;

        afterOne(mochaTest, State.deactivateSubject);
    });
}

/**
 * The test-level PICS expression `definition` declares, if the run's own PICS does not satisfy it.
 *
 * Both sides' own declarations overlay the device's PICS file, the DUT's side last: a capability like
 * batched invoke is the controller's to claim, a BDX receiver role is the cert app's, and everything
 * else the expression names still comes from the device (see `cert-app-pics.ts`'s
 * `picsWithOverrides`).
 */
export function unmetTestPics(definition: CertTestDefinition, pics = certPicsFile(definition)): string | undefined {
    if (!definition.pics.length) {
        return undefined;
    }

    const expression = definition.pics.join(" & ");

    return new PicsExpression(expression).evaluate(pics) ? undefined : expression;
}

/**
 * Why a controller filling one of `definition`'s roles cannot serve the test as a whole, or `undefined` where every
 * one can: the capabilities it declares, and those its adapter options imply.
 */
export function unmetControllerCapabilities(
    definition: Pick<CertTestDefinition, "controllers" | "controllerCapabilities" | "transport" | "attestation">,
    selection: ControllerSelection = resolveControllerSelection(),
): string | undefined {
    return controllerCapabilityGap(requiredCapabilities(definition), Object.values(definition.controllers), selection);
}

function requiredCapabilities(
    definition: Pick<CertTestDefinition, "controllerCapabilities" | "transport" | "attestation">,
) {
    const { transport, attestation } = definition;
    return [...(definition.controllerCapabilities ?? []), ...capabilitiesFor({ transport, attestation })];
}

/**
 * Why `definition` does not apply to `selection` at all, or `undefined` where it does: the DUT is a device, and the
 * selected implementation can only be the DUT controller (it names another for its helpers).
 */
function controllerNotApplicable(
    definition: Pick<CertTestDefinition, "dutIsDevice">,
    selection: ControllerSelection,
): string | undefined {
    if (definition.dutIsDevice && selection.helper !== selection.dut) {
        return `DUT is a device; controller "${selection.dut}" serves only the DUT role`;
    }
    return undefined;
}

/**
 * Why the DUT controller declares a capability the test case needs out of its scope, or `undefined` where it does not
 * (see {@link controllerCapabilityOutOfScope}).
 */
function outOfControllerScope(
    definition: Pick<CertTestDefinition, "controllers" | "controllerCapabilities" | "transport" | "attestation">,
    selection: ControllerSelection,
): string | undefined {
    return controllerCapabilityOutOfScope(
        requiredCapabilities(definition),
        Object.values(definition.controllers),
        selection,
    );
}

/** The controller fields of a run record: the roles, and the implementations that fill them. */
function controllerProvenance(definition: Pick<CertTestDefinition, "controllers">, selection: ControllerSelection) {
    const controllerImplementation = selection.dut;
    const helperImplementation = Object.values(definition.controllers).includes("helper")
        ? selection.helper
        : controllerImplementation;
    return {
        controller: Object.keys(definition.controllers).join(","),
        controllerImplementation,
        ...(helperImplementation !== controllerImplementation
            ? { helperControllerImplementation: helperImplementation }
            : {}),
    };
}

/**
 * The controller capability gate of {@link certTest}, for a case that drives its own run outside the DSL. Where a
 * controller filling one of `run.controllers` lacks one of `required`, it writes the evidence bundle naming the gap and
 * skips the test through `context`, before the case builds a controller or starts anything. Where there is no gap but
 * the DUT controller declares a capability of `required` out of its scope, the bundle names that instead.
 *
 * Returns the {@link ControllerSelection} it judged by; the case builds its controllers and writes its evidence from
 * that value, so they name the controller the gate admitted.
 */
export async function skipOnControllerGap(
    context: Pick<Mocha.Context, "skip">,
    run: Pick<CertTestDefinition, "tc" | "plan" | "controllers">,
    required: Iterable<ControllerCapability>,
): Promise<ControllerSelection> {
    const selection = resolveControllerSelection();
    const needed = [...required];
    const kinds = Object.values(run.controllers);
    const gap = controllerCapabilityGap(needed, kinds, selection);
    if (gap !== undefined) {
        await recordSkippedRun(run, selection, recorder => recorder.recordControllerGap(gap));
        context.skip();
    }
    const outOfScope = controllerCapabilityOutOfScope(needed, kinds, selection);
    if (outOfScope !== undefined) {
        await recordSkippedRun(run, selection, recorder => recorder.recordOutOfScope(outOfScope));
        context.skip();
    }
    return selection;
}

/**
 * Writes the evidence of a run skipped as a whole for the reason `record` states: no device starts and no controller
 * is built, so the record names the controllers that would have served the run, and no devices.
 */
async function recordSkippedRun(
    definition: Pick<CertTestDefinition, "tc" | "plan" | "controllers">,
    selection: ControllerSelection,
    record: (recorder: EvidenceRecorder) => void,
): Promise<void> {
    const recorder = new EvidenceRecorder(evidenceOutDir(), {
        tc: definition.tc,
        plan: definition.plan,
        timestamp: new Date().toISOString(),
        ...controllerProvenance(definition, selection),
        devices: [],
        matterJsCommit: await matterJsCommit(),
    });
    record(recorder);
    await recorder.flush();
    await recorder.concludeRun({ failed: false });
}

/**
 * The PICS a cert run evaluates against: the device's own file with the controller's declarations
 * overlaid.
 */
export function certPicsFile(
    definition: Pick<CertTestDefinition, "app" | "dutIsDevice" | "dutApp">,
    selection: ControllerSelection = resolveControllerSelection(),
    flavor: DeviceFlavor = resolveDeviceFlavor(),
) {
    return picsWithOverrides(chip.defaultPics, definition, selection.dut, flavor);
}

let matterJsCommitPromise: Promise<string> | undefined;

/** Computed once per process and cached; every cert test run in this process shares one value. */
function matterJsCommit(): Promise<string> {
    matterJsCommitPromise ??= execFileAsync("git", ["rev-parse", "HEAD"])
        .then(({ stdout }) => stdout.trim())
        .catch(e => {
            // Degraded provenance is not a failed run, but silence here is how a bundle comes to say
            // "(unknown)" for a reason nobody can reconstruct afterwards
            console.warn("Cert test cannot determine the matter.js commit:", e);
            return "(unknown)";
        });
    return matterJsCommitPromise;
}

/**
 * A missing image, marker or label means no chip ref is available, not a test failure — but anything
 * else that stops us reading one is reported, or a bundle silently loses the provenance that is half
 * its purpose.
 */
async function chipRefFor(flavor: DeviceFlavor, app: string): Promise<string | undefined> {
    try {
        switch (flavor) {
            case "chip-docker":
                return await chipDockerImageRevision(app);
            case "chip-local":
                return await chipLocalMarkerRevision();
            case "matterjs":
            // A wrapped script's device comes from a path, with no image or extraction behind it to name
            case "python-wrapped":
                return undefined;
        }
    } catch (e) {
        console.warn(`Cert test cannot determine the chip ref for ${flavor} app "${app}":`, e);
        return undefined;
    }
}

/**
 * Provenance for every device in a run: which binary each role ran and the revision it came from.
 *
 * `appVariant` and `appArgs` come from the started device, not the definition: a flavor that cannot
 * run a variant ignores the request, the harness adds arguments an app cannot start without, and a
 * bundle claiming what never reached the app would be a lie.
 *
 * `chipRef` is resolved once per distinct app, but only `chip-docker` actually varies with it: a
 * `chip-local` revision names the extraction directory the binaries all came from, so every device of
 * such a run reports the same one, and `matterjs` has no binary whose revision could be read.
 */
export async function deviceRecordsFor(
    flavor: DeviceFlavor,
    deviceRoles: Record<string, string>,
    devices: Record<string, Pick<CertDevice, "appVariant" | "appArgs">>,
    appArgs?: Record<string, CertAppArgs>,
): Promise<RunDeviceRecord[]> {
    const refs = new Map<string, Promise<string | undefined>>();

    return Promise.all(
        Object.entries(devices).map(async ([role, device]): Promise<RunDeviceRecord> => {
            const app = deviceRoles[role];
            let ref = refs.get(app);
            if (ref === undefined) {
                ref = chipRefFor(flavor, app);
                refs.set(app, ref);
            }

            return {
                role,
                app,
                appVariant: device.appVariant,
                flavor,

                // What the device reports having started with, as `appVariant` is: the harness adds
                // what an app cannot start without, and a bundle naming only the declaration would
                // omit an argument that changed the app's behaviour.
                appArgs: device.appArgs ?? appArgsFor(appArgs?.[role], flavor),
                chipRef: await ref,
            };
        }),
    );
}

async function chipDockerImageRevision(app: string): Promise<string | undefined> {
    const docker = new Docker();
    const image = Image(docker, `${chipImageBase()}-${app}:latest`);
    const info = await image.inspect();
    return info.Config?.Labels?.["org.opencontainers.image.revision"];
}

async function chipLocalMarkerRevision(): Promise<string | undefined> {
    const dir = await resolveChipLocalAppDir();

    let text: string;
    try {
        text = await readFile(join(dir, "CHIP_REF"), "utf-8");
    } catch (e) {
        // A tree that did not come from an extraction carries no marker, which is not a fault
        if (e instanceof Error && "code" in e && e.code === "ENOENT") {
            return undefined;
        }
        throw e;
    }

    const trimmed = text.trim();
    return trimmed === "" ? undefined : trimmed;
}

/**
 * Best-effort chip-tool build reference, reported only when this run's own configuration says where
 * chip-tool came from: `resolveChipToolBinary` (`support/chip-testing`) resolves it out of the
 * `chip-cert-bins` extraction whose stamp `chipLocalMarkerRevision` reads, but only while
 * `MATTER_CHIP_BINS_SOURCE=cert-bins`. Without that the binary comes from `MATTER_CERT_APP_DIR`,
 * whose stamp describes whatever else was extracted there — naming it would attribute a chip-tool
 * build this run cannot actually identify, and evidence that lies is worse than evidence that is
 * absent.
 */
async function chipToolRefFor(implementation: ControllerImplementation): Promise<string | undefined> {
    if (implementation !== "chip-tool" || resolveChipBinsSource() !== "cert-bins") {
        return undefined;
    }
    try {
        return await chipLocalMarkerRevision();
    } catch (e) {
        console.warn("Cert test cannot determine the chip-tool ref:", e);
        return undefined;
    }
}

/**
 * Where {@link EvidenceRecorder} writes evidence. This module is generic (no knowledge of
 * `support/chip-testing`'s own directory layout), so the registering package controls the location
 * via `MATTER_CERT_EVIDENCE_DIR`; `support/chip-testing/src/cert/index.ts` sets a default pointing at
 * its own `build/cert-evidence` before any cert test runs.
 */
function evidenceOutDir(): string {
    return env.MATTER_CERT_EVIDENCE_DIR || join(process.cwd(), "cert-evidence");
}

/**
 * `CertTest.invoke`'s `subject` parameter is typed as the generic `Subject` (shared with
 * PythonTest/YamlTest), but a cert test's primary device always comes from `subjectFactoryFor()`, so
 * it's actually a {@link CertDevice} at runtime. Narrows without a cast.
 */
function isCertDevice(subject: Subject): subject is CertDevice {
    return "flavor" in subject && "log" in subject && "exit" in subject;
}

/**
 * Wires a {@link CertTest} to real controllers and devices, built fresh for each run and closed once
 * it finishes (success, failure, or a device exiting). `contextFor` itself stays synchronous (the
 * signature `CertTest.invoke` expects); the async setup/teardown wraps `super.invoke()` instead.
 */
class WiredCertTest extends CertTest {
    #flavor: SelectableDeviceFlavor;
    #primaryRole: string;
    #deviceRoles: Record<string, string>;
    #cx?: CertStepWiring;
    /** Held apart from {@link #cx} so teardown does not depend on how long the context lives. */
    #openControllers: Record<string, ControllerAdapter> = {};
    #extraDevices = new Array<CertDevice>();
    #recorder?: EvidenceRecorder;

    constructor(
        definition: CertTestDefinition,
        descriptor: TestFileDescriptor,
        container: Container,
        selection: ControllerSelection,
        flavor: SelectableDeviceFlavor,
        primaryRole: string,
        deviceRoles: Record<string, string>,
    ) {
        super(definition, descriptor, container, selection);
        this.#flavor = flavor;
        this.#primaryRole = primaryRole;
        this.#deviceRoles = deviceRoles;
    }

    override async invoke(
        subject: Subject,
        step: (title: string) => void,
        args: string[],
        uncommissioned: boolean,
    ): Promise<void> {
        const cx = await this.#buildContext(subject);
        this.#cx = cx;
        try {
            await super.invoke(subject, step, args, uncommissioned);
        } finally {
            this.#cx = undefined;

            // The base tears down inside its own run, and does so for every path it can reach. This
            // is the backstop for the ones it cannot — a throw before that run begins would otherwise
            // leave this run's controllers open for the next test in the process. Idempotent, so the
            // ordinary path closes nothing twice.
            await this.teardown();
        }
    }

    protected override async teardown(): Promise<unknown[]> {
        const controllers = this.#openControllers;
        this.#openControllers = {};
        return this.#teardown(controllers);
    }

    protected override flavorFor(): SelectableDeviceFlavor {
        return this.#flavor;
    }

    #controllerGroups() {
        const groups = this.definition.controllerGroups;
        return typeof groups === "function"
            ? groups({ controllerSelection: this.selection, deviceFlavor: this.#flavor })
            : groups;
    }

    protected override contextFor(_subject: Subject): CertStepWiring {
        if (!this.#cx) {
            throw new Error("WiredCertTest.contextFor() called outside invoke()");
        }
        return this.#cx;
    }

    async #buildContext(subject: Subject): Promise<CertStepWiring> {
        if (!isCertDevice(subject)) {
            throw new Error(
                `Cert-test subject for "${this.descriptor.name}" does not implement CertDevice ` +
                    "(missing log/flavor/exit) — its Subject.Factory must come from subjectFactoryFor()",
            );
        }

        const devices: Record<string, CertDevice> = { [this.#primaryRole]: subject };
        const extra = new Array<CertDevice>();
        const controllers: Record<string, ControllerAdapter> = {};

        // A failure partway through must still close whatever this loop already started —
        // `invoke()`'s own finally only runs #teardown once #buildContext has returned successfully.
        // Extends over the metadata/recorder construction below too: an evidence directory this
        // run never gets to use should not leak the controllers/devices it already started.
        let recorder: EvidenceRecorder;
        try {
            // The primary already exists and holds index 0; the rest are numbered in declaration
            // order, which is what makes a role's identity the same on every run.
            let identityIndex = 0;
            for (const [role, app] of Object.entries(this.#deviceRoles)) {
                if (role === this.#primaryRole) {
                    continue;
                }
                const factory = subjectFactoryFor(this.#flavor, this.definition, app);
                // The role, not the test case's name: the primary's domain is `descriptor.kind`
                // ("cert"), and a name like "TC-DD-3.18" carries dots a matter.js subject rejects as
                // an endpoint id.
                const device = factory(`${this.descriptor.kind ?? "cert"}-${role}`, {
                    identity: identityFor(++identityIndex),
                    appArgs: appArgsFor(this.definition.appArgs?.[role], this.#flavor),
                });
                extra.push(device);
                await device.initialize();
                await device.start();
                devices[role] = device;
            }

            const provenance = controllerProvenance(this.definition, this.selection);
            let controllerBuild: Record<string, string> | undefined;

            for (const name of Object.keys(this.definition.controllers)) {
                const kind = this.definition.controllers[name];
                const controller = createControllerAdapter(
                    name,
                    {
                        transport: this.definition.transport,
                        attestation: this.definition.attestation,
                        sustainedSubscription:
                            this.definition.controllerCapabilities?.includes("sustained-subscription"),
                        groups: kind === "dut" ? this.#controllerGroups() : undefined,
                    },
                    kind,
                    this.selection,
                );
                controllers[name] = controller;
                this.#openControllers = controllers;
                await controller.start();
                if (kind === "dut") {
                    controllerBuild ??= controller.build;
                }
            }

            const [matterJsRef, deviceRecords, chipToolRef] = await Promise.all([
                matterJsCommit(),
                deviceRecordsFor(this.#flavor, this.#deviceRoles, devices, this.definition.appArgs),
                chipToolRefFor(provenance.controllerImplementation),
            ]);

            recorder = new EvidenceRecorder(evidenceOutDir(), {
                tc: this.definition.tc,
                plan: this.definition.plan,
                timestamp: new Date().toISOString(),
                ...provenance,
                ...(controllerBuild === undefined ? {} : { controllerBuild }),
                devices: deviceRecords,
                matterJsCommit: matterJsRef,
                chipToolRef,
            });
        } catch (e) {
            this.#extraDevices = extra;
            await this.#teardown(controllers);
            throw e;
        }

        this.#extraDevices = extra;
        this.#recorder = recorder;

        return { controllers, devices, recorder };
    }

    /**
     * Attaches every device's and controller's accumulated log before {@link EvidenceRecorder.flush}
     * writes it to disk. `cx.recorder` is typed as the generic `StepRecorder` (no `attachLog`), so
     * this uses the concrete instance `#buildContext` kept a reference to instead.
     */
    protected override async beforeFlush(cx: CertStepContext): Promise<void> {
        if (!this.#recorder) {
            return;
        }
        for (const [role, device] of Object.entries(cx.devices)) {
            this.#recorder.attachLog(`device-${role}`, device.log.lines);
        }
        for (const [name, controller] of Object.entries(cx.controllers)) {
            this.#recorder.attachLog(`controller-${name}`, controller.log.lines);
        }
    }

    /** Closes everything this run opened, returning what refused to close rather than deciding for the caller. */
    async #teardown(controllers: Record<string, ControllerAdapter>): Promise<unknown[]> {
        const errors = new Array<unknown>();

        for (const controller of Object.values(controllers)) {
            try {
                await controller.close();
            } catch (e) {
                errors.push(e);
            }
        }

        for (const device of this.#extraDevices) {
            try {
                await device.close();
            } catch (e) {
                errors.push(e);
            }
        }
        this.#extraDevices = [];
        this.#recorder = undefined;

        for (const error of errors) {
            console.warn("Error tearing down cert-test controller/device:", error);
        }

        return errors;
    }
}
