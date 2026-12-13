# Authoring cert tests in this directory

Guidance for whoever (human or agent) writes the next `TC-*.test.ts` here. Update this file in the
same commit as the test case that produced the insight. Report every test-plan-document discrepancy
you find (wrong field type, unmatchable log quote, an unimplementable step, …) to the maintainer
through their own todo/issue flow — this is not logged in a committed file.

## What a cert test is, and where the worked examples live

A `TC-*.test.ts` here drives one certification test plan's steps against matter.js acting as
**controller** (DUT), with a `CertDevice` (a real `chip-<app>-app` or a matter.js `TestInstance`) as
the **TH** it's proving interop against — the reverse of this package's other test kinds
(`test/app-fast`, `test/core`, …), which drive chip-tool/python against matter.js acting as
**device**. Five pilots exist; each is the reference example for a different mechanic, not just
another TC:

- **`FRAMEWORK-SMOKE`** (`test/cert-framework/smoke.test.ts`) — the minimal shape: one device, one
  controller, a response check and a device-log check, plus the evidence-writing test right after
  it. Lives outside this directory (its id is deliberately not `TC-*`: it's a framework self-test,
  not a translation of a real certification test plan) but is still the reference to start with
  before reading anything else here.
- **`TC-IDM-2.1`** (all-clusters) — single-controller/single-device read requests: wildcard vs.
  concrete `AttributePathIB` reads, line-adjacency log matching, the adoc→YAML→regex source-lookup
  flow. See "Translating a real test plan" and "Wildcard path idioms" below.
- **`TC-ACT-3.2`** (bridge) — invoking commands (not just reading), a device-flavor capability gap
  (`flavors` option) for a cluster matterjs's test app doesn't have, and tolerating an
  implementation-specific non-success response as valid evidence rather than a step failure. See
  "Declaring a device-flavor capability gap" and "Invoke-only TCs" below.
- **`TC-IDM-1.1`** (all-clusters) — a smaller invoke-only TC than `TC-ACT-3.2`: a mandatory,
  no-field command (`OnOff.on`/`.off`) that must always succeed on every flavor (no `flavors`
  restriction, no tolerated-failure response), and the first use of `CertStepOptions.notApplicable`
  for a plan step the real certification harness itself marks "Out of Scope". See "A step the plan
  itself calls out of scope" and "Promoting the command-path log check" below.
- **`TC-CADMIN-1.17`** (all-clusters) — multiple controllers against one device, pairing-code
  (rather than passcode/discriminator) commissioning, non-fabric-filtered reads, and a bounded
  "this must fail" check; its steps live in `tc-cadmin-support.ts` with TC-CADMIN-1.1, 1.2 and 1.18. See
  "Multi-controller wiring" and "Bounded negative checks" below.
- **`TC-SC-3.5`** (python-wrapped) — a script that drives its own scenario
  and only needs a human-in-the-loop (here, an automated `PromptHandler`) to react to prompts; not
  built on `certTest()` at all. See "Python-wrapped mode" below. Read this one last — it is the
  exception to almost everything above it.

Each pilot's own section further down is written chronologically (what was found while building
that TC), which is also a reasonable reading order: source lookup → single-device reads → invoking
commands → a smaller invoke-only variant → multi-controller → the python-wrapped escape hatch.

## Test cases deliberately not automated

- **TC-APPOBSERVER-13.1** (Content App Message, DUT as client): skipped. The plan's only step has the DUT send
  ContentAppMessage, and its note 1 defers argument values and the DUT state to "manufacturer provided instructions",
  so no generic case can define what the DUT should send. CHIP's tv-app TH also logs "NOT returning ContentApp
  delegate" for it.
- **TC-SC-4.4** (re-discovery after the TH's IP address changes): postponed. Step 3 changes the TH's address "by any
  means within the same network", which needs a TH whose address the harness can change and whose old address then
  becomes unreachable. Restarting the TH on a new port exercises the same DUT re-resolution, but it is not the step
  the plan describes.

## App → chip binary mapping

`certTest()`'s `app` option (and `devices`' per-role app names) is the string chip's own example
app binaries are named after: the flavor layer spawns/pulls `chip-<app>-app`, or CHIP's own name where it
differs (`appBinaryName` in `chip-app-subject.ts`), or looks up a `registerMatterJsCertSubject(<app>, ...)` registration
(`support/chip-testing/src/cert/index.ts`) for the matterjs flavor. Map a new TC's plan-doc prefix
to an app this way:

| TC prefix (examples)              | app          | chip binary               | matterjs registered today? |
| ---------------------------------- | ------------ | -------------------------- | --------------------------- |
| `IDM`, `CADMIN`, most generic/core  | `all-clusters` | `chip-all-clusters-app`   | yes (`AllClustersTestInstance`) |
| `ACT`, `BR`                         | `bridge`     | `chip-bridge-app`          | yes (`BridgeTestInstance`) |
| `KEYPADINPUT`, `TGTNAV`, other media client TCs | `tv` | `chip-tv-app` | yes (`TvTestInstance`) |
| `DRLK`                              | `lock`       | `chip-lock-app`             | yes (`LockTestInstance`) |
| `WEBRTCR`                           | `camera`     | `chip-camera-app`           | no — no matterjs camera `TestInstance` exists in this package yet |
| `SU`, `BDX`                         | `ota-provider` / `ota-requestor` | `chip-ota-provider-app` / `chip-ota-requestor-app` | yes (`OtaProviderTestInstance`, `OtaRequestorTestInstance`) |
| `TBRM`                              | `network-manager` | `matter-network-manager-app` | no — the case declares `flavors: ["chip-local"]`, which skips it before registration |
| `CNET` DUT-client (Wi-Fi / Thread)  | `wifi-network` / `thread-network` | none: chip's apps in the image have no Wi-Fi or Thread network | yes (`WiFiNetworkTestInstance`, `ThreadNetworkTestInstance`); the cases declare `flavors: ["matterjs"]` |
| `ICDB`, `ICDM`                      | `lit-icd`    | `lit-icd-app-nopersist` (variant, own-built); `lit-icd-app` (cert-bins) | yes (`IcdTestInstance`) |
| `BIND`                              | `light-switch` | `chip-light-switch-app` (not in our image) | yes (`LightSwitchTestInstance`); the cases declare `flavors: ["matterjs"]` |
| `BIND` (no Groupcast on the root)   | `light-switch-no-groupcast` | none | yes (`LightSwitchNoGroupcastTestInstance`); matterjs only |
| `BIND` (no Groupcast on the root)   | `all-clusters-no-groupcast` | none under this name; chip-local runs the `nogroupcast` variant of `all-clusters` through `appVariant` | yes (`AllClustersNoGroupcastTestInstance`); matterjs only |

A single TC may name two of these at once through `devices` — see "More than one device in a run".

The "no" rows aren't blocked on chip-local/chip-docker — those flavors only need the binary to
exist (verify with `MATTER_CERT_APP_DIR`/an app-specific image, or `MATTER_CHIP_BINS_SOURCE=cert-bins`
for the official binaries — see the root `README.md`'s "Choosing a CHIP binary source"), same as any
pilot. They're blocked
on **matterjs** only: either restrict every step to `flavors: ["chip-local", "chip-docker"]` (see
"Declaring a device-flavor capability gap" below) so the TC still registers and runs on the flavors
it can, or add the missing `TestInstance` + `registerMatterJsCertSubject(...)` call first if
matterjs coverage is actually wanted. A step-level restriction does not skip the registration: every
`app` such a TC's `certTest()` names must have a `registerMatterJsCertSubject` entry, even one whose
matterjs implementation is capability-incomplete for that TC, or the whole `test/cert/**/*.test.ts`
file set throws at load time under the matterjs flavor (see "Declaring a device-flavor capability
gap"). The one way around it is a test-level `certTest({ flavors })` that leaves `matterjs` out, which
skips the case before any subject is built (`TC-TBRM-3.1`).

## Flavor policy: chip is the pass/fail bar, matterjs is optional

Three flavors can be selected (`SelectableDeviceFlavor` in `cert-context.ts`): `chip-local`,
`chip-docker`, `matterjs`. `DeviceFlavor` adds `python-wrapped`, which only ever appears in evidence,
for a device a wrapped python script spawns for itself.
Code that branches per flavor asks `flavorFamily()` (or picks a value with `forFlavor()`), never
`startsWith("chip")` or `=== "matterjs"` on a device flavor. A log check given a flavor of neither family
resolves `"unverified"` through `forFlavor`; a yes/no question about the family answers as for a flavor that
is not the one asked about. No run hands `python-wrapped` to these helpers today.

The convention this series has followed, worth stating explicitly for the next TC:

- **At least one chip flavor (`chip-local` or `chip-docker`) passing is the actual certification
  claim.** A cert TC exists to prove matter.js's controller interoperates with the reference chip
  implementation — a chip flavor is what any TC here is ultimately for. `chip-docker` is currently
  non-functional end-to-end (see the root `README.md`'s cert section for why); `chip-local` is the
  practical way to get real chip-side evidence today, and satisfies the "at least one chip flavor"
  bar every pilot so far has used.
- **`matterjs` is the fast, no-binary dev loop, not a certification claim on its own.**
  It's what you run while iterating on a TC's step logic before touching a real binary at
  all, and it's also useful for confirming matter.js's own controller-side response shape
  independent of chip's TH-side implementation quirks. But a TC that only ever runs green on
  `matterjs` and skips or has never been tried against a chip flavor hasn't actually demonstrated
  interop with anything.
- **Every device-log check supplies a `chip:` pattern, and a `matterjs:` pattern wherever
  matter.js's own log carries the same claim.** The two logs are shaped differently rather than one
  being poorer: chip prints a structured `CHIP:DMG:` decode dump spanning a dozen lines where
  matter.js names a whole interaction, and every path it carried, on one line. So a matterjs pattern
  is a separate authoring job, not a translation of the chip one — which is why
  `expectAdjacentLines`/`expectSequence` take a `{chip, matterjs}` pair of sequences whose lengths
  differ. A check with no pattern for the running flavor resolves `"unverified"`, which leaves that
  step's device-side claim resting on nothing observed — so the step's verdict becomes
  `"unverified"` and the run fails over it. Write the missing pattern; where this run genuinely cannot
  observe the claim, say why in the check's own `accepted: "<why>"`, which keeps its step at `"pass"`.
  That field is for a claim no pattern could ever match here — the app has no such cluster, the
  controller has no such callback — not for a pattern nobody has written yet, and it belongs on the one
  check that cannot be settled rather than on the step, so a second gap in the same step still fails
  the run. `RunRecord.unverifiedChecks` counts every unverified check, accepted or not, so a bundle
  says how much of the run rests on nothing observed.

  Two things bite when writing the matterjs half:

  - **What chip spreads over a block of lines, matter.js often puts on one.** A second check about
    the same message therefore cannot start searching after the line the first one matched, or it
    reads the next message instead — `sameMessageFrom(flavor, earlier, mark)` is that rule.
  - **What matter.js spreads over several lines, it interleaves with its own work.** Where a claim
    needs more than one of its lines (a subscribe's flags, its paths, the intervals it accepted),
    pass `matterjs: { ordered: [...] }` rather than a plain array: a plain array demands
    consecutive lines, which is right for chip's dump and wrong here.
- Use `CertStepOptions.flavors` (see "Declaring a device-flavor capability gap") when a TH app
  genuinely lacks a capability on one flavor — not as a way to avoid running a TC against chip at
  all.

## PICS handling

Two independent PICS mechanisms exist, and only one of them is live against today's flavors:

- **`certTest()`'s own `pics: string[]` option** becomes the whole TC's `TestDescriptor.pics` (AND-
  joined). This is what a CLI-level `--pics=<file>` run would filter whole test *files* on
  (`chip.ts`'s `.include()`), mirroring the existing py/yaml harness's own top-level PICS gate — no
  current cert pilot run has exercised this path with a real filter file, so treat it as
  transcription for the record (matching the plan doc's own PICS list for the TC) rather than a
  verified-live gate.
- **Per-step `pics: "<expression>"`** (`CertStepOptions.pics`, e.g. `"ACT.C.C0x.Tx"`) is evaluated
  against `subject.pics` (a `PicsFile`, via `PicsExpression.evaluate`) once per run, before that
  step executes (`cert-test.ts`'s `stepPicsMet`). A step whose PICS expression evaluates false is
  recorded `"skipped"` with a reason, same treatment a `flavors` mismatch gets.
- **Every flavor has a real `PicsFile`.** `matterjs` gets it from the underlying `NodeTestInstance`,
  the chip subjects from the harness container's own certification file (`chip.defaultPics`), so the
  per-step gate is live everywhere. `stepPicsMet` still treats an unavailable file as "met", but that
  only happens before the container is up.
- **A key naming the client side describes the controller, not the TH.** The container's file
  describes a device, so it answers 0 for `ACT.C.C00.Tx` and for `MCORE.ROLE.COMMISSIONER` — the
  capabilities the DUT of those steps needs are the *controller's*, and each adapter declares them
  (`MATTERJS_CONTROLLER_PICS`/`CHIP_TOOL_CONTROLLER_PICS`/`MATTERJS_SERVER_CONTROLLER_PICS`, overlaid by
  `controllerPicsOverridesFor`).
  Gating a step on a `.C` key the adapter has not declared is how a step comes to skip on every leg
  without anyone noticing, so declare it there rather than expecting the device file to carry it.
  The *controller* overlay is for what the controller is, never for what the TH advertises:
  `certPicsFile()` feeds every cert test's report, so a device-scoped key declared there would make
  every run's evidence claim something about its TH that the TH never said.
  `MCORE.DD.DISCOVERY_BLE`/`DISCOVERY_PAF` are the device's, and a test in
  `controller-adapter.test.ts` holds the adapters to it. A key that *is* the device's belongs in the
  cert app's own declaration instead (`registerCertAppPics`, see "A case whose DUT is a device
  declares its own PICS"), which is scoped to the app and flavor that answer it.
- **`RunRecord.picsSkips` counts what the gate excluded**, which is the instrument for exactly that
  mistake: a count that moves without the plan moving means a PICS value is wrong, not that the run
  had less to test.

## Running these tests locally

The root `npm test` does **not** cover this package: `support/chip-testing/package.json` sets
`nacho.test: false`, because the app legs need Docker and chip binaries, and the opt-out is per
package rather than per spec. The hermetic tests under `test/cert-framework/**` are dropped with
them. A cert change therefore needs its own command, run before the change is declared done:

```bash
# what CI runs (the package builds esm only)
npm --prefix support/chip-testing run test-cert-framework -- --no-pull

# one leg, for iteration
MATTER_TEST_SHUTDOWN_TIMEOUT_MS=15000 npx matter-test esm -p support/chip-testing \
    --spec "./test/cert-framework/*.test.ts"
```

`--prefix` rather than a `cd`, so a second command still resolves against the repository root.
`--no-pull` because `pull` defaults to true, and CI pulls the image once itself and passes the same
flag.

Docker is required either way, and no flag avoids it: the specs themselves use fakes, but
`test/test.config.ts` awaits `chip.initialize()` at module scope, so every leg starts the harness
containers before any spec runs. Moving that start into a before-run hook does not work: `chip("X/*")` resolves its
descriptor globs and PICS while the spec files load, `RvcTestInstance` loads its PICS at import, `matter-test
inspect` reads the default PICS without running hooks, and specs such as `TC-SC-3.5` read `chip.container`
without defining a harness test.

The second form sets `MATTER_TEST_SHUTDOWN_TIMEOUT_MS` by hand because it bypasses the npm script
that would have set it — without it a run can end in exit 101 during normal cleanup (see
"Resolved: exit-101 flake after decommission-of-self" below).

What not to reach for: `npm test -- -p support/chip-testing` looks like the same thing and is not. The
root script is `matter-test -w`, so `-w` arrives with it and queues web tests for a package that has
none.

CI runs these as the `test-cert-framework` gate that `test-cert` depends on
(`.github/workflows/chip-cert-tests.yml`). Note what triggers that workflow: a daily schedule,
`workflow_dispatch` (which `release-npm.yml` uses for every official release), and a **push** whose
changed paths match its `prepare` filter (or whose head commit message carries `[execute-certtests]`)
— there is no `pull_request` trigger, and
`prepare` is gated on `github.repository == 'matter-js/matter.js'`. So an in-repo branch push runs
it; a fork PR does not, and the paths filter diffs against `main` rather than the PR base. A
root-level "suite green" says nothing about this directory either way.

## Evidence expectations

Every run writes one `result.json` (`EvidenceRecorder.flush` writes it, `concludeRun` settles its
verdict; shape: `RunRecord` in `evidence.ts`) plus one `<name>.log` per `attachLog` call (`device-<role>.log`, `controller-<name>.log`) to
`${MATTER_CERT_EVIDENCE_DIR}/<timestamp>-<tc>/`. A step's own evidence lives in `RunRecord.steps[]`
as `{ step, text, expected, checks: CheckRecord[], verdict, skipReason? }`; `CheckRecord` is
`{ type: "response" | "device-log" | "network", verdict: "pass" | "fail" | "unverified", detail?,
pattern?, matched?, logLine?, accepted? }`.

What a check's `type` should be:

- **`"response"`** — the controller-observed outcome (an attribute value, an invoke status, a
  read/write success or rejection). This is the check that actually proves matter.js's controller
  behavior; it should be present on essentially every step and should resolve `"pass"`/`"fail"`, not
  `"unverified"`, on every flavor including `matterjs`.
- **`"device-log"`** — a pattern match against the TH's own stdout (via `LogFollower.expect`,
  usually wrapped so a timeout/close error becomes a recorded `"fail"` rather than propagating
  uncaught: a log-check error that escapes ends the step before its other checks are recorded, which
  is an evidence gap, not just noise). `"unverified"` means no pattern
  was supplied for the running flavor (see "Flavor policy" above) — an evidence gap that fails the
  run until the pattern is written or the check states why it cannot be settled here, rather than a
  claim about the device.
- **`"network"`** — `expectMdns`'s own check kind (mDNS record presence/absence).

A step passing means its `run` callback didn't throw *and* every check it recorded was settled — a
`"fail"` check is recorded rather than acted on, so a check that must gate the step still has to
throw (see "Shape of a cert test" above; this is the single easiest mistake to make writing a new
step), while an `"unverified"` check that did not state why makes the step `"unverified"` on its own.
A step that recorded no check at all ends `"unverified"` too: a precondition step that only commissions or
sets up state still records what it established (the node the commissioning assigned, the TH's own
completion line — `commissionChecked` in `tc-dd-support.ts`).
`RunRecord.verdict` is computed by `EvidenceRecorder`, not hand-set: until `concludeRun` runs ⇒
`"incomplete"`; then `deviceExit`/`finalizationError`/`teardownError`/`evidenceError` set, the run's
own reported failure (`runError`) where that failure is not merely an unverified step, or any step
`"fail"`/`"aborted"` ⇒ `"fail"`; else any step `"unverified"` ⇒ `"unverified"`, which fails the run;
else any step `"pass"` ⇒ `"pass"`; else (every step skipped, or zero steps ran, e.g. `TC-ACT-3.2`
under `matterjs` or `TC-SC-3.5` when its prerequisite is missing) ⇒ `"skipped"`.

A `"skipped"` run-level verdict is a legitimate, expected outcome for a flavor-gapped or
prerequisite-blocked TC — it is not the same as `"fail"`, and shouldn't be treated as a failure when
triaging a run. `"incomplete"` is the opposite: the run never got far enough to state a verdict, so
treat it as a failed run whose cause is outside the record.

Every attached `.log` also carries a step-boundary banner (chip python/yaml style) at the point a
step starts and again when it ends (`<tc> — Test Step <number>: <text>` / `<tc> — Test Step
<number>: PASS|FAIL|UNVERIFIED|SKIPPED|ABORTED`, each between a rule of dashes). `CertTest.invoke()`
(`cert-test.ts`) injects these via `LogFollower.annotate()` into every device's and controller's log
buffer; they're flagged synthetic so a step's own `log.expect()` never matches one, even against a
catch-all pattern. This is purely for log readability — it doesn't change `RunRecord`'s shape.

## Shape of a cert test

```ts
certTest("TC-XXX-0.0", { plan: "n/a" | "<plan doc id>", pics: [], app: "all-clusters" })
    .step(1, "description", async cx => {
        const dut = cx.controllers.dut; // ControllerAdapter
        const th = cx.devices.th; // CertDevice
        // ...
        record(cx, { type: "...", verdict: "pass" | "fail", detail: "..." }, "what this check is");
    });
```

- `cx.recorder.check(...)` only records evidence; it does **not** fail the step. A step fails by
  throwing from `run`. So a check that should gate the step goes through `record(cx, check, what)`
  (`tc-support.ts`), which records it and throws `CertCheckFailedError` on `"fail"` — hand-rolling
  the `if (verdict === "fail") throw` after a `check()` is how one such gate came to be missing.
  `"unverified"` passes through rather than throwing: that is what a log check reports on a flavor
  nobody wrote a pattern for, and the engine turns it into the step's verdict instead.
  Use `cx.recorder.check` directly only for a record that is provenance rather than a gate — the
  unconditional "this is what the DUT answered" line beside an `await` that would have thrown.
- Never throw a plain `Error` from a step: `CertCheckFailedError` is the step-assertion type, and
  `InternalError` is for a harness invariant that cannot hold.
- A budget in this directory is a `Duration` (`Seconds(15)`, not `15_000`). The framework underneath
  takes plain numbers, since `@matter/testing` carries no dependency on the library; a `Duration` is
  milliseconds, so it crosses that boundary as a value — `{ flavor, timeoutMs: timeout, from }`.
- Two log budgets, and they are not interchangeable. `LOG_TIMEOUT` (`tc-support.ts`, 15 s) bounds a
  wait for a line the step has already caused — the device writes it while answering the interaction
  the step drove, so the budget only covers the write and the follower's pump. It absorbed
  TC-IDM-4.1's old ack budget, which had the same value and the same argument.
  `COMMISSIONING_LOG_TIMEOUT` (`tc-dd-support.ts`, 30 s) bounds a line a device prints as it comes
  up or is commissioned, with discovery, PASE, CASE and the commissioning exchanges in between.
- A step whose only job is to produce something the next step consumes — a substituted QR payload, a
  manual pairing code — still has a checkable claim: that the artifact carries the substitution the
  plan asked for. Read it back (`checkGeneratedPayload`/`checkGeneratedManualCode` in
  `tc-dd-support.ts`) instead of recording a hard-coded `"pass"` whose `detail` asserts a property
  nobody looked at. Know what this is worth: the artifact is produced and read back in-process, so
  the check catches a wiring or generator bug in the step, **not** anything the DUT or the TH did —
  it is not interop evidence, and the `.b` step that feeds the artifact to the DUT is what carries
  that. A step generating several artifacts records them through `recordAll` (`tc-support.ts`), which
  puts every one in the evidence before failing; `record` in a loop stops at the first bad one.
- **A step records every check it claims before it fails.** `record()` throws on a fail, so it only
  fits a step's last check or a check every later one depends on; code after a failing `record()`
  never runs. Otherwise turn each action's outcome into a check as it happens (`attempt()` for a call
  that may throw, `invokeCommand()` for an invoke with its response, status and CommandDataIB log
  checks) and record the list once: `recordAll` when nothing can throw in between, `withChecks` when
  an action can, so checks collected before a throw still reach the evidence. Take the TH's log check
  even when the DUT's action failed — it shows whether the request reached the TH. Leave out a check
  whose expected values depend on a failed action instead of matching it against less.
- `certTest` registers the mocha `it()` immediately; `.step()` calls append to it and may continue
  after `certTest()` returns (see `cert-dsl.ts`'s `certTest`/`defineCertTest`).
- Role names: `cx.controllers.dut` / `cx.devices.th` are the defaults (`controllers: { dut: "dut" }`,
  `devices: { th: options.app }`). Override via `certTest`'s `controllers`/`devices` options for
  multi-controller/multi-device TCs (e.g. `th_cr2`).

## Time between two cases

mDNS caches keep a withdrawn record for one more second (RFC 6762 § 10.1). Every primary TH advertises discriminator
3840, so a case that starts within that second can find the TH of the case before. The harness therefore waits until
`WITHDRAWN_RECORD_LIFETIME_MS` after the last TH closed before it starts the next one (`MdnsWithdrawal`). The wait does
not cover records that were never withdrawn.

## Commission/decommission lifecycle

Devices in this directory run in-process on the **shared host network** for the whole mocha process
(see `NodeTestInstance`'s `Environment.default`-rooted environment) — a fabric/session left behind by
one test can stall a *different* test's commissioning/decommissioning later in the same run.

**Cleanup belongs in `certTest(...).finalize(...)`, never in a step.** The engine runs the finalizer
once after the last step whatever happened to the steps — passed, failed, aborted, or skipped by a
`pics`/`flavors`/`notApplicable` gate — and before the evidence is flushed, so the decommission
traffic still lands in the attached logs. A step's own body cannot own cleanup, because that step is
skippable: `TC-IDM-4.1`'s cleanup rode on a step gated on
`MCORE.IDM.C.SubscribeRequest.Attribute.DataType_UnsignedInteger`, so an unmet PICS would have ended
the run with the node still commissioned and its subscriptions live.

```ts
const commissioned = new CommissionedRefs();

certTest("TC-XXX-0.0", { ... })
    .step(1, "...", async cx => {
        commissioned.set("dut", await cx.controllers.dut.commission({ ... }));
        // ... checks ...
    })
    .step(2, "...", commissioned.withRef("dut", async (cx, ref) => { /* ... */ }))
    .finalize(cx => commissioned.decommissionAll(cx));
```

`decommissionAll` **throws** (`CertCleanupError`) when a node stays commissioned; the engine records
that as `RunRecord.finalizationError`, which makes the run's verdict `"fail"` on its own. It does not
displace an earlier step failure — that stays the run's outcome, with the cleanup failure alongside
it in the evidence. A cleanup failure this suite swallowed into a `console.warn` once already went
unnoticed across passing runs, which is why it is loud now.

**A TC owing more than one cleanup uses `runCleanups`, not a `try`/`finally`.** `finally` runs both
but reports only the last one's failure, and the two name different state the next run inherits — an
outstanding commissioning attempt is not a substitute for a fabric left on the TH. `runCleanups` runs
each in order, rethrows a lone failure unchanged so its own type survives, and joins several into one
`CertCleanupErrors` — a `MatterAggregateError` whose message names every failure, because the message
is all the engine keeps of a finalization failure, with the originals as its causes:

```ts
    .finalize(cx => runCleanups(() => refusals.settle(cx), () => commissioned.decommissionAll(cx)));
```

`CommissionedRefs.withRef(role, run)` only requires the role's ref up front and threads it in; the
old `guarded()` wrapper, which decommissioned on a step's own failure, is gone — the finalizer covers
that case, and a cleanup failure raised from inside a step's `catch` would have masked the step's own
error.

## `expectMdns` (`src/cert/mdns-check.ts`)

- **Only answers received on the wire after the call started are evidence; no cache is read.** `probeMdns`
  (`src/cert/mdns-probe.ts`) works on the shared `MdnsService` socket only: it lists the interfaces
  (`network.getNetInterfaces()`, or the socket's own interface), sends with `MdnsSocket.send`, reads
  `MdnsSocket.receipt`, and registers its query names with `registerRelevantNames` for the check's lifetime.
  Registering turns the relevance filter on for that socket if no owner had done so. Queries carry no known answers
  (RFC 6762 §7.1), and only records from responses count, never another host's known-answer list. The verdict rule
  is written once, in the JSDoc of `Observation.stateAt` there; read it there.
- **Every absence check needs a positive control.** `checkMdns` returns, next to the `CheckRecord`, an
  `MdnsControl`: per target, the interfaces on which an answer to one of its own probes arrived. An announcement or
  an answer to another querier proves nothing unless it lands inside a probe's grace on that interface; multicast
  answers carry no query id, so that one case cannot be told apart. The absence check takes the control as
  `options.control` and counts only probes that left on every address family of a proven interface. A target the
  control did not prove fails at once, and a missing `control` throws `ImplementationError`. So a wrong instance
  name, or a device our probes do not reach, fails instead of passing as withdrawn. The control stays out of the
  recorded `CheckRecord`. `recordUnpair`, step 7 of TC-CADMIN-1.17 and 1.18 (`fabricRemovalCase`) and every window a
  later `noRecordOrNoPase` probes (`checkWindowAdvertised`, which keeps the control as `OpenedWindow.advertised`)
  record the presence check before the action, so a device that does not answer fails the step there.
- **A goodbye is named only if it arrives during the absence check's window**, which starts after the action. A
  goodbye sent during `decommission()` or `RemoveFabric` is therefore normally not seen, and its absence from the
  detail says nothing about whether the device sent one.
- **On win32 a presence check always fails.** There the interface of a received packet is the numeric IPv6 scope
  id, which matches no interface name a probe left on. That is a false fail only; cert does not run on Windows.
- `commissionable: true|false` is scoped to the device via its `commissioning.discriminator`: the probe asks for
  the `_L<d>` subtype PTR, and a PTR record counts in the answer or the additional section of a response. A
  commissionable absence check takes no instance names: every PTR answer counts against it, so a TH that
  advertises again under a new name fails it, and so does another device that still advertises the same
  discriminator. `noRecordOrNoPase` accepts that false fail because its PASE half decides then; all THs share one
  host, so their answers cannot be told apart by source address. Every primary TH uses discriminator 3840, so the
  discriminator alone also accepts an earlier TH that still answers. For the TH, pass
  `options.commissionableInstanceNames` from `thCommissionableInstanceNames(th)` (`tc-dd-support.ts`): every
  instance the TH's log names once it decided to advertise. A matter.js TH draws a new instance each time it
  advertises again, so all count. A chip platform build on Darwin may name none at boot; the list is then empty and
  the check matches by discriminator. `commissionableCheck(th)`, `recordCommissionable` and `recordDiscoveredTh` do
  this. A window opened with a fresh discriminator needs no instance name.
- `operationalRecords` is all or none: the number of `options.operationalInstanceName` entries, or 0. Any other
  count throws `ImplementationError`.
- `operationalRecords: n` **requires** `options.operationalInstanceName`. There is no way to derive a
  device's operational mDNS instance name from `CertDevice` alone (it needs the compressed fabric id
  and assigned node id, known only to whichever `ControllerAdapter` commissioned it). Obtain it after
  commissioning via `await dut.node(ref).operationalMdnsInstanceName()` and pass it through:

  ```ts
  const operationalInstanceName = await dut.node(ref).operationalMdnsInstanceName();
  const result = await expectMdns(th, { operationalRecords: 1 }, { operationalInstanceName });
  ```

  Do **not** be tempted to "count every `_matter._tcp` instance on the network" as a shortcut — this
  was tried and measurably fails: on a normal LAN (let alone a shared CI host running other cert tests
  concurrently) there are typically dozens of unrelated operational advertisements, and the count is
  never a stable proxy for "this device". `expectMdns` throws `ImplementationError` if
  `operationalRecords` is requested without `operationalInstanceName`, specifically so this mistake is
  loud rather than an intermittently-flaky check.
- Every `ControllerAdapter` implementation reports `operationalMdnsInstanceName()`, and they agree:
  `ChipToolControllerAdapter` reads the accessing fabric's own `RootPublicKey` and `FabricId` from a
  fabric-filtered `OperationalCredentials.Fabrics` read on that node, computes the compressed fabric id
  from those, then feeds the same `getOperationalDeviceQname`. Do not reintroduce a derivation from
  chip-tool's `--commissioner-name`: that argument is per command and defaults to `alpha`, so a
  launch-time value does not describe the fabric a later command actually runs on — every role but one
  then computes a name the node never advertises, which is a failure the mDNS check reports as a
  missing record rather than as a wrong name.

## Framework gotcha: `Boot.init`, not a one-time guard, for anything touching `Logger.destinations`

`beforeEachFile()` (`packages/testing/src/mocha.ts`) calls `Boot.reboot()` before **every spec file**,
and `Logger.ts` registers a `Boot.init` that replaces `Logger.destinations` with a fresh object on
every reboot. A module-level "install once" boolean guard around a `Logger.destinations[...] = ...`
assignment (the original pattern in both `index.ts`'s device log capture and
`InProcessControllerAdapter.ts`'s adapter log capture) only ever runs during the *first* spec file in
the process — every subsequent cert-test file's log lines silently go nowhere, because the guard skips
re-registering into the fresh `destinations` object. This was invisible until a second
cert-test file alongside `smoke.test.ts`; it will resurface for any *new* module-level registration
against `Logger.destinations` (or anything else `Boot.reboot()`-resettable) unless it's wrapped in
`Boot.init(() => { ... })` instead of a boolean guard.

## Resolved: exit-101 flake after decommission-of-self ("process did not exit cleanly")

Closing a `CommissioningController` (e.g. `InProcessControllerAdapter.close()`) after a
decommission-of-self used to fail the test runner's clean-exit check (`Error: Tests passed but
process did not exit cleanly after 5s.`, exit code 101) roughly ~75% of the time, even though every
mocha assertion passed.

**Root cause (verified via `MatterHooks.generateDiagnostics()`'s Lifetime dump and a
`SHUTDOWN_TIMEOUT_MS` diagnostic bump):** decommissioning your own fabric runs `Fabric.leave()`
(`packages/protocol/src/fabric/Fabric.ts`), which flushes every subscription on the session being
torn down (`closeSubscriptions(true)`) before closing it. The legacy `CommissioningController`
auto-subscribes to the whole node on commission (`PairedNode`'s default `autoSubscribe`), so there is
always a live `ServerSubscription` (`packages/node/src/node/server/ServerSubscription.ts`) to flush.
That flush sends one final data report on the about-to-close session and then closes its exchange
gracefully (no `cause`), which makes `MessageExchange.close()`
(`packages/protocol/src/protocol/MessageExchange.ts:1102-1124`) wait out a full MRP resubmission
budget (`MRP.MAX_TRANSMISSIONS`-many backoff intervals, several seconds by design, per Matter Core §
4.12.2.1) for that flush's ack before the exchange — and with it the subscription's `closing`
lifetime, then the session, then the session manager — can finish disposing. This is correct,
spec-compliant MRP behavior, not a leak; it just routinely takes longer than the test harness's fixed
5s post-test grace period. Confirmed by raising that grace period alone (no other change): the same
`InProcessControllerAdapter` test went from ~75% exit-101 to 0/8 clean exits, each finishing well
under 20s.

**Fix, in scope for this framework (not core matter.js):** `packages/testing/src/cli.ts`'s shutdown
grace period is now overridable via `MATTER_TEST_SHUTDOWN_TIMEOUT_MS` (default unchanged at 5s for
every other package). `support/chip-testing`'s own `test-cert` npm script sets it to 15s, so
`npm run test-cert` is resolved. A run that bypasses that script — a direct
`npx matter-test --spec=test/cert/...` invocation of a single TC — still needs the variable set by
hand (see the root `README.md`'s "Running" section for the exact form); it is not resolved for that
path, and there is no package-wide default that covers it (a `.matter-test.json` `env` override would
work, but that file is gitignored/personal-only, so it can't be the checked-in fix). If a future TC
adds its own decommission-of-self and still intermittently hits exit 101 despite the variable being
set, that's new evidence, not a repeat of this one — re-diagnose rather than assuming it's the same
bounded wait.

## Translating a real test plan into a `TC-*.test.ts` (source lookup flow)

Established while building `TC-IDM-2.1.test.ts` (steps table has ~21 rows of wildcard/data-type read
requests):

1. **Start with the plan doc** (`chip-test-plans/src/<doc>.adoc`) for the step numbering, verbatim step
   text, expected-outcome text, and per-step PICS — that's what `certTest()`'s `.step(number, text, run,
   { pics, expected })` transcribes.
2. **Check for a `Test_TC_<ID>.yaml` under `connectedhomeip/src/app/tests/suites/certification/`
   matching the exact TC id first**, before falling back to a sibling TC's YAML (e.g. the brief pointed at
   `Test_TC_IDM_1_1.yaml` as a format example, but `Test_TC_IDM_2_1.yaml` — the exact match — existed and
   had real captured `AttributePathIB` blocks for every step; always check for the exact file before using
   a neighbor's as a stand-in). Its `verification:` blocks show real captured chip log output for each
   step — that's the source for regex derivation, not the adoc (which has no log examples at all).
3. **Don't copy the YAML's literal numeric values** (endpoint/cluster/attribute ids) — those are just one
   illustrative example from whoever captured that YAML. Pick your own concrete attribute paths that (a)
   exist on both the matter.js test app (check the `AllClustersTestInstance.ts`/equivalent source) and the
   real chip app (check its `.matter`/`.zap` file's `endpoint N { server cluster X { ... } }` blocks) and
   (b) exercise the specific path shape or data type the step calls for. Verify cluster/attribute name
   spelling against `packages/model/src/standard/elements/*.element.ts` (`Matter.clusters.require(name)`
   uses the same camelCase-from-PascalCase convention already established in `smoke.test.ts`).
4. **A YAML step's `verification:` text can itself be wrong.** `Test_TC_IDM_2_1.yaml`'s step 20
   verification block describes the *opposite* direction from this TC's own DUT-as-client premise
   (reads TC-IDM-2.2's captures, not this TC's). Cross-check a YAML capture's own prose against the
   adoc's step text for the *same* TC before trusting it; report a mismatch to the maintainer rather
   than silently working around it in code.

## chip's structured protocol logging needs explicit flags — and is colorized even when piped

A locally-built `chip-<app>-app` binary (verified against a `darwin-arm64-all-clusters` build; almost
certainly true of the Linux/docker builds too) logs only its terse progress categories (`[EM]`/`[IN]`/
`[SC]`/`[DIS]`) by default — the structured `CHIP:DMG:`-prefixed `ReadRequestMessage =` / `AttributePathIB`
decode dumps every step in this TC's log check depends on **never appear at all** without
`--trace_log 1 --trace_decode 1`. `chip-app-subject.ts`'s `ChipLocalDevice`/`ChipDockerDevice` now pass
these unconditionally (`TRACE_ARGS`) — no per-TC opt-in needed, since any future TC that checks chip's
protocol-level log output needs them too.

Once those flags are on, chip's own stdout is ANSI-colorized *even though it isn't a TTY* (a raw line
looks like `\x1b[0;34m[1786133143.490] [pid:tid:chip] [DMG] \t\tAttributePathIB =\x1b[0m` — literal escape
sequences, not terminal rendering). A pattern anchored on end-of-line (`$`) never matches the visible text
because the trailing ANSI reset sequence comes after it. `LogFollower` now strips ANSI (`deansify`, already
used by the py/yaml harness for the same reason — see `yaml-test.ts`) from every line as it's buffered, so
patterns like `/Attribute = 0x0000_0002,\s*$/` work as written and evidence `.log` files stay human-readable.
This is a framework-level fix (`log-follower.ts`), not something an individual TC needs to work around.

## Wildcard path idioms (`TC-IDM-2.1`)

- **`AttributePathSpec`'s wildcard fields map straight to `readAttribute`.** Any subset of
  `endpoint`/`cluster`/`attribute` can be `undefined`; `InProcessControllerAdapter.readAttribute` already
  handles every combination (no adapter extension was needed for read-side wildcarding itself). A concrete
  path (all three set) returns the raw value; anything else returns
  `{endpoint, cluster, attribute, value}[]`.
- **A wildcard read tolerates per-item statuses; a concrete read does not.** `readAttribute`'s status-throw
  used to fire on *any* non-empty `attributeStatus`, wildcard or not. A full-wildcard read against a real
  chip-all-clusters-app legitimately returns both data *and* status entries in the same response (e.g.
  `UNSUPPORTED_ATTRIBUTE` for a hidden manufacturer-specific test cluster's own attributes, mixed in with
  hundreds of successful reads) — that's normal wildcard-expansion behavior, not a failure. Fixed in
  `InProcessControllerAdapter.readAttribute`: the status-throw now only applies to concrete paths; a
  wildcard read returns whatever data it got and ignores per-item statuses.
- **chip prints Endpoint/Cluster as bare *lowercase* hex (`0x1d`, no padding) but Attribute as an 8-digit,
  underscore-grouped, *uppercase* MEI (`0x0000_FFFD`)** — verified against real trace-decode output, not
  guessed from the adoc/YAML (whose own example ids happened to be single digits, which don't disambiguate
  case). Get this wrong and every field-line pattern silently times out instead of failing fast, since
  `log.expect` just never finds a match.
- **Matching one `AttributePathIB`'s exact field set (not just "does the value appear somewhere") needs
  line-adjacency, not a single regex.** chip logs each present field on its own `CHIP:DMG:` line inside the
  `AttributePathIB = { ... }` block, in a fixed Endpoint→Cluster→Attribute order, with *no line at all* for
  an absent (wildcarded) field. `LogFollower.expect` only tests one pattern against one line at a time, so
  verifying "exactly these fields, in this order, nothing extra" means chaining `expect()` calls — each
  one's `from` set to the previous match's `index + 1` — and failing if a match doesn't land exactly there.
  See `tc-support.ts`'s `expectAttributePathIB`/`attributePathIBSequence`, promoted there once
  TC-IDM-3.1/TC-IDM-4.1 needed the same shape of check as this TC.
- **Every path check in this TC now carries both flavors' patterns.** chip's is the decode-dump
  sequence above; matter.js names the read and every path it carried on one line, which
  `expectAttributePathIB` matches through `matterjsPath` (see the flavor policy above). The response
  checks still carry the behavioral claim on either flavor — the device-log check is the TH-side
  corroboration of it.
- **Never leave the DUT commissioned.** With ~21 steps sharing one commissioned node, the step engine aborts
  (skips, doesn't run) every step after the one that threw — see `cert-test.ts`'s `invoke()`. A step skipped
  before it runs (PICS, flavor, a declared controller capability the controller lacks) lets later steps run.
  Either way a decommission written into any single step is unreliable. `.finalize()` owns it instead (see
  "Commission/decommission lifecycle" above).

## Declaring a device-flavor capability gap (`TC-ACT-3.2`)

A TC's TH app can exist for some flavors but not support the cluster/commands the plan needs on others
— `TC-ACT-3.2` needs an Actions cluster on the bridge app, which the real `chip-bridge-app` has (even if
most of its commands aren't implemented) but matter.js's own `BridgeTestInstance` doesn't have at all. The DSL had no way to express "this step/TC only makes sense on
some flavors" before this TC, so it gained one: `CertStepOptions.flavors?: SelectableDeviceFlavor[]`
(`cert-dsl.ts`), threaded through to `CertStepDefinition.flavors` (`cert-context.ts`) and checked in
`CertTest.invoke()` (`cert-test.ts`) via `currentFlavor()` (every device in one run shares the same
flavor, so any one's `.flavor` speaks for the whole run) — a step whose `flavors` doesn't include the
current one is recorded `"skipped"` with a `skipReason`, the same outcome a PICS mismatch gets, before
`stepDef.run` is ever called. Omitting `flavors` runs the step on every flavor (prior behavior,
unchanged for every existing TC).

**This only helps once the flavor can construct *some* subject for the app at all.**
`certTest()`'s `describe()` body resolves a `CertDeviceFactory` for the TH app immediately at file-load
time (`subjectFactoryFor` in `cert-dsl.ts`), regardless of any step's `flavors` — a `flavors` restriction
only skips *step execution* later, it can't skip *registration*. `support/chip-testing/src/cert/index.ts`
must have `registerMatterJsCertSubject(app, ...)` called for every `app` any cert TC's `certTest()` names,
even an app whose matterjs implementation is capability-incomplete for that TC (e.g. `BridgeTestInstance`
has no Actions cluster at all) — otherwise the whole file throws at load time for every TC in the process,
not just the one missing the capability, and the `matter-test --spec="test/cert/**/*.test.ts"` gate breaks
even for unrelated TCs. `TC-ACT-3.2` needed `registerMatterJsCertSubject("bridge", ...)` added for exactly
this reason, matching the `"all-clusters"` registration already there.

## What a step can and cannot ask of the chip-tool controller

`MATTER_CERT_CONTROLLER=chip-tool` swaps `InProcessControllerAdapter` for
`ChipToolControllerAdapter`, and the two are not interchangeable in every direction (the matterjs-server
controller is covered in "External controller adapters" below). A step asking for
something chip-tool cannot express gets `UnsupportedByControllerError` naming the capability it lacks, rather than a
wrong answer. The step declares that capability, so it is skipped before it runs on chip-tool (see "Capabilities are
declared up front" below). These refusals depend on the request's shape, so a step whose arguments have that shape
declares the capability:

- **`mixed-version-write`: a `writeAttributes` mixing versioned and unversioned entries** — chip-tool takes
  `--data-version` once per command, applying to all its paths or none, so a request where only some entries carry a
  `dataVersion` cannot be expressed as one write.
- **`typed-list-write-with-others`: `DefaultOTAProviders` written together with other entries** — chip-tool writes that
  list through its typed cluster command, which encodes it as an empty REPLACE and one ADD per entry but writes one
  attribute per request. Every other list goes through `write-by-id` as one REPLACE, with or without other entries,
  and is not refused.
- **`many-paths-per-request`: more than 64 paths in one read, subscription or write** — chip-tool's own
  `kMaxAllowedPaths`.

These refusals are whole features chip-tool, or this adapter, does not have, so a step or test that uses the feature
at all declares the capability:

- **`tcp-transport`: a TCP-backed session, which a read with `largeMessage` requires** — chip-tool reuses the session
  commissioning established. A case asks for TCP with `transport: "tcp"`, which implies the capability.
- **`batch-invoke`: `invokeBatch`** (`TC-IDM-1.3`) — `command-by-id` sends one command per request.
- **What the controller itself holds** — `clientEndpoints()` and `clientAttribute()` (`TC-BR-4`,
  `sustained-subscription`). chip-tool answers each command straight from the device and keeps nothing between them,
  so it has no device list and no attribute state of its own to report.

A value whose encoded form contains `;` is not a refusal: chip-tool splits its `attribute-values` argument on it, and
the adapter throws `ImplementationError` before it sends anything, like its other input guards. The step fails, and
inside `attempt()` the write is recorded as a failed response. No case writes such a value today, but a value read
back from the device and written again can contain one.

**A wildcard-endpoint `writeAttributes` reads its statuses from chip-tool's log** (`TC-IDM-3.1` step 2). chip-tool's
JSON results name only the paths the device *rejected* (`WriteAttributeCommand::OnResponse`), so they cannot say which
endpoints the wildcard reached. chip's `WriteClient` also decodes every `WriteResponseMessage` it receives into its log,
one line per field, and the reply's `logs` carry those lines for the command that caused them, so no correlation by
time or exchange is needed. `loggedWriteResponseStatuses` (`src/chip-tool/write-response-log.ts`) reads every
`AttributeStatusIB` from them:

```
WriteResponseMessage =
{
	AttributeStatusIBs =
	[
		AttributeStatusIB =
		{
			AttributePathIB =
			{
				Endpoint = 0x1,
				Cluster = 0xfff1fc05,
				Attribute = 0x0000_0032,
			}

			StatusIB =
			{
				status = 0x01 (FAILURE),
				cluster-status = 0x11,
			},

		},
	...
```

- The decode needs `CHIP_CONFIG_IM_PRETTY_PRINT` and detail logging, which every debug build on Linux or macOS has
  with the default logging arguments (`chip_logging`, `chip_detail_logging`). The cert-bins chip-tool is one: its default
  build profile keeps GN's `is_debug = true`.
- `--trace_decode 1` is not needed and adds nothing here: chip-tool turns off its decoding of inbound
  interaction-model messages because `WriteClient` already prints them.
- A reply without the block rejects with `UnexpectedDataError` rather than report no endpoint written.
- Each failure the JSON results report for a requested path must appear in the decoded block with the same code and
  cluster status, and each concrete requested path must appear in it at all; a miss means the log lost lines, and
  rejects.
- Concrete-endpoint writes keep using the JSON results: absence of a status *is* the success signal, since Matter Core
  § 8.7.3.2 and § 8.7.3.3 require one per concrete path.
- The fixtures in `test/cert-framework/chip-tool-write-response-captures.ts` are real replies (chip app and matter.js
  app). Regenerate them from a real chip-tool rather than editing them by hand.

Step 2 still runs on a matter.js TH only: chip's `WriteHandler` answers any non-concrete write path `InvalidAction`.

**`announceOtaProvider` naming another node** (`TC-SU-1.1`) goes through `otasoftwareupdaterequestor
announce-otaprovider`. The provider's endpoint is the lowest one whose ServerList carries the provider cluster, and
the VendorID is the AdminVendorId of chip-tool's entry in the requestor's Fabrics list, which chip-tool sets from its
commissioner vendor id. Announcing the controller itself stays refused as `ota-provider-script`: chip-tool hosts no
provider.

Multi-cluster reads and multi-attribute writes *are* supported: chip-tool zips its cluster/attribute/
endpoint id lists element-wise when their lengths match (`InteractionModelConfig::GetAttributePaths`),
so equal-length lists express an arbitrary path set — it is not one cluster per command.

## External controller adapters (chip-tool, matterjs-server)

`MATTER_CERT_CONTROLLER` selects the controller under test: `matterjs` (in process), `chip-tool` or
`matterjs-server`. `src/cert/index.ts` registers each implementation once, with
`registerControllerAdapterFactory(implementation, { factory, pics, gaps, outOfScope, helperImplementation })`. A test
that needs a different registration uses `replaceControllerAdapterRegistrationForTesting`, which returns the function
that puts the previous one back.

**matterjs-server.** `MATTER_CERT_SERVER_ENTRY` names how to start the server: one `.js`, `.mjs` or `.cjs` file run
with the current Node, or a command line (anything with whitespace). A command line must exec the server
directly, because a wrapper such as `npx` may not pass SIGTERM on. The adapter starts one server per controller
role with a temporary storage path, `--listen-address 127.0.0.1`, `--port 0`, `--disable-auto-subscription`,
`--enable-test-net-dcl`, `--dcl-offline` and `--log-level debug`. Its WebSocket API is unauthenticated, so it listens
on loopback only. The server reads its options from the environment too (`LISTEN_ADDRESS`, …), so it inherits only
`PATH`, `HOME` and the temp and Windows profile variables from the test process; `MatterServerProcessOptions.env` adds
more. It waits for the server's readiness line
(`Webserver listening on http://<host>:<port>`, a contract in the server's `docs/cli.md`, "Readiness line"), reads the
bound port after its last `:`, and connects once to `ws://127.0.0.1:<port>/ws`; the server upgrades no other path.
Both fake servers in `test/cert-framework` accept only `/ws` too, and the child-process fixture prints the readiness
line. `MATTER_MDNS_NETWORKINTERFACE` becomes `--primary-interface`. Early exit and a missing readiness line are
`CertConfigError`. The run record carries `controllerBuild` (entry, `sdkVersion`, `schemaVersion`), because the same
variable can point at any build.

The minimum server is matterjs-server `feat/cert-dut-controller` with CR-9 (`status`, `cluster_status` and
`reason` in error replies), CR-10 (priming report in the `subscribe` response), CR-11 (duplicate prevention for identical
invokes only per connection), CR-12 (`--port 0` and the readiness line), CR-14 (`--dcl-offline`), CR-3
(`subscribe` without injected data versions), CR-20 (`parse_onboarding_payload`) and CR-22 (`data_versions` in read and
subscription results), all in schema 14. The adapter also uses these server commands: `batched_device_commands`,
`write_attribute` with `*` as the endpoint and with `timed_request_timeout_ms`, reads, writes and subscriptions of the
UnitTesting cluster (0xfff1fc05) in the server's model, `enable_auto_subscription` and `disable_auto_subscription`,
`start_listening` with the `node_event` it forwards, `initiate_ota_upload` with the image sent to
`POST /ota-upload/<upload_id>` on the server's HTTP port, `update_node`, and `register_icd`, `unregister_icd` and
`get_icd_state`. The adapter refuses to start against a server reporting a `schema_version` below 14
(`CertConfigError`). Schema 14 does not guarantee `batched_device_commands`, the wildcard and timed
`write_attribute` or the UnitTesting cluster: a build of that schema without one answers it with an error when a step
uses it. An older build exits on an unknown option, which shows up as "exited before it was
ready".

The server process, chip-tool and the chip-local apps are started through `ManagedChildProcess`
(`@matter/testing`): SIGTERM, SIGKILL after a grace period, and SIGKILL for every child still running when the test
process exits (also through `process.exit()`) or gets SIGINT or SIGTERM. A child counts as ended once it exited and its
output was read, or 1 s after it exited, because a process it started can hold its output pipes open.
`ChildExit.requested` says whether `stop()` or `kill()` reached the process before it exited. A chip-local device
reports a crash by that flag, so a crash still counts when the teardown `stop()` arrives while the output drains.

**Scope.** The server names `matterjs` as its `helperImplementation`: it serves the DUT role only, so a helper role
runs on `matterjs` (`ControllerSelection.helper`), and the run record says so in `helperControllerImplementation`. A test
whose DUT is a device does not apply to it and is skipped at collection, with no evidence bundle.

**Capabilities are declared up front, never discovered by a step.** A step must not take a refusal as the device's
answer: a controller that cannot send a command says nothing about the device, and a step that records it as
"rejected" passes for the wrong reason. The mechanism:

- `ControllerCapability` (`controller-adapter.ts`) names what a step may need beyond the adapter interface; its JSDoc
  lists them.
- An adapter that lacks something lists it, with the reason, in `CHIP_TOOL_CAPABILITY_GAPS` or
  `MATTERJS_SERVER_CAPABILITY_GAPS`, registered as `gaps`. The in-process controller lacks none and registers no
  `gaps`. Every refusal names a capability (`UnsupportedByControllerError.capability`, which the constructor
  requires) that its implementation declares as a gap or out of scope, with the registered text as its detail. chip-tool declares `tcp-transport`, `attestation`, `webrtc-requestor`,
  `chunked-write`, `batch-invoke`, `batch-arrival-order`, `many-paths-per-request`, `mixed-version-write`,
  `typed-list-write-with-others`, `session-introspection`, `sustained-subscription`, `ota-provider`,
  `ota-provider-script` and `icd-client`. `sustained-subscription` is the one capability a step cannot declare
  (`step()` throws); a case declares it on `certTest()`, which builds its controllers with
  `ControllerAdapterOptions.sustainedSubscription`.
- A test declares `controllerCapabilities` on `certTest()`, and a step declares them on `step()`, except
  `sustained-subscription`, which only `certTest()` takes. A test is skipped
  when any controller role lacks one, helper roles included (each role is judged by the implementation that fills
  it). `transport: "tcp"` implies `tcp-transport`. A skipped step is counted in `controllerUnsupportedSkips`.
  The steps after a skipped step still run, so a later step must not read module state that only a capability-gated
  step sets: on a controller with that gap it runs against the unset value.
- A python-wrapped case that needs a capability (`TC-DA-1.9`, the `certCameraCase` WebRTC cases) does not go through
  `certTest()`, so it calls `skipOnControllerGap()` itself, before it builds a controller or starts a process. That
  writes the same no-device `controller-gap` bundle and skips.
- A `certTest()` case reads `MATTER_CERT_CONTROLLER` and `MATTER_CERT_DEVICE` once, at collection
  (`resolveControllerSelection()`, `resolveDeviceFlavor()`). The engine's gates (case and step), the PICS overlay, the
  controllers and devices it builds and the evidence it writes all use those values, and a step gets them as
  `cx.controllerSelection` and `cx.deviceFlavor`. Changing either variable after collection has no effect on the case.
  Case and step code never reads the variables: a helper takes `cx` (`dutControllerLogFlavor(cx)`), and a step option
  that depends on them (`notApplicable`, `longRunning`) is a function of the `CertRunSetup` the engine passes, such as
  `longRunningReason(...)`. `skipOnControllerGap()` reads the controller when the test
  runs and returns the selection it judged by; the case builds its controller and writes its evidence from that
  value.
- A refusal that still reaches the step runner is a framework error (step verdict `error`, run verdict `error`,
  `CertFrameworkError`), whatever the step already did: either the step lacks the declaration or the implementation
  refuses something it declares neither as a gap nor out of scope. A refusal is never a step outcome, so a step that
  catches one rethrows it without recording a check. The in-process adapter refuses nothing.
- A capability a controller deliberately does not offer is no gap: the adapter lists it in its `outOfScope`
  registration (`MATTERJS_SERVER_OUT_OF_SCOPE`), with the reason. A step needing it is skipped with that reason and
  counted in `outOfScopeSkips`, which never changes the verdict. A test needing it is skipped as a whole and writes a
  no-device bundle with `outOfScope` naming the reason and verdict `skipped`. A capability is never both a gap and out of
  scope (`registerControllerAdapterFactory` refuses it). The adapter still refuses the operation naming the
  capability, so a step that forgot the declaration fails as a framework error.
- Only the DUT controller's `outOfScope` counts: what is out of scope is the DUT's implementation of a capability. A
  helper's declarations do not skip anything. A step or test that needs a capability that is a gap is a gap, also
  when another capability it needs is out of scope, so the engine, the case gate and `skipOnControllerGap()` check
  the gaps first.

**Verdicts.** Every step of a plan has to run for the plan to pass, except a step out of the DUT controller's scope. A
run that failed nothing but skipped a step for a controller gap settles as `controller-gap` in `result.json`, and
mocha reports the test as pending, not passed. A test skipped as a whole for a capability gap writes a bundle too,
with `controllerGap` naming the gap, no devices and verdict `controller-gap`. A step skipped as out of scope is counted
in `outOfScopeSkips` and does not keep the run from `pass`. A test skipped as a whole as out of scope writes a bundle
with `outOfScope` naming the reason, no devices and verdict `skipped`.

**What skips on the matterjs-server leg.**

- The DD and SC-4.2 cases that run the discriminator probe (TC-DD-1.8, 3.11-3.14, 3.16-3.18, 3.20, 3.21 and
  TC-SC-4.2) run on this leg: the adapter sends the step's `giveUpAfterMs` as `discovery_timeout_s`, so a code naming no
  present device ends within the step's budget. Their steps that read a code through the DUT run too (next bullet).
- Steps that read a code through the DUT (`PARSES_PAYLOAD`, `onboarding-payload-parse`) run: `parseQrPayload` and
  `parseManualPairingCode` send `parse_onboarding_payload`, so the fields a step checks are the server's reading. The
  adapter maps them to the in-process shape: a vendor or product id the server leaves out is absent, never 0, and a
  0 from the server is a malformed answer (`UnexpectedDataError`). `invalid-payload` becomes
  `OnboardingPayloadRefusedError`, as in-process; an error without that reason stays `MatterServerCommandError`. A
  code the server reads as the other form (a manual code handed to `parseQrPayload`) is refused as well, because the
  in-process codec of the asked form refuses it. Once this runs, `commissionByQr` / `commissionByManualCode` record a
  parse check before every commissioning on this leg too, so a server whose parse disagrees with its commissioning
  fails those steps.
- Commissioning sends every code to the server unchanged, except a concatenated QR code (`assertSingleQrPayload`, as
  chip-tool; `parseQrPayload` refuses one the same way before sending it), so the verdict on a code is the server's: the
  error's `reason` (CR-9) becomes `OnboardingPayloadRefusedError` (`invalid-payload`) or `DiscoveryError`
  (`not-discovered`), as the in-process controller reports them. `not-discovered` also covers devices that were found
  but finished no PASE before discovery ended. `giveUpAfterMs` goes out as `discovery_timeout_s`; the server bounds
  discovery and PASE together with it, as the in-process controller does, and the steps after PASE are not bounded. The
  WS command timeout is `giveUpAfterMs` plus the 5-minute commissioning allowance, so the server's `not-discovered`
  answer arrives before a client-side timeout.
- A status the device answers an invoke or a write with arrives as `status`/`cluster_status` (CR-9) and becomes
  `StatusResponseError`, as in-process. Any other error reply stays `MatterServerCommandError`, which is no
  `ControllerCommandError`, so no TC helper takes it for an outcome of the device. The client module knows no cert
  error; the adapter maps.
- `writeAttributes` takes one entry without a data version: one `write_attribute`, with `*` as the endpoint where the
  entry has none, answered with one status per endpoint the device answered for. TC-IDM-3.1 step 2 (wildcard
  endpoint) runs on this leg, on a matter.js TH (the CHIP apps answer that write `InvalidAction`). Several entries or a
  data version (TC-IDM-3.1 step 15) are out of scope (`multi-path-write`): the server writes one attribute per request
  and handles conditional writes itself. They skip as "not reachable for controller use cases" and the TC passes on
  its other steps. A timed write (TC-IDM-5.1 step 2) sends `timed_request_timeout_ms`.
- The TCP block (`tcp-transport`) is capability-gated the same way, at test level. TC-SC-3.5 runs: it does not wait
  for any commissioning result (see "A commissioner that retries turns a one-shot fault into a pass" below).
- TC-BR-4 runs (matterjs flavor only, see the bridge block section). A case that declares `sustained-subscription` on
  `certTest()` gets its controllers built with `ControllerAdapterOptions.sustainedSubscription`. This adapter then
  sends `enable_auto_subscription` for each node it commissions (except with `withoutSubscription`) before
  `commission()` returns, and waits until the server reports its own subscription active. Where switching it
  on fails, the adapter removes the node from the server again (`remove_node`) and `commission()` rejects. The
  subscription stays on until `decommission()` or the adapter closes: an ICD `unregister()` and the end of an OTA
  update leave it on, and an ICD `stopSubscription()` throws `ImplementationError`, because its contract is to end
  the subscription. The server refuses `subscribe` for such a node, so these cases cannot open subscriptions of their
  own on this leg. A case that does not declare it gets the server's own subscription only while an OTA update or ICD
  registration needs it.
- With that subscription, `clientEndpoints` and `clientAttribute` answer from `get_node`, whose `attributes`
  (`endpoint/cluster/attribute`, tag-keyed values) the subscription keeps current. The server drops every attribute
  of an endpoint the node removed, so a removed endpoint is absent. `observeEvents` sends `start_listening` and
  reports the `node_event`s the subscription forwards, after the events a `read` of the paths answers with. A
  fabric-filtered `read` also merges into the server's node data, as a read feeds the in-process `ClientNode`, so
  TC-BR-4 takes every held value before its own read (`heldBefore`). Without the declaration the three calls refuse as
  `sustained-subscription`.
- The OTA provider cases that script the server's provider or announce it with nothing staged (TC-SU-3.2–3.4) are out
  of scope (`ota-provider-script` in `MATTERJS_SERVER_OUT_OF_SCOPE`), not a gap: the server's provider answers only
  with a staged image, and scripted answers stay excluded until the test plans' need for them is clarified. They skip
  with verdict `skipped` and that reason.
- The ICD client cases (TC-ICDM-6.1, TC-ICDB-1.3) and TC-SU-3.1 run on the server's own subscription to the node.
  `update_node` refuses a node the server does not hold as available, which it does only after its own subscription's
  first report (matterjs-server `ControllerCommandHandler.updateNode`, `Nodes.isAvailable`). That the server's ICD
  client needs the subscription as well is inferred, not verified. The adapter sends `enable_auto_subscription` for the
  node the first time one of them is used, and `disable_auto_subscription` once the use ended: when `serveOtaUpdate`
  returns or fails, where that call switched it on; after a successful `unregister()`; and on `stopSubscription()`.
  It sends no `disable_auto_subscription` for a node it did not switch on, nor for a node whose subscription a
  `sustained-subscription` case holds (see the TC-BR-4 bullet above). The ICD client and the OTA provider share
  the one switch per node: an `unregister()` during an update switches the update's subscription off too. No case
  mixes them on one node. The server refuses `subscribe` for an auto-subscribed node, and switching the
  subscription on ends the node's client subscriptions (`ControllerCommandHandler.subscribe`, `setAutoSubscription`),
  so no case on this leg mixes them with `subscribe` while the server's subscription is on.
- The WebSocket API reports neither what an ICD registration sent nor any Check-In, nor what the OTA provider
  answered and moved. The server logs all of it through matter.js at `--log-level debug`, so the adapter reads it
  from the server's log (`matter-server-icd-client.ts`, `matter-server-ota.ts`): the `ClientInteraction Invoke »/«`
  lines of `registerClient` carry the key and the `ICDCounter`; a received `SC/IcdCheckInMessage` carries its
  payload, which a registered key decrypts to the counter, and it counts as accepted once its unsecured session ended
  without `Dropping replayed check-in` or `Ignoring ICD check-in matching no registered peer`. A key refresh counts
  once the server recognized a Check-In under the new key: matter.js logs only a failed refresh
  (`ICD key refresh for peer … failed`), which stays open until a Check-In under the key is accepted. The provider's `ProtocolService Invoke «/»` lines carry `QueryImage`,
  `ApplyUpdateRequest` and `NotifyUpdateApplied` with their fields, and the BDX session's `ReceiveInit`,
  `ReceiveAccept` and `Block` lines its negotiation and the bytes sent. The session read is the one the requestor
  ended with `BlockAckEof`, so a download the requestor aborted and retried on a new exchange reports the retry. The server's own node id comes from the
  node's ACL (the CASE administrator subject the server's commissioning wrote).
- `serveOtaUpdate` uploads an image it builds (`initiate_ota_upload`, then `POST /ota-upload/<id>`), starts the
  update with `update_node` and follows it through the requestor's own `StateTransition` and `DownloadError` events,
  which reach the adapter as `node_event` after `start_listening`. `update_node` and the wait for the end of the
  download share one deadline, the case's OTA budget.
- matter.js logs every session of the server with its transport, as `•442c(tcp)`: the server reaches the TH over
  TCP, so a pattern on the server's log has to allow it. The peer address before it prints the fabric index in hex
  (`@a:5` on fabric index 10).
- TC-SU-1.1 runs: announcing another node as the provider is a plain `AnnounceOTAProvider` invoke. The adapter takes
  the provider's endpoint from that node's ServerList. The VendorID has to be the server's Basic Information VendorID,
  which the WebSocket API does not expose; the server sets it from `--vendorid`, as it sets the AdminVendorId of every
  node it commissions, so the adapter reads the server's entry in the requestor's Fabrics list.
- TC-IDM-4.1's subscribing steps (`complete-priming`) run: from schema 14 the server sends only the data version
  filters the caller gives (CR-3), so the priming report is complete. A concrete path the priming report leaves out is
  `MatterServerReadError`, a server or device fault. Step 10 runs too: one `subscribe` carries its three paths (see
  "One subscription over several paths" below).
- TC-BDX-1.4 and 2.1 run on `serveOtaUpdate`, as TC-SU-3.1 does: the server's provider is the BDX responder and
  sender. The DUT-side facts they check (the `ReceiveInit` proposal, the `ReceiveAccept` grant, the bytes sent) come
  from the server's `BDX/ReceiveInit`, `BDX/ReceiveAccept`, `BDX/Block`, `BDX/BlockEof` and `BDX/BlockAckEof` message
  lines, and the file size from the image the adapter uploaded. The TH-side checks read the TH's log, as on every
  leg. The update needs the staged image, so neither case needs `ota-provider-script`. TC-BDX-1.2 and 2.2 put a
  device in the DUT role and skip as not applicable to a DUT-only controller.
- TC-IDM-2.1 has no capability gap on this leg. A value outside the model decodes without an error (see "Values of clusters, attributes
  and events outside the adapter's model" below), and no step asserts the type or content of such a value. The
  auditor reads those from the `ReportData` payloads that `device-th.log` and `controller-dut.log` carry at debug.
  Step 20's read reaches the TH over TCP, so the step skips as not applicable (see "A step that applies only over
  UDP" below). Both THs name the transport in their log: matter.js as `(tcp)` on the session, chip as `<< from TCP:`
  on the request's trace line. Neither TH can be told to drop TCP per case: the matter.js TH enables it
  unconditionally and chip builds it in. The server can: `MATTER_NETWORK_TCP=false` (matter.js environment
  configuration of the `network` behavior) turns its TCP transport off. The server inherits almost no environment, so
  pass it on the command line: `MATTER_CERT_SERVER_ENTRY="/usr/bin/env MATTER_NETWORK_TCP=false node <entry>"`.
  `env` execs the server, so SIGTERM still reaches it. Over UDP step 20 runs and proves the chunked read.

**PICS.** `MATTERJS_SERVER_CONTROLLER_PICS` (`src/cert/matter-server-controller-pics.ts`) is the server's own
certification declaration, not a hand-written list. `src/cert/matter-server-pics.ts` holds every item of that
declaration (`MATTERJS_SERVER_PICS`, Matter 1.6.1 re-certification). It is generated from the declaration's zip with
`node support/chip-testing/generate-server-pics.mjs <declaration>.zip`; a key the zip declares on several endpoints
is 1 where any endpoint supports it. The leg takes only the keys `describesController` accepts: every `<cluster>.C`
key, the server clusters the server hosts as a controller (`OTAP.S`, `WEBRTCR.S`), and the MCORE keys of the
controller roles (`IDM.C`, commissioner and controller roles, `DD` commissioning keys, `BDX`, OTA provider,
`BRIDGECLIENT`, `DEVLIST`). The rest of the declaration describes the server as a device; in a run the TH's own PICS
answer those keys, so they stay out. `MCORE.DD.DISCOVERY_*` stays out too, because in this suite it names what the TH
advertises. A test pins the MCORE split: a regenerated declaration with a new MCORE key fails it until someone decides
the key's side, except a new `MCORE.IDM.C.*` key (controller side) or `MCORE.SC.*` key (device side).

The leg deviates from the declaration only in `DEVIATIONS`, each with its reason:

- `MCORE.DD.SCAN_QR_CODE` is 1 (declared 0): `commission_with_code` takes a scanned `MT:…` payload.
- `MCORE.OTA.HTTPS` is 0 (declared 1): the server's OTA provider hands out images over BDX only.
- `OTAP.S.M.UserConsentNeeded` is 1 (declared 0): the server answers QueryImage with UserConsentNeeded when an update
  needs consent and the requestor can give it.
- The declaration names the CADMIN manual keys `CADMIN.C.M.*`, so the leg sets the `CADMIN.M.*` keys the cases use to
  the same 0.

A key is never set to 0 because this adapter cannot drive what the server declares: that is a capability gap, so the
step counts as a coverage gap of the controller (`controllerUnsupportedSkips`) instead of `picsSkips`, and the
declared feature stays visible in the report. Apart from the deviations, a key the declaration answers 0 is 0 on the
leg, and the steps it gates skip: `TC-DD-3.12` and `TC-DD-3.13` (`MCORE.DD.USER_INTENT_COMM_FLOW`,
`MCORE.DD.CUSTOM_COMM_FLOW`). The server does not support the user-intent and custom commissioning flows yet; the
todo for that work names both cases. `MCORE.OTA.HTTPS` is one key for both OTA roles, so a 1 would fail `TC-SU-3.2`
step 4 and the HTTPS check of `TC-SU-2.1`.

**WebSocket client.** `MatterServerClient` runs on `WebSocketClient` from `@matter/general` with Node's global
`WebSocket`, so `support/chip-testing` needs Node 22.13 or later (`engines`). The `ws`-backed `WebSocketClient` of
`@matter/nodejs-ws` is no substitute: it loses a frame the server sends right on connect, which is `server_info`. One reader handles the frames in the order the server sent them. A command's `accept` runs while its
reply is read, before the next frame, which is how a subscription is tracked before any event for it arrives. A
connection the server drops is logged once at warn and fails every pending command with `ClosedError`.

**Reads and subscriptions.** The adapter maps reads to the server's generic `read` (one Matter Read request, sent as
given, `fabric_filtered` always explicit) and subscriptions to `subscribe`/`unsubscribe`, which the server allows only
with `--disable-auto-subscription`. `read_attribute` is not used. Per-path `attribute_status`/`event_status` become
`StatusResponseError` for a concrete path, as in-process; a wildcard path's statuses are dropped. Subscriptions are
opened with `keep_subscriptions: true`, as in-process: the server's default ends every other subscription of the
controller to the node. A wildcard `subscribe` resolves with the priming entries, as in-process, and its per-path
statuses are dropped, in the priming report and in later reports. The `subscribe` result carries the priming report;
`subscription_report` carries only later reports, which `MatterServerSubscriptions` routes by node and subscription id
and holds until the caller has judged the priming report, so a subscription refused for a concrete path's status ends
with `unsubscribe` and reports nothing.
A subscription the server ends, or one whose connection drops, reaches the step's `onEnded`. So does one with a later
report the adapter cannot deliver (a status for the subscribed path, a value that does not decode, a throw from
`onUpdate`), which is ended with `unsubscribe`. `close()` unsubscribes what is still open.

A device assigns its own subscription ids, so the adapter names a subscription by node and id together: `subscribe` and
`unsubscribe` carry the `node_id`, and `subscription_report` and `subscription_ended` are routed by `node_id` and
`subscription_id`. An event without either, or for a pair it does not track, is dropped (a missing one with a warning).
The server refuses a group, CAT or reserved `node_id` with error 8, which surfaces as `MatterServerCommandError`; no
step addresses such a node through `node()` (groups go through `group()`), so it is no capability gap.

Values of clusters, attributes and events outside the adapter's model arrive tag-keyed (CR-7) and decode to what an
in-process read returns, except that a string stays the text the server sent: an octet string arrives as base64 text
and cannot be told from a character string. Each such value is logged at debug (`MatterServerWire`), in the test
process output only: the bundle carries no adapter log for this leg. A struct field whose tag the adapter's model
does not know is left out, as a TLV decode leaves it out. Each read entry and wildcard priming entry carries the
data version of its own endpoint and cluster from `data_versions` (CR-22); without one it has no `version`, never 0. A
read with `dataVersions` fails with `MatterServerReadError` when an entry has no version, because the step would send
it back as a write condition. A `data_versions` key that is not a canonical `endpoint/cluster` or a value that is no
uint32 fails the report (`UnexpectedDataError`).

**DUT-log checks.** A check that reads the controller's own log asks `dutControllerLogFlavor(cx)` in `tc-support.ts`.
chip-tool answers `chip`. The in-process controller and matterjs-server answer `matterjs`, because the server logs
through the matter.js logger. TC-ICDB-1.3 step 3 matches `Dropping replayed check-in from peer` in a live server
log.

**Behaviour the adapter adds on purpose.** It sends the invokes of one node one at a time, in call order, and a
rejected invoke does not block the next. The server prevents duplicates (CR-11): an invoke identical to one still in
flight on the same connection is answered with that one's answer and never reaches the device. The adapter has one
connection, so without the queue a device would get fewer commands than the step asked for. `invokeBatch` sends one
`batched_device_commands`, outside the queue: the server sends it as exactly one InvokeRequest, never split or merged,
and does not de-duplicate it. The server answers per command in request order, with `NO_COMMAND_RESPONSE` (0xcc) for a
command the device did not answer, so the results are in request order too and the adapter declares
`batch-arrival-order` as a gap. TC-IDM-1.3 still sends step 3's batch on this leg, because every armed fault fires on
the next batch, and compares the answers in request order; the reverse order rests on the TH log check. The server refuses a batch
it cannot send (more commands than the node's MaxPathsPerInvoke, a WebRTC Transport Provider command) with error 8,
which stays `MatterServerCommandError`; no case batches such commands. `decommission()` relies on `remove_node` sending `RemoveFabric`,
which it always tries to (`docs/cli.md`, "Disabled auto subscription").

## Invoke-only TCs and expected-failure responses (`TC-ACT-3.2`)

A "DUT issues command X to TH" step (as opposed to a read) has two independent things to verify: the
*outgoing* command's shape (what `TC-ACT-3.2` checks via the TH log's `CommandDataIB`/`CommandFields`,
mirroring `expectAttributePathIB`'s discipline for reads) and the *response status* the TH sent back. Per
the brief, a non-success response is tolerated evidence, not a step failure, whenever the TH's own
implementation is the reason (missing command support, an action ID it doesn't recognize, etc.).
`invokeCommand`'s `anyStatus` option (used by `TC-ACT-3.2`) passes the response check for exactly a
`StatusResponseError` that is not a `ValidationError` and records its code. A `ValidationError` is the
client's own encode-time rejection, so it and every error without a status (e.g. a real timeout) still
fail the check. The option also passes `NoCommandResponse`, a status the matter.js client sets itself
when the InvokeResponse has no entry for the command; the CommandDataIB log check still holds the step.
Eleven of this TC's twelve steps come back refused against the real chip-bridge-app (`InvalidCommand`
from `ActionsCluster.cpp`, for an action whose SupportedCommands lacks the command), and that's the
expected shape of a passing run, not a bug in the TC.

## Async log delivery lag can make a later step's log check match an earlier step's trailing echo

A step's own request/response cycle finishing (its `invoke()` promise resolving) is a *network* event; the
TH's own stdout write of the matching log line is a *separate, unsynchronized* channel (the child
process's own buffering/flush timing). For a status-only command (every command in `TC-ACT-3.2`), chip logs
the *response*'s echo of `CommandPathIB` (nested under `CommandStatusIB`, not `CommandDataIB`) right as or
after it transmits the response — which can still be draining into `LogFollower`'s buffer, landing *after*
the next step's `log.mark()`, even though it chronologically belongs to the *previous* step. Since a
response's `CommandStatusIB → CommandPathIB` has the exact same `EndpointId`/`ClusterId`/`CommandId` line
shape as a request's `CommandDataIB → CommandPathIB`, a check that only looks for that 3-line shape can
lock onto the wrong step's trailing echo instead of the current step's own request — this reproduced
reliably (step 3's check matching step 2's response echo) before the fix. `commandPathIBSequence`
anchors on the request-side `CommandDataIB =` wrapper specifically (not just `CommandPathIB`) to rule
this out; a command with a genuine data response (unlike TC-ACT-3.2/TC-IDM-1.1's status-only
commands) would need a different anchor, so this fix lives in `tc-support.ts` alongside its
read-side sibling matcher, not generalized into `log-follower.ts` itself.

## Three limitations every cert TC inherits, and what to do about each

An adversarial review of TC-ACT-3.2 surfaced these; they are shared by every TC in this directory, so
each is written as the thing to do when it bites:

- **`commandPathIBSequence`'s adjacency chain only rules out a lagging *response* echo, not a
  theoretically lagging *previous request*.** Now shared via `tc-support.ts` (see "Promoting the
  command-path log check" below), so this limitation applies to every caller, not just this TC. The
  fix above (anchoring on `CommandDataIB =`) is verified
  against a real reproduction (step 3 matching step 2's response echo, before the fix). A previous step's
  own *request*-side log line landing after the next step's `log.mark()` would need the same kind of lag
  on the request side, which — unlike the response side — is written before chip can process and answer,
  so it should be causally impossible; this is inferred, not reproduced. If a future run hits a spurious
  `"expected line N, matched line M"` failure with no lag-inducing change nearby, this is the first place
  to look; the general fix is restarting the whole chain from `anchor.index + 1` on a mismatch instead of
  failing immediately, bounded by the same deadline.
- **A device that exits mid-step (`cert-test.ts`'s `raceAgainstDeviceExit`) leaves the step's own promise
  running detached** (pre-existing, shared by every cert TC, not introduced here): if that orphaned promise
  later rejects, it's an unhandled rejection. Combined with a module-level `CommissionedRefs`, a second
  invocation of the same test file's steps in one process (a mocha retry) could read a stale ref left over
  from an aborted run — the `.finalize()` cleanup clears every ref it visits, so this needs a run that never
  reached its own finalizer.
- **`pics: "ACT.C.C0x.Tx"` on every step of this TC is a live gate on every flavor**, and it passes
  only because every controller adapter declares those commands: the container's certification file
  answers 0 for them, since it describes a device and a device is no Actions client. Adding a step here
  gated on a client-side key means adding that key to the adapters too (see "PICS handling").

## chip's `CommandFields` values are suffixed with their TLV type name

A captured `CommandDataIB`'s field lines aren't just `0x<id> = <value>,` — chip appends the type,
e.g. `0x0 = 4097 (unsigned), ` (verified against a real chip-bridge-app capture; every field in
`TC-ACT-3.2` is an unsigned int, so `(unsigned)` is the only suffix seen so far). A pattern that omits
this (as a first draft naturally would, going only from the adoc/YAML's prose) matches nothing and times
out rather than failing fast — same class of surprise as `TC-IDM-2.1`'s `AttributePathIB` hex-case
mismatch, only derivable from a real capture.

## A step the plan itself calls out of scope (`TC-IDM-1.1`)

`Test_TC_IDM_1_1.yaml`'s own step-2 `verification:` text is the single word "Out of Scope" — CHIP's
own certification harness declares this step (a wildcarded-endpoint invoke) untestable, not merely
untested by this translation. `CertStepOptions.notApplicable` (added in an earlier task for exactly
this case) is the right declaration: `.step(2, "...", async () => {}, { notApplicable: "Out of Scope
in CHIP's certification harness" })`. The engine records the step `"skipped"` with the reason before
ever calling `run` (`cert-test.ts`'s `invoke()` checks `notApplicable` first — ahead of the abort
state an earlier step's failure sets, and ahead of `flavors` and per-step PICS), so the empty async
body is never reached — it exists only because `.step()` requires a `run` callback. The ordering
against the abort state is what keeps the declared reason in the evidence: a step that could never
have run is not "aborted by step 3", and recording it that way loses the only thing it had to say. Don't reach for `flavors: []` or a `pics` expression that's always false to express
this: both would still call `run` in a run configuration nobody expects, and neither carries a reason
into the evidence bundle the way `notApplicable` does.

## A step that applies only over UDP (`TC-IDM-2.1` step 20, `TC-IDM-3.1` step 13)

Both plans ask for a payload just over one MTU and expect it chunked. A TCP session carries such a payload as one
message, so over TCP nothing is chunked and the step does not apply. Both skip as a plan condition
(`planConditionSkips`), with a reason naming the TH log line that shows the transport. The transport is known only at
run time, from the TH's log of a request on the DUT's session (`chunkingNotApplicableOverTcp` in `tc-support.ts`).

- Step 20 reads first and throws `CertStepNotApplicableError` when its own read arrived over TCP. A read changes
  nothing and records no check, so the engine still accepts the skip. The whole step skips: its expected outcome is
  only about the chunks and their acks, and step 21 makes the same wildcard read with the same >100-attribute check.
- Step 13 cannot learn it from its own write, because the write changes the TH, and its `chunked-write` gate runs
  before the body. It uses `notApplicableAtRun`, which the engine calls inside the step after the `pics` gate and
  the controller gates, so on chip-tool, which lacks `chunked-write`, the step skips as a controller gap without the
  probe: `chunkedWriteNotApplicable` reads the attribute the step writes and checks that read's transport. Over UDP, or
  where the TH's log does not show that read, the step writes. That the write uses the read's session is inferred, not verified;
  `expectChunkedWrite` throws `CertStepNotApplicableError` when the write arrived over TCP anyway, which the engine
  turns into a run failure because the step already wrote.

`notApplicableAtRun` may read through the controllers and the logs. A check it records or a controller call that may
change the device is a framework error, as is a blank reason.

## Promoting the command-path log check (`TC-IDM-1.1`)

`TC-ACT-3.2`'s `commandPathIBSequence`/`expectCommandInvoke` (checking a `CommandDataIB`/`CommandPathIB`
block for an invoked command, the write-side counterpart to `expectAttributePathIB`'s read-side check)
were TC-local when only one TC needed them. `TC-IDM-1.1` needs the exact same shape of check — a
different cluster (`OnOff` vs. `Actions`), a different endpoint constant, and no fields at all — which
is the same "a second TC needs the same shape" trigger `TC-IDM-2.1`'s `attributePathIBSequence` was
promoted on (see "Wildcard path idioms" above). Both helpers, plus a shared `requireId` and a renamed
`CommandFieldValue` (was `FieldValue`), moved to `tc-support.ts`, parameterized on `endpoint`/`cluster`
instead of reading TC-ACT-3.2's own module-level constants. `TC-ACT-3.2` itself now reaches them through
`invokeCommand`.

## Multi-controller wiring (`TC-CADMIN-1.17`), first real exercise

`certTest()`'s `controllers` option (`{roleName: "dut" | "helper"}`) existed structurally since Task 6
but had never been exercised with more than one controller. `TC-CADMIN-1.17` is the first TC to declare
three (`{dut: "dut", th_cr2: "helper", th_cr3: "helper"}`), all commissioning the *same* `CertDevice`
(TH_CE). It worked as-is — `WiredCertTest.#buildContext` (`cert-dsl.ts`) already iterates
`Object.keys(controllerRoles)` and constructs one `InProcessControllerAdapter` per name, each with its
own `Environment`/`CommissioningController`/storage (see `InProcessControllerAdapter`'s class doc) — no
cert-dsl.ts changes were needed. The role *name* is the adapter id and the per-controller
`adminFabricLabel`; the `"dut" | "helper"` *kind* says which side is under test, which decides whose
self-declared PICS win (see "A case whose DUT is a device declares its own PICS" below).

**Each controller's fabric gets the device's own `Label` field set to its role name**, because
`ControllerCommissioningFlow`'s `#updateFabricLabel()` step sends `label: this.fabric.label`, and
`FabricAuthority.createFabric` sets `this.fabric.label` from `adminFabricLabel` (which
`InProcessControllerAdapter`'s constructor sets to the adapter's own `id`, e.g. `"th_cr2"`). This makes a
label-based lookup in a non-fabric-filtered Fabrics read (see below) a reliable way to find *which*
fabric belongs to which controller role, without hardcoding a `FabricIndex` — the pattern this TC uses
in step 6 to find `th_cr2`'s real fabric index before removing it in step 7, rather than trusting the
plan's own literal `FabricIndex = 2`. (It happened to equal 2 in every run here, since fabric indices are
allocated sequentially and this TC always commissions dut→th_cr2→th_cr3 in that order — but deriving it
is one line and removes a hidden assumption a differently-ordered TC would silently violate.)

## Fabric-filtered reads: the `fabricFiltered: false` trap

The `Fabrics` attribute has FabricSensitive quality (Matter Core § 7.14.2.2), so a default
(fabric-filtered) read *by design* returns only the *reading* controller's own entry — with 3 fabrics
commissioned, `th_cr2`'s read returns a one-element list containing only `th_cr2`'s own fabric, never
`dut`'s or `th_cr3`'s. This is silently wrong rather than obviously broken as long as only one fabric
exists on the device, and only a multi-controller TC like `TC-CADMIN-1.17` exposes it (its step 6 is
"a non-fabric-filtered read" per the plan's own generic composite-table variant).

`CertNodeApi` therefore has no dedicated fabrics helper: read fabrics via
`readAttribute({endpoint: 0, cluster: <OperationalCredentials>, attribute: <fabrics>}, { fabricFiltered: false })`
(see `readFabrics` in `tc-cadmin-support.ts`) — the spec-correct behavior `chip-tool`'s own
`--fabric-filtered 0` flag (used in this TC's YAML capture) exists to select. Removing a fabric is the
plain generic command: `invoke("OperationalCredentials", "removeFabric", { fabricIndex })`.

## Pairing-code commissioning (`TC-CADMIN-1.17`)

A step commissioning through an *already-open* enhanced commissioning window (`OpenCommissioningWindow`
with `enhanced: true`) cannot reuse the device's original `discriminator`/`passcode` —
`openEnhancedCommissioningWindow` (`PairedNode.ts`) generates a **fresh random discriminator and PAKE
passcode per window**, deliberately different from the device's setup code, and returns only the encoded
`manualPairingCode`/`qrPairingCode` — never the raw values. `ControllerAdapter.commission()` needed a way
to accept that encoded string directly rather than making every step decode it by hand.

`CommissioningTarget` (`packages/testing/src/chip/cert/controller-adapter.ts`) gained an optional
`manualPairingCode?: string` field; `passcode`/`discriminator` became optional alongside it (exactly one
of the two paths must be usable — enforced at the adapter, not the type, since `packages/testing` cannot
depend on the pairing-code codec, which lives in matter.js). `InProcessControllerAdapter.commission()`
(the only implementation today) decodes it via `ManualPairingCodeCodec.decode()` (`@matter/main/types`)
into `{shortDiscriminator, passcode}`, then discovers by `{shortDiscriminator}` instead of
`{longDiscriminator}` — a manual pairing code only ever carries the 4-bit short form (§ 5.1.4.1), which
`CommissionableDeviceIdentifiers`/`CommissionableMdnsScanner` already support as a first-class discovery
identifier, so no scanner change was needed. A step passing neither `manualPairingCode` nor a complete
`passcode`+`discriminator` pair gets an `ImplementationError` from the adapter, not a confusing
downstream discovery timeout.

## Bounded negative checks (`TC-CADMIN-1.17`)

A step asserting "this call must fail" (step 8: TH_CR2's read/write must fail once its fabric is
removed) cannot just `await` the call inside a `try`/`catch` — if the implementation under test never
resolves *or* rejects it (e.g. an implementation that doesn't detect the lost session and just retries
transport-level acks forever), the step hangs until the whole test's mocha timeout, which is unhelpful as
either evidence or a fast local failure. This TC's `expectRejection` races the call's own
settlement against a fixed timeout (`POST_REMOVAL_TIMEOUT`, 60 s, which outlasts chip-tool's own give-up) and reports `"fail"` for either an unexpected
success *or* a timeout, `"pass"` only for an actual rejection, with the elapsed time in the evidence
detail either way. In every run captured here (both flavors), matter.js's own controller detected the
lost session and rejected within ~0ms. The plan's own wording assumes a slower, network-observable
failure instead — chip-tool's captured evidence for the same scenario shows a CASE-resumption error
(`CHIP Error 0x000000C9: No shared trusted root`), i.e. chip-tool actually reaches out over the network
and gets rejected there. Both are legitimate ways to satisfy "verify read/write commands fail as
expected"; `expectRejection` accepts either rather than asserting a specific failure latency or error
identity.

## `expectMdns`'s `operationalInstanceName` accepts an array (`TC-CADMIN-1.17`)

Step 10 needs both of {dut's, th_cr3's} operational instances to answer. `expectMdns`'s
`options.operationalInstanceName` (`mdns-check.ts`) accepts `string | string[]`, and `operationalRecords` is then
the number of names (every one answers) or 0 (none does). Each name comes from one
`ControllerAdapter.node(ref).operationalMdnsInstanceName()` call per fabric whose presence should count.

## Python-wrapped mode (`TC-SC-3.5`)

Some CHIP python test scripts don't fit the per-step, TS-driven `certTest()` DSL at all: they drive
their own multi-party scenario internally and only prompt for a single out-of-band action (`self.step`
markers still show up, but a step's actual work happens inside the script, not inside our `run`
callback). `TC-SC-3.5` (CASE error handling, DUT-as-commissioner) is the first of this family:
`TC_SC_3_5.py` commissions a TH_SERVER app *it spawns itself*, then repeatedly calls
`wait_for_user_input()` asking a human to commission DUT_Commissioner to TH_SERVER — once with a clean
Sigma2, four more times (steps 2c/3c/4c/5c) after injecting a different Sigma2 corruption via the
FaultInjection cluster each time.

**New framework piece, not `certTest()`.** `packages/testing/src/chip/cert/prompt-driven-python-test.ts`
adds `PromptHandler`/`PromptDrivenPythonTest` — a `PythonTest` subclass that keeps the container exec's
stdin open and, for each output line, runs the first `PromptHandler` whose `pattern` matches (via
`Array.prototype.find`, so declaration order is a priority order, not a queue — nothing removes a
handler after it fires). A matched handler's returned string is written straight to the script's stdin.
This TC is registered as a **bare `describe`/`it`**, not a `certTest()`, because there's no `CertDevice`
in the picture at all — TH_SERVER lives entirely inside the container, spawned by the script itself, and
the thing under test is the selected DUT controller's commissioning stack acting as DUT_Commissioner
against it. Building a `CertStepWiring` by hand (`{controllers: {}, devices: {}, recorder}`; the handler owns the
controllers, see below) and calling `PromptDrivenPythonTest.invoke()` directly was simpler and more honest than forcing this
shape through `certTest()`'s device-flavor machinery just to obtain a `Subject` it doesn't need.

**Finding what a prompt looks like.** `MatterBaseTest.wait_for_user_input()`
(`matter_testing_infrastructure/matter/testing/matter_testing.py`) logs two lines
(`========= USER PROMPT ... =========` then `>>> <prompt_msg> (press enter to confirm)`) and blocks on a
bare `input()` — *any* text, or none, followed by Enter satisfies it; the return value is discarded by
`TC_SC_3_5.py`. Don't go looking for a specific expected answer string; a `PromptHandler` can always
return `"\n"`. Since `prompt_msg` is itself multi-line (embedded `\n`s) and the container's line-oriented
terminal splits on raw bytes regardless of how many `logging` calls produced them, the safest anchor for
a handler's `pattern` is the single physical line that carries everything you need in one place — here,
the `Manual Pairing Code: <code>  (chip-tool: pairing onnetwork <n> <passcode>)` line, which carries the
chip-tool passcode hint directly. Don't try to correlate an earlier "please commission" line with a
later "Manual Pairing Code" line across two separate handler invocations — `PromptHandler.action` only
ever sees the one line that matched.

**The passcode is not a `setup_class` constant, only the discriminator is.** `setup_class` fixes
`th_server_discriminator = 1234` for every `OpenCommissioningWindow` call the script makes, but
`th_server_passcode = 20202021` is only ever used for the *precondition* step — TH_CLIENT's own initial
commissioning of TH_SERVER, done entirely inside the container before any prompt exists. Every window
DUT_Commissioner actually joins (steps 1b, 2c, 3c, 4c/skipped, 5c) is opened via `OpenCommissioningWindow`,
which mints a **fresh random passcode per call**; the prompt's own chip-tool hint is the only place that
value is ever exposed outside the container. A handler that hardcodes 20202021 for anything past the
precondition step will discover by nothing (auth failure) that it's DUT_Commissioner talking to a
completely different, unrelated PAKE verifier.

**Attempts are counted, not keyed by step.** Step 4c (responderICAC corruption) is skipped entirely — no
prompt appears at all — if step 1c determined DUT_Commissioner has no ICAC in its NOC chain (a runtime fact,
not something knowable ahead of a live run). `CommissioningAttempts` (`tc-sc-3.5-support.ts`) counts the
attempts it started, and the case checks that count against `MINIMUM_PROMPTS`. Don't build a lookup keyed by
the literal chip-tool node id in the prompt (`pairing onnetwork <n> ...`) — that `n` is just an incrementing
suggestion for a human operator to avoid reusing a stale chip-tool node id, not a stable identifier for which
script step is prompting.

**Framework fix reused by every python-wrapped/python test, not just this one:** `parseStep`
(`chip-test-common.ts`) matched `Test Step \d+` — plain numbers only. `TC_SC_3_5.py`'s own steps are
named `"1a"`/`"1b"`/`"1c"`/… (`MatterBaseTest.print_step` logs `***** Test Step %s : %s` with the exact
string a TC's own `steps_TC_SC_3_5()` gives it, alphanumeric or not). Broadened to `Test Step \S+`; this
only affects step-marker line recoloring and the `step()` progress callback, never pass/fail parsing,
and every existing plain-numeric-step TC still matches the same way.

**Framework fix reused by every python-wrapped/python test, part 2:** `PicsSource.install()`/`.save()`
used to reach through the *global* `State.container` singleton (`pics/source.ts` importing `state.ts`)
instead of taking a `Container` parameter. `PromptDrivenPythonTest` needed to reuse `PythonTest`'s own
`createCommand()` (per this repo's "reuse, don't fork" rule), and `createCommand` calls
`PicsSource.install()` — that reachability edge, followed all the way through `state.ts` → `runner.ts` →
`nodejs.ts`, is what first exposed two more latent, pre-existing bugs no prior test had ever triggered:
`extendApi(Mocha)` is called unconditionally from both `global-definitions.ts` and `nodejs.ts` with no
guard against running twice in one process (crashes `Object.defineProperty` the second time — fixed with
a `WeakSet<typeof Mocha>` idempotency guard in `mocha.ts`), and the web test bundle can't statically
resolve `@nacho-iot/js-tools` (pulled in for `pics/source.ts`'s local-file-path resolution, unused by any
python/yaml test's actual `--PICS`-via-container path) — fixed by building that import's specifier at
runtime instead of writing it as a literal, so esbuild can't trace and inline it. `PicsSource.load`/
`.save`/`.install` all now take an explicit `Container` argument; every caller (`state.ts`,
`python-test.ts`, `yaml-test.ts`, `RvcTestInstance.ts`) was updated to pass its own container instead of
reaching for the global.

**This TC's own test file is also gated `typeof window === "undefined"` + dynamic import**, mirroring
`chip-app-subject.test.ts`: `prompt-driven-python-test.ts` statically imports `python-test.ts`, which
statically imports `docker/terminal.ts`/`docker/container.ts` (dockerode, `node:util`, …) — a *static*
import's top-level code always runs the instant the importing module loads, so nothing short of moving
the import itself behind a runtime-skipped dynamic `import()` keeps those requires from executing (and
crashing, since the browser has no `require`) during a web test run.

## Where `TC-SC-3.5` gets its fault-injection TH_SERVER binary, per flavor

`TC_SC_3_5.py` spawns TH_SERVER itself as a **container-side** subprocess (`--string-arg
th_server_app_path:<path>`), and needs the `FaultInjection` cluster's `FailAtFault` command to actually
do something (`CHIP_WITH_NLFAULTINJECTION` compiled in) rather than return `UnsupportedCommand`. Both
parts are satisfied today; what follows is where each comes from, so a new prompt-driven TC knows what
to point at:

- **Fault injection itself is likely already fine by default.** `CHIP_WITH_NLFAULTINJECTION` is driven
  by the GN arg `chip_with_nlfaultinjection`, which defaults to `chip_build_tools || chip_build_tests`
  (`build/chip/tests.gni`), and `chip_build_tools` defaults `true` on Linux (`build/chip/tools.gni`) —
  `support/chip/support/build-one` never overrides either. A `chip-all-clusters-app` built by this
  repo's own `build-one` script, with no changes, would very likely already have fault injection
  compiled in. Not verified by an actual build (see below).
- **The published base image now carries the app binaries.** `ghcr.io/matter-js/chip:latest` ships
  `chip-all-clusters-app`, `chip-all-clusters-app-nlfaultinject` and `chip-bridge-app` alongside
  `chip-tool` (`support/chip/Dockerfile`), published as a multi-arch amd64+arm64 manifest. Earlier
  notes in this file describing the image as app-binary-free predate that. `chip-docker`'s own
  per-app image convention (`ghcr.io/matter-js/chip-<app>:latest`, `chip-app-subject.ts`'s
  `ChipDockerDevice`) is still unusable — nothing publishes those images and the bake targets that
  named them have been removed — so `chip-docker` remains unexercised.

**How a live run is unblocked:** the base image bundles the binaries, so
`MATTER_CERT_TH_SERVER_APP_PATH=/bin/chip-all-clusters-app-nlfaultinject` names a real in-container
path (`chip-cert-tests.yml`'s own-built job) and the official `chip-cert-bins` image supplies the same
binary at `/official-chip-bins/` for the cert-bins job. `TC-SC-3.5.test.ts`'s single test checks
`env.MATTER_CERT_TH_SERVER_APP_PATH` and calls `this.skip()` when unset, so the matterjs flavor —
which does not set it — stays green without a TH_SERVER binary.

## `PICS_SDK_CI_ONLY` turns a prompt-driven script into a self-test (`TC-SC-3.5`)

A script that prompts for out-of-band action usually has a second code path for CHIP's own CI, gated
on the `PICS_SDK_CI_ONLY` PICS. `TC_SC_3_5.py` gates all five of its `wait_for_user_input` calls that
way: with the PICS set it creates a second python controller, commissions TH_SERVER with it, and
reports PASS — validating the script, with no DUT involved at all.

`chip.defaultPics` composes CHIP's own `ci-pics-values`, which sets `PICS_SDK_CI_ONLY=1`, so any
prompt-driven TC has to turn it off explicitly: `chip.defaultPics.with({ PICS_SDK_CI_ONLY: 0 })`.
Override PICS that way and never with `PicsFile.patch`, which modifies its target in place — the
`chip.defaultPics` instance is shared by every other test in the run.

The failure this produces is silent: the run reports a pass, and the only tell is evidence with no
steps in it and a controller log that ends before any commissioning. Two checks catch it.
`PromptDrivenPythonTest` fails a run in which none of its declared handlers ever fired, and names
`PICS_SDK_CI_ONLY` in the message — that is the floor, and it fires whether the script passed or
failed. It is deliberately weak: `handled` is one counter across all handlers, so a script that
prompts once and then diverges still satisfies it. A TC whose prompt count is known therefore asserts
that count itself, as `TC-SC-3.5.test.ts` does against `MINIMUM_PROMPTS`. Keep both — nothing else
notices a prompt-driven TC that stopped driving anything.

## A commissioner that retries turns a one-shot fault into a pass (`TC-SC-3.5`)

`TC_SC_3_5.py` starts TH_SERVER once, in `setup_class`, and never restarts it. Each negative step only
opens a new commissioning window (revoking the previous one from step 3a on) and arms `FailAtFault` with `numCallsToFail=1`, so the
*first* Sigma2 of that window is corrupt and every later one is clean. A commissioner that retries the
handshake (matter.js does, on purpose, and so does matterjs-server) therefore commissions successfully on
its second attempt, so the DUT's own commissioning result says nothing about the step.

The script does not need that result. It judges each attempt on TH_SERVER's side: step 1b by TH_SERVER
logging `Commissioning completed successfully`, every negative step by TH_SERVER logging
`Invalid CASE parameter` (the INVALID_PARAMETER status the DUT sent for the corrupted Sigma2) and then by
reading `WindowStatus` as still open. The negative steps rely on a retry of the DUT coming later
than that `WindowStatus` read, which follows the log line within a second; matter.js waits at least 15s before it
retries the operational connection. The script prompts for the next attempt only after that, and the step 1d
`RemoveFabric` and every later `RevokeCommissioning` (which expires the previous attempt's fail-safe, Core
§ 11.19.8.3.1) remove the fabric an earlier attempt would retry CASE on. TH_SERVER then answers its Sigma1 with
`NoSharedTrustRoots` and builds no Sigma2, so a stale retry cannot use up the fault armed for the next attempt.

So the handler does not wait for any commissioning result, on every controller. `CommissioningAttempts`
(`tc-sc-3.5-support.ts`) runs each attempt on a DUT controller of its own: on each prompt it closes the previous
attempt's controller, starts a new one, starts commissioning and answers the prompt at once. Closing first means no
earlier attempt still discovers TH_SERVER or retries its handshake while the next one runs, and each attempt's
controller log is attached to the bundle as `controller-dut-attempt-<n>`. The commissioning's own outcome is logged
at debug, or at warn where the controller refused the request itself; a rejection never reaches the case. Each
attempt passes `giveUpAfterMs` 30s, which bounds discovery (and on matter.js PASE with it) far above what a present
TH_SERVER needs and far below the 3-minute window, so an attempt that cannot reach TH_SERVER ends, with the reason
in its controller log, before the script's own 90s wait. chip-tool cannot be bounded and says so.

The evidence per attempt is one step with an accepted `"unverified"` check: the case starts the attempt, and the
script's checks above, in `device-python.log`, decide. The case asserts no DUT-side refusal. On the matter.js
controller, the `abort` option of `peers.commission()` could end an attempt once the script has seen enough; chip-tool
and the matterjs-server WebSocket API cannot cancel a commissioning, so the case closes the controller on all of them.

## The write-path idiom (`writeAndCheck`, `TC-IDM-3.1`)

A "DUT writes an attribute on the TH" step needs the same two-sided proof a read does: the
*response* (`ControllerAdapter.node(ref).writeAttribute(path, value)` resolving or rejecting) and
the *TH's own log* showing chip received this specific `WriteRequestMessage`, not some other step's.
`writeAndCheck` (`TC-IDM-3.1.test.ts`) is the shape every executable write step in this TC shares:
mark the log, `writeAttribute`, record a `"response"` check either way, then call
`expectMessageWithPath(log, flavor, "write", path, from, timeout)` (`tc-support.ts`) to confirm the
request the TH received carries this path. Against chip that is the message name plus the request's
`AttributePathIB` as a consecutive block after the mark — the same anchor-then-walk
`expectAttributePathIB` does for reads (see "Wildcard path idioms" above), anchored on
`WRITE_REQUEST_MESSAGE` first; against matter.js it is the one line naming the write and its paths.
The third argument is the interaction kind, not a pattern, because each kind names a different line
in either log: `TC-IDM-4.1` passes `"subscribe"` for its own priming subscribe (see below). A
command's fields aren't an `AttributePathIB`, so an invoke still needs `expectCommandInvoke`.

## No capability gap for `ThermostatUserInterfaceConfiguration`/`ColorControl` (`TC-IDM-3.1`)

Before writing this TC, both clusters looked like plausible candidates for the device-flavor
capability gap `TC-ACT-3.2` established (see "Declaring a device-flavor capability gap" above) —
worth checking rather than assuming, since a `flavors` restriction is easy to reach for reflexively.
`AllClustersTestInstance.ts` registers `ThermostatUserInterfaceConfigurationServer` and
`ColorControlServer.with(...)` on endpoint 1, and both TC-IDM-3.1 steps that write into them
(`temperatureDisplayMode`, `options`) passed under the `matterjs` flavor without any restriction.
Don't assume a capability gap from a brief's own note without running the step first — the actual
run is cheap and authoritative; the brief's caution here turned out to be unfounded.

## Data-type steps with no worked capture (`TC-IDM-3.1`, `TC-IDM-4.1`)

The YAML's data-type steps (3.1 steps 6-10 and 13, 4.1 steps 6-8) carry no captured command, only "DUT
implementation required … mark the test step as Not Applicable". These steps run anyway, against one
hard-coded attribute per type. The attribute has to exist, writable, on both all-clusters TH apps (matter.js's
`AllClustersTestInstance` and CHIP's `all-clusters-app.matter`), and be in the Matter model, because the
matterjs-server controller refuses a write outside it and outside the UnitTesting cluster it also models
(`unmodeled-requests`):

- signed integer: `Thermostat.localTemperatureCalibration` (int8) on endpoint 1. The values are negative,
  so the encoding is signed on the wire.
- list: `UserLabel.labelList` on endpoint 1. CHIP keeps at most 4 entries of 16-character strings
  (`kMaxUserLabelListLength`), so the values stay within that.

Float, octet string and struct have no writable standard attribute on both apps, and no standard attribute there
holds a list larger than one MTU. CHIP has them in its `UnitTesting` cluster (0xfff1fc05, endpoint 1), which the
Matter model does not define. Those steps (3.1 steps 7, 8, 9, 13; 4.1 step 7) write `float_single`, `octet_string`,
`struct_attr` and `list_long_octet_string`:

- `src/cert/unit-testing-cluster.ts` declares the four attributes once, as `UnitTestingServer`. The controller
  adapters register it as a custom cert cluster (see `FaultInjection` below), so the in-process and chip-tool adapters
  encode them by id, and the matter.js all-clusters app serves it on endpoint 1. So both TH flavors run the steps, and
  a matter.js TH also answers TC-IDM-2.1 step 21's manufacturer-specific read.
- Log patterns resolve a cluster by `findCertCluster`, so a matter.js TH's lines name a registered custom cluster
  (`1.unitTesting.state.floatSingle`) as they name a standard one. matterjs-server models the same four
  attributes (its `custom-clusters` package), and `SERVER_CUSTOM_CLUSTERS` in `matter-server-wire.ts` lists the
  definition, so the matterjs-server adapter writes, reads and subscribes them through the server and decodes them by
  the declared model: a struct comes back keyed by field name, as from chip-tool. Every other cluster outside the
  Matter model stays refused.
- A chip TH accepts only what `test-cluster-server.cpp` allows: `octet_string` at most 10 bytes, `struct_attr` with an
  empty `e` and at most 6 bytes in `d`, and `list_long_octet_string` entries that are exactly the 512-byte
  `0123456789abcdef…` buffer. The matter.js TH stores any value the model allows; the steps stay within chip's limits.
  Step 13 writes 3 entries because both THs start with 4, so the read-back shows the write took effect.
- Each step reads the value back. The in-process controller decodes a cluster outside the Matter model generically,
  so a struct comes back keyed by field id; chip-tool decodes it by the declared field names.
- matter.js encodes a `map8` without declared bits as 0, so `SimpleStruct.f` is declared `uint8`.

Step 13 asks for a chunked write (Matter Core § 10.2.3). `expectChunkedWrite` (`tc-idm-3.1-support.ts`) reads it off
the TH's log, starting at the Write Request whose path the step's own path check matched, so an earlier write to
another attribute in the window is not taken for it: two or more `WriteRequestMessage`s on one exchange,
`moreChunkedMessages = true` on all but the last, and the DUT's MRP acknowledgement of each `WriteResponse` logged
before the TH decodes the next chunk. Line order alone cannot show the DUT waited, because the TH answers an early
chunk in turn anyway. On a matter.js TH the chunks are its `InteractionServer Write «` lines on the request's session
and exchange, each but the last with `moreChunkedMessages`. The TH logs the next chunk's `Write «` line only after the
DUT acknowledged its `WriteResponse-chunk`, so that line proves nothing; the proof is the TH's receipt of the next chunk
(`MessageExchange Message « for: I/WriteRequest`), which must follow the response and carry or follow the DUT's
acknowledgement of its counter. Over TCP the step does not apply (see "A step that applies only over UDP" above). The in-process controller and
matterjs-server send the write as two chunks, and the step passes against a chip TH. The server reaches the chip TH
over TCP, so it skips there unless the server runs with `MATTER_NETWORK_TCP=false` (see the matterjs-server section).
chip-tool's `write-by-id` sends the list as one REPLACE `AttributeDataIB` and fails with
`CHIP Error 0x0000000B: No memory`, so chip-tool lists `chunked-write` as a gap and the step skips there.

`subscribeAndModify` compares reported values by content (`isDeepEqual`). A controller decodes each report
into a new value, so reference equality never matches a list.

## One subscription over several paths (`TC-IDM-4.1` step 10)

Step 10 needs one `SubscribeRequestMessage` carrying three concrete paths. Three `subscribe()` calls would be
three requests. `CertNodeApi.subscribeAttributes(paths, opts)` is that request. It resolves with the priming
report as `AttributeReadEntry[]`, and `opts.onUpdate` gets an `AttributeReadEntry`, so each update names its
attribute. A concrete path the device answers with a status rejects, as `subscribe` does. `subscribe(path)`
keeps its single-path shape. Each adapter runs both through one internal implementation: in process one
`Subscribe` with every path, matterjs-server one `subscribe` command with every key in `attribute_paths`,
chip-tool one `any subscribe-by-id` with comma-separated id lists (at most 64 paths).

The TH-side check is the whole request: chip's consecutive `AttributePathIBs` list
(`attributePathIBsSequence`, which closes each block with the whitespace-only line `AttributePathIB`'s
pretty-printer ends with, and ends at `],`). For matter.js it is the INFO line counting the paths plus the
DEBUG line naming each one (`matterjsSubscribePaths`).

## Deterministic per-write report/ack evidence, not a snapshot count (`TC-IDM-4.1`)

An early draft of `subscribeAndModify` took one `log.count(STATUS_RESPONSE_SUCCESS, from)`
snapshot after all of a step's writes had completed and asserted `>= values.length`. An
independent review caught that this count is genuinely nondeterministic across otherwise-identical
runs (it can read 2, 3, or 4 for three correct writes): whether the priming report's own ack falls
inside the window is a race against exactly where `from` landed, and whether the *last* write's ack
has been pumped into the log buffer yet is a race against `LogFollower`'s own async delivery — the
two errors happened to cancel out in the runs that were checked by hand, which is exactly the kind
of test that looks solid until it isn't. The fix: await each write's own ack individually via
`log.expect`, chaining the next wait's `from` to the previous match's own line index + 1, the same
"anchor and advance" discipline `expectAttributePathIB`'s field-by-field walk already uses — never
take a synchronous snapshot count of something that arrives asynchronously.

## Anchor a subscription ack on its own subscription id, not on a cursor (`TC-IDM-4.1`)

Advancing a cursor is not enough once more than one subscription is live. Every step here subscribes
with `keepSubscriptions: true` and a max interval (80s) shorter than the whole run, so from step 3
onward the TH is periodically reporting on step 1's and step 2's subscriptions as well — and a
`StatusResponse` waited for at "anywhere after this write" is satisfied by the DUT acking one of
*those*, even if the write's own report was never acknowledged at all. The step passes on another
subscription's evidence.

`expectReportAck` closes that by anchoring on the report itself: chip's `ReportDataMessage` decode
dump carries `SubscriptionId = 0x<id>,` as the block's first field, and the subscription's own
`SubscribeResponseMessage` (read by `expectSubscriptionId`) is where the id comes from — unique per
subscription. It is not always the only `SubscribeResponse` in the step's window: the follower pumps
the device stream asynchronously, and a TC-IDM-6.4 CI run had step 1's `SubscribeResponse` surface
after step 2's mark, so step 2 read step 1's id and timed out waiting for a report on it, and the
controller's own subscription can be established inside a step's window too. A response goes out on its
request's session and exchange, so `expectSubscriptionId` takes the check that matched the step's own
request (the path check, `expectMessageWithPath` or an envelope `expectSequence`) and accepts only a
response on that request's session and exchange. chip prints its own session id on an inbound message
and the peer's on an outbound one, so for chip the peer on the trace lines stands for the session:
`<< from UDP:<peer> … Subscribe Request (0x03) … Exchange = N` against `>> to UDP:<peer> … Subscribe
Response (0x04) … Exchange = N` (`TCP:` on a TCP session). matter.js names both on its lines, as
`<session>⇵N` on the request's `InteractionServer Subscribe` lines and in the response's `id:`. The
ack search then starts
at that report's line, not at a step boundary. Both blocks' rendering is captured verbatim in
`Test_TC_IDM_4_4.yaml`; that the TH prints them for messages it *sends* follows from the same
`--trace_decode 1` handler that already makes `ReportDataMessage` appear in a chip TH's log (see
`expectChunkedTransfer`), and chip assigns the subscription id while processing the SubscribeRequest
(`ReadHandler::ProcessSubscribeRequest`), before the priming report — so even the priming report
carries the final id. Read from source, not from a chip-flavored run: only CI proves it.

**Fixed** (was: the ack matched was the first Success `StatusResponse` anywhere after this
subscription's report — restoring the automatic node-level subscription made this reachable, not
just theoretical: several subscriptions' report/ack cycles are now genuinely concurrent, and the
gap between a report and its own ack is the full multi-second network/log round trip, not a
microseconds race). There is no subscription id on a `StatusResponseMessage` itself, but chip's own
trace line for an outbound message (printed right before that message's decode dump) names the CHIP
Exchange id it was sent on, and the same capture shows the DUT's ack line naming that identical id —
Matter Core's MRP (§ 4.12) always acks a message on the exchange it arrived on. `expectReportAck` now
reads that id off our own report's trace line and requires the ack to arrive on the same exchange;
a different subscription's report/ack pair carries its own, different exchange id, so it can no
longer stand in for ours. What this does not prove: chip's exchange-id counter is a plain, unbounded
counter with no documented uniqueness guarantee beyond one run's lifetime, and the trace line's exact
wording is chip-version-specific like every other pattern in this file.

## A write that doesn't change the value produces no report — the "values must differ" precondition (`TC-IDM-4.1`)

`subscribeAndModify` (now in `tc-idm-4.1-support.ts`) confirms each write by a report on this step's
own subscription id, and requires `values` to come back from `onUpdate` as an in-order subsequence —
so it tolerates a duplicate report but still needs one report per write. That only holds if every
write actually changes the attribute. `Datasource.#computePostCommitChanges`
(`packages/node/src/behavior/state/managed/Datasource.ts`) short-circuits on
`isDeepEqual(oldValue, newValue)` before any change event fires, so a write whose value equals the
attribute's *current* value produces no subscription report at all — the per-write wait then runs out
its bounded report budget and fails the step, rather than hanging silently. Every `values`
list `subscribeAndModify` is called with (steps 3-5) is chosen so each entry differs from the one
before it, not only from the attribute's initial value — matching the plan's own "modify the
attribute multiple times" wording, since writing the same value again isn't a modification. A
future TC reusing `subscribeAndModify` with a `values` list that repeats a value back-to-back, or
opens with the TH's own current default, will time out on that write rather than fail fast at the
call site — there's no guard for it; the caller is expected to know the TH's starting value.

Why the correlation is by subscription id rather than by counting callbacks: chip-tool accumulates
`ReadClient`s inside one command object, so a TC that subscribed to a path N times sees N reports per
change, and chip-tool's report JSON carries no subscription id to tell them apart. The adapter hands each
report to every subscription covering its path, so each of the N subscriptions gets N `onUpdate` calls per
change. Counting `onUpdate` calls therefore fails on the chip-tool controller leg. Both device flavors' logs carry the id, which
is what the helper matches on (`expectSubscriptionId`); the in-order subsequence is what confirms the
reports themselves.

## Subscription policy: the automatic node-level subscription stays on

`InProcessControllerAdapter` does **not** disable `CommissioningController`'s automatic node-level
wildcard subscription (`autoSubscribe`). That was tried: disabling it stalls every chip-flavor run
at subject activation (chip-local's TH never gets past "activating subject", no step output, for
25+ minutes) with no such symptom on the matterjs flavor — a CI bisection across three runs
narrowed it to that one option (autoSubscribe:false present and hanging vs. absent/reverted and
completing in under 5 minutes). Don't reach for `autoSubscribe: false` again for a chip-flavor
concern; whatever it's meant to fix, it costs the entire chip-local run.

**One per-peer exception.** `CommissioningTarget.withoutSubscription` leaves a single commissioned
peer without the subscription and skips the wait for it. TC-ACT-3.2 sets it, because CHIP's bridge
app cannot answer the subscription's priming read; that TC runs on chip-local with the flag. It is
not a run-wide setting, and a test case that sets it may only use the calls that go straight to the
device (the flag's JSDoc lists them).

What actually fixes `decommission()` refusing at cleanup (the bug `autoSubscribe: false` was
originally shipped for) is `keepSubscriptions: true` on this TC's own subscribes
(`InProcessCertNodeApi.subscribe`, `InProcessControllerAdapter.ts`) — verified alone, with
`autoSubscribe` left at its default. Root cause: without it, a TC's own first `subscribe()` call
closes the node-level subscription as a same-peer replacement
(`ClientInteraction.subscribe`, packages/protocol/src/action/client/ClientInteraction.ts), which is
terminal — `PairedNode` moves `Connected` → `Reconnecting`
(packages/matter.js/src/device/PairedNode.ts) — and `decommission()` then refuses:

```
Failed to decommission dut while cleaning up: [implementation] This Node 1 is currently in a
reconnect state, decommissioning is not possible.
```

`keepSubscriptions: true` also matches CHIP's own harness capture for this test case
(`Test_TC_IDM_4_1.yaml` uses `--keepSubscriptions true`), which this TC's envelope check asserts on
the wire.

**Consequence: the automatic subscription is live, so its traffic is in every TH log window.** A
step's log check can no longer assume "the next matching line belongs to my request" — a
background `ReportDataMessage`/`StatusResponse` pair from the node-level subscription, or from an
earlier step's own subscription (every step here keeps its subscriptions), can land inside the same
window. Anchor by identity instead: the subscription id from the TH's own `SubscribeResponseMessage`
(see "Anchor a subscription ack on its own subscription id" below), or `KeepSubscriptions = true` in
the envelope itself to pick this TC's subscriptions out from the node-level one (which chip's capture
shows as `KeepSubscriptions = false`). Never anchor on "first match after a mark".

## Anchor a chunked transfer on its read request's exchange (`TC-IDM-2.1` step 20)

`expectChunkedTransfer` does not look for the read itself. The step hands it the check that already
matched *this* read's request — the paths that check asked for are what identify the request — and the
transfer is then every report chunk sent on the exchange that request arrived on. Everything else is
discarded. Every message of an exchange carries its id, which is how a responder's messages are matched
to the request that caused them (Matter Core, "Message Exchanges"), so this is identity, not position.

Handing the request in rather than searching for it is the point. A search could only ask for "the
first read request after the mark", which is the anchor the rule above forbids, and `InteractionServer
Read «` covers event reads as well as attribute reads.

The margin this replaces is small. In the `matterjs`-controller bundle
`2026-08-14T06-51-46.111Z-TC-IDM-2.1`, the node-level wildcard subscription (exchange 12822) emitted 21
reports 3–40 ms apart, and its burst ended 61 ms before the next chunked read's first chunk. Anchoring
on the first `ReportDataMessage` after the step's mark would have made one of those the transfer's
anchor, and every real chunk would then have read as another read's — a spurious failure, not a wrong
pass.

Three things to know before changing this helper:

- **A transfer that stops is not a truncated log.** Collection ends either because the source closed or
  because nothing further arrived. Only the first is a log that ends inside a transfer; the second, on a
  last chunk that announced more, is the TH abandoning the transfer and fails. Keep the two apart.
- **The quiet period is an absolute deadline** from the last chunk of *ours*. Another exchange's reports
  match the same pattern, so a per-wait timeout restarts for as long as that exchange keeps reporting.
- **A report whose own exchange cannot be read fails the check.** An unattributable chunk cannot be
  shown not to be ours.

What this cannot tell apart: exchange ids are allocated per initiator and neither implementation logs
the initiator (matter.js renders `hex.word(exchangeId)`, chip prints a bare `Exchange = N`), so a
TH-initiated exchange whose id collides with the read's would be read as part of the transfer. That
matters because a matter.js TH does *not* answer a subscription on the `SubscribeRequest`'s exchange —
`ServerSubscription` initiates a fresh exchange per report round, and only the priming report goes out
on the inbound one. A chip TH reuses the subscription's exchange; the bundle above shows all 21 reports
on 12822.

## Reading and subscribing to events (`TC-IDM-6.3`, `TC-IDM-6.4`)

`CertNodeApi` grew `readEvents(paths, options)` and `subscribeEvents(paths, opts)` for these two TCs.
Both take an **array** of `EventPathSpec` — an event report carries its own path, so a multi-path
subscription can still attribute an update to the path it belongs to. `subscribeAttributes` gives attribute
updates the same shape (see "One subscription over several paths" above). `options.minEventNumber` becomes the
request's `EventFilters`; omitting it sends no filter at all, which is the optional case both plans
describe.

The in-process, chip-tool and matterjs-server adapters implement them (`observeEvents` is chip-tool's
`sustained-subscription` gap; the matterjs-server adapter reports it through the server's own subscription, see
"What skips on the matterjs-server leg"). `InProcessControllerAdapter` passes the paths straight to
`Read`/`Subscribe`'s own `events`/`eventFilters` options (`packages/protocol/src/action/request/`);
`ChipToolControllerAdapter` runs `any read-event-by-id <clusters> <events> <node> <endpoints>` and
`any subscribe-event-by-id <clusters> <events> <min> <max> <node> <endpoints>`, whose JSON results
carry `eventId`/`eventNumber` where an attribute's carry `attributeId`/`dataVersion`
(`RemoteDataModelLogger::LogEventAsJSON`) — so a report is demultiplexed to a live event subscription
by event path, in a list of its own beside the attribute subscriptions, and an event chip-tool reports
without an event number is an error rather than a report numbered 0.

A concrete path answered with a status **rejects** in both of those adapters, matching the attribute side; a
wildcard path's statuses are results of the expansion and are dropped. A node holding no record for a
requested path answers with neither data nor a status, so an **empty result is a successful read** —
neither TC requires the TH to have recorded anything.

## chip renders an `EventPathIB` differently from an `AttributePathIB`

Verified against `EventPathIB.cpp`/`AttributePathIB.cpp`/`ReadRequestMessage.cpp`, not guessed from
the YAML captures (whose event blocks date from 2022):

- The block opens `EventPath =`, not `EventPathIB =`, and **closes `},` with a comma** where an
  `AttributePathIB` closes with a bare `}`. A sequence ending in `/\}\s*$/` therefore never matches an
  event path block.
- Fields print in Node/Endpoint/Cluster/Event order, and the **event id is bare lowercase hex**
  (`0x%PRIx32`) — not the 8-digit underscore-grouped MEI an attribute id gets.
- The list wrapper is `EventPathIBs =` then `[`, and it is adjacent to the first path block, so a
  single-path request's whole envelope — message name, `{`, list wrapper, path block — is one
  consecutive run `expectAdjacentLines` can verify in one call (`eventPathIBSequence` in
  `tc-support.ts` covers the block itself).
- `isFabricFiltered` is **not** adjacent to that run: the list's own closing lines and a blank line sit
  in between, so it needs its own search starting after the block. chip prints it with a trailing
  space (`fabricFilteredPattern`).

## Promoting the subscription-id and report-ack checks (`TC-IDM-6.4`)

`expectSubscriptionId`/`expectReportAck` (with their private exchange-id helpers, and with an ack
budget of their own that is now the shared `LOG_TIMEOUT`) were TC-IDM-4.1-local until TC-IDM-6.4 needed the same "did the DUT ack *this* subscription's
report" evidence for an event subscription, so they moved to `tc-support.ts` unchanged — same trigger
as `attributePathIBSequence`'s and `commandPathIBSequence`'s own promotions. `expectSequence` (record
an `expectAdjacentLines` result as a `CheckRecord`, turning a timeout into a recorded `"fail"`) came
out of TC-IDM-4.1's own `expectSubscribeEnvelope` at the same time; that TC now calls the shared
helper with its own sequence and label.

## Timed interactions (`TC-IDM-5.1`)

`CertNodeApi.invoke` and `.writeAttribute` take a `TimedInteractionOptions` with a
`timedInteractionTimeoutMs`, which turns the interaction into a timed one (Matter Core § 8.7): the
controller sends a `TimedRequest` carrying that timeout, waits for the device's status response, and
must deliver the interaction itself inside the window. matter.js's own `Invoke`/`Write` builders derive
`timedRequest` from a `timeout`, so the adapter only has to pass one through; chip-tool takes
`--timedInteractionTimeoutMs`, the same option name on `command-by-id` and `write-by-id`.

Do not give the option a default. An absent timeout must stay absent, or every invoke and write in
every TC silently becomes a timed interaction.

Every adapter routes the value through `timedInteractionTimeoutOf` (`src/cert/timed-interaction.ts`),
which refuses anything but an integer from 1 to 65535 (the `uint16` the wire carries, without 0): matter.js's TLV layer
checks bounds but not integrality, so without it a fractional timeout would reach one controller as a
truncated integer and the other as a chip-tool usage error.

What the plan asks to verify, and how each part is evidenced:

- **The timeout the device was asked for** — `TimedRequestMessage =` / `{` / `TimeoutMs = 0x7d0,`, all
  consecutive; the field is bare lowercase hex of the millisecond value the TC's own
  `TIMED_INTERACTION_TIMEOUT` names, and the block closes with a bare `}`. The plan quotes 200ms as an
  example, not a requirement, and a window that tight is missed by the controller's own follow-up under
  CI load, so the TC asks for 2s.
- **The message was unicast** — chip's own receive line categorises the session: `(S)` secure unicast,
  `(U)` unencrypted unicast, `(G)` secure groupcast (`src/messaging/README.md`). `expectUnicastReceipt`
  scans *backward* from the decode dump for the nearest Interaction Model `Msg RX from` line, and
  `chipHeaderBefore` accepts it only when exactly one decode dump (this message's) lies between: a
  message that logged no receive line otherwise borrows the previous message's.
- **The follow-up is the one this request opened** — matched by the session *and* exchange chip names
  on both messages' receive lines (`[E:<exchange> S:<session> …]`), not by "the next message after the
  timed request". A retry of this interaction, or a second administrator's own timed interaction with
  the same TH, otherwise stands in for it: the check then passes on someone else's evidence, or fails
  on a span measured between two different interactions. Both halves are needed because an exchange id
  is unique only within its session, so a session that re-establishes mid-run can hold one with a
  number a previous session already used. This is the same rule the subscription checks follow (see "Anchor a
  subscription ack on its own subscription id"), and it is why `expectUnicastReceipt` and the follow-up
  check share one receive-line lookup.
- **The follow-up carried `timedRequest = true`** — matched by *proximity*, not adjacency: chip prints
  `suppressResponse` before it, and that field is **mandatory on an invoke but optional on a write**
  (`TlvWriteRequest`), which matter.js omits and chip-tool sends. So the check anchors on the message's
  opening brace and requires the flag within two lines; a flag further away belongs to a later message.
- **The follow-up arrived inside the window** — from the two messages' own log timestamps.
  `timestampMsOf` reads chip's `[<seconds>.<fraction>]` prefix and scales by the fraction's digit count:
  the harness image prints milliseconds, the certification YAML captures microseconds.

Step 3 (the device withholds its answer to the timed request) is `notApplicable`: the plan itself says
"might not be testable" and `Test_TC_IDM_5_1.yaml` says "Mark this as not testable /NA. Out of Scope".

## Why the cert adapter shortens its peer-connection timeout

`CERT_PEER_CONNECTION_TIMEOUT` (15s, `InProcessControllerAdapter.ts`) bounds how long a cert step's
own connect attempt can stay pending before `PeerTimingParameters.defaults.defaultConnectionTimeout`
(90s, right for a real user's session) would otherwise still be running — a cert step's own check
(e.g. `TC-CADMIN-1.17` step 8's 60 s `expectRejection`) gives up well before 90s, so an attempt that
can't succeed needs to fail inside that budget, not after it. This is a test-ergonomics bound, not a
fix for a specific protocol defect: it is set on the cert controller's own `PeerSet.timing`
(packages/protocol/src/peer/PeerSet.ts) right after `start()`, scoped to each cert controller's own
environment; every other consumer (real users, other tests) keeps the 90s default.

That timeout is also why `TC-CADMIN-1.17` step 8's own recorded evidence
(`writeAttribute(NodeLabel) rejected after 15s: Operation aborted`) proves the *cert adapter's own
bounded wait* elapsed, not that the controller promptly recognized the fabric removal — TH_CE's
own `NoSharedTrustRoots` rejection lands in the log within milliseconds of the write, well before
the 15s mark. Don't read that check as evidence the controller handles fabric removal promptly;
it only proves the cert run's own timeout is short enough to stay inside the step's 60 s budget.

## A cert test's PICS is the controller's, overlaid on the device's

A cert test's DUT is the **controller**, so a `MCORE.IDM.C.*` capability is the controller's to claim —
but the PICS file a run loads is CHIP's `ci-pics-values`, which describes a *device*. matter.js and
chip-tool declare their client surface by hand (`MATTERJS_CONTROLLER_PICS`, `CHIP_TOOL_CONTROLLER_PICS`):
everything they support, as far as they can, also where CHIP's file already agrees. The matterjs-server leg declares
the controller side of the
server's certification declaration (`MATTERJS_SERVER_CONTROLLER_PICS`, from the generated
`matter-server-pics.ts`), plus a short list of deviations with their reasons. The run evaluates
`chip.defaultPics.with(those)`. Everything the controller says nothing about still comes from the
device's file.

Two gates use it, both before the device starts:

- **Test level** — `certTest()`'s own `pics` now actually gates the test. It did not before: the PICS
  filter (`TestDescriptor.filter`) only covers tests registered through `chip.include()` globs, and
  `certTest()` registers its mocha test directly, so a declared PICS only ever tinted the report's
  label. A test whose expression is unmet is now pending, with no device started and no evidence
  directory — the same shape a PICS-gated yaml test has.
- **Step level** — unchanged in mechanism, but the file it evaluates against now carries the overlay
  too, so a step and its test agree about what the controller can do.

A controller capability (`ControllerCapability`) stays for what PICS cannot express: a whole feature the adapter
interface cannot promise (sessions, an OTA provider of its own, a sustained subscription), or a request shape a
controller cannot send although it has the operation in general (a wildcard-endpoint write, more paths than one
command takes).

`certTest()` also takes test-level `flavors`, decided at declaration time (the flavor comes from the
environment, not the container). A test whose device cannot exist on a flavor — an app variant only
`chip-local` can spawn — skips before activation instead of failing in it.

## Batched invoke (`TC-IDM-1.3`)

`CertNodeApi.invokeBatch(commands)` sends several commands in one `InvokeRequestMessage`, each with its
own `CommandRef`, and returns one result per answer **in arrival order**, naming the request position it
answers. A controller that sees only request order (matterjs-server) declares the `batch-arrival-order` gap. The steps
ask for it with `controllerCapabilityGap` instead of declaring it, because a skipped step would leave its armed fault
for the next one, and compare in request order on such a controller. The order is the evidence: the TH answers this TC's batches in reverse for one step and drops an
answer entirely for another, and a result list keyed by request position would erase exactly that. A
command the device never answers still yields a result, carrying `NoCommandResponse` (0xcc) —
`ClientInteraction` synthesises it for every unanswered `CommandRef` once the response ends.

chip-tool has no batch invoke at all (its `command-by-id` takes one command path and sends no
`CommandRef`). It declares that in its own PICS and as its `batch-invoke` gap, and the TC declares
`batch-invoke`, so a chiptool leg skips this TC outright rather than running its commissioning steps. The
adapter still refuses the call naming `batch-invoke`, which ends a step that reaches it as a framework error.

The interaction layer splits a batch the peer cannot take in one message into separate single-command
exchanges. That is right for an ordinary caller and wrong here — the test would prove nothing about
batching, and CHIP's fault path aborts the TH on a single-command invoke — so `invokeBatch` refuses when
the peer's negotiated `MaxPathsPerInvoke` is below the batch size.

## The TH must be an `nlfaultinject` build (`TC-IDM-1.3`)

The faults this TC arms exist only in an app built with `CHIP_WITH_NLFAULTINJECTION`, which CHIP builds
as a separate binary beside the plain one. `certTest`'s `appVariant` names that suffix
(`chip-all-clusters-app` becomes `chip-all-clusters-app-nlfaultinject`), which only the `chip-local`
flavor can spawn: a chip-docker per-app image runs its own binary as `ENTRYPOINT`, and a matterjs device
has no `FaultInjection` cluster to arm at all. Hence `flavors: ["chip-local"]` on every step.

The binary is already in the harness image and the workflow already extracts it —
`chip-cert-tests.yml` passes its path as `th-server-app-path` for TC-SC-3.5's own TH_SERVER.

## `FaultInjection` is declared as a custom cluster, not added to the model (`TC-IDM-1.3`)

Cluster 0xfff1fc06 is CHIP's own test cluster and is in no Matter specification, so the shipped model
must not carry it. `fault-injection.ts` declares it with the model annotations (`@cluster`, `@command`,
`@field`) and `registerCertCustomCluster` makes the in-process and chip-tool adapters resolve it (the matterjs-server
adapter refuses it as `unmodeled-requests`) — the standard model always
wins, and registering an id it already defines throws. Field ids are explicit: an annotated field
without one is internal to matter.js and never reaches the wire.

## The fault counters only work out because arming is itself invoking (`TC-IDM-1.3`)

Every `OnInvokeCommandRequest` checks faults 12, 13 and 14 in that order and the first armed one to fire
returns early (`InteractionModelEngine.cpp`). An unarmed fault decrements nothing. The plan's
`NumCallsToSkip` values (12: 3, 13: 2, 14: 1) are therefore calibrated for the three `FailAtFault`
commands consuming their own skips:

| invoke at TH | 12 | 13 | 14 | TH behaviour |
| --- | --- | --- | --- | --- |
| arm 12 | unarmed | — | — | normal |
| arm 13 | 3 → 2 | unarmed | — | normal |
| arm 14 | 2 → 1 | 2 → 1 | unarmed | normal |
| step 1 batch | 1 → 0 | 1 → 0 | 1 → 0 | normal, both answers in one message |
| step 2 batch | fires | — | — | separate response messages |
| step 3 batch | spent | fires | — | separate, reverse order |
| step 4 batch | spent | spent | fires | second answer dropped |
| step 5 single | — | — | — | normal |

Two consequences the TC enforces rather than trusts:

- **Arm in the order 12, 13, 14, one invoke each.** Any other order shifts which fault fires when.
- **No other invoke may reach the TH between arming and the last step.** Reads and writes are free —
  only invokes reach the fault site — but one stray invoke moves every later step onto the wrong fault.
  `expectInvokeCount` therefore records the TH's own invoke count per step, so a drifting counter fails
  the step that caused it instead of the one that inherits it. This is the plan's "no other commands are
  allowed to be sent" precondition, made checkable.

The arming step also sends a batch *before* arming anything. That probe is what makes a controller
without batch invoke skip the arming (and with it every step that consumes a fault) rather than leave a
fault primed for the run's own decommissioning — and, faults being unarmed at that point, it disturbs no
counter.

## The fault path aborts the TH on anything but a two-command batch (`TC-IDM-1.3`)

`TestOnlyInvokeCommandRequestWithFaultsInjected` is written with `VerifyOrDieWithMsg`, so once a fault
fires the TH *crashes* unless the request carries exactly two commands, a matching `TimedRequest` flag, a
mandatory `suppressResponse`, and valid contents. This TC's batch is two commands for that reason, not
for the plan's convenience, and it is why a fault must never be left armed for a single-command invoke
such as a `RemoveFabric` at teardown.

The same code is the TC's own TH-side evidence: it announces every injected response with
`Response to InvokeRequestMessage overridden by fault injection` followed by
`Injecting the following response:<description>`, and the three descriptions distinguish which fault
fired. The device never pretty-prints its own outgoing `InvokeResponseMessage`, so these two lines — plus
the arrival order the controller itself observed — are the whole of the response-shape evidence.

## Commissioning from an onboarding payload (`TC-DD-1.8`)

`CommissioningTarget.qrPairingCode` was declared but decoded by neither adapter; both read it now, and
a target is resolved in the order `qrPairingCode` → `manualPairingCode` → `passcode`+`discriminator`.
A QR payload carries the full 12-bit discriminator, so it discovers by the long form where a manual
code's 4-bit short form does not (§ 5.1.4.1); chip-tool takes either through the same `pairing code`
command. A concatenated payload (several devices joined by `*`) is refused rather than pairing with
whichever of them answers first.

**Where a step gets the TH's payload.** A matterjs subject reports it as
`subject.commissioning.qrPairingCode`; a chip subject reports an empty string there, because rendering
one needs the base38 encoder that `packages/testing` may not depend on — but the app prints it, once
per commissioning flow, as `SetupQRCode: [MT:…]`, standard flow first. A TC needing a payload on both
flavors therefore falls back to the device log.

**PICS.** `MCORE.DD.SCAN_QR_CODE` asks whether the commissioner takes the *scanned* payload — the
`MT:…` form — rather than only the digits of a manual pairing code. Every controller does, so every
overlay declares it; it is not a question about owning a camera. `MCORE.ROLE.COMMISSIONER`,
`MCORE.DD.QR_COMMISSIONING` and `MCORE.DD.MANUAL_PC_COMMISSIONING` come from the overlay too: CHIP's
`ci-pics-values` describes a device and answers 0 to all three, so without it every DUT-as-commissioner
test would be filtered out. `MCORE.DD.CTRL_CONCATENATED_QR_CODE_1` is declared 0 — no controller
splits a concatenated payload, which is the one piece of § 5.1.6 missing here.
`CTRL_CONCATENATED_QR_CODE_2` (does the commissioner *tell the user* to commission the devices
individually) is left to the device's file on the matter.js and chip-tool legs: the adapters' own refusal says
exactly that, but nothing here proves a user ever sees it. matterjs-server's declaration answers it 0.

**The plan's 255-character payload is the specification's own maximum.** § 5.1.3.2: a single product's
onboarding payload "SHALL NOT exceed 255 characters", yielding 1208 bits and "1120 bits (140 octets) of
TLV payload". That arithmetic only works with the `MT:` prefix counted — 252 base38 characters are 151
bytes, of which the fixed structure takes 11 — so the TC's payload is 255 characters including the
prefix and carries the full 140 TLV octets.

`QrPairingCodeCodec.encode` refuses anything longer (`MATTER_QR_CODE_SINGLE_PAYLOAD_MAX_LENGTH`,
`PairingCodeSchema.ts`) — it used to measure that against the base38 characters alone and so admitted
three characters over the limit, which this TC's own arithmetic exposed. Decoding bounds nothing at
all, which is what lets `Test_TC_DD_1_8.yaml`'s own (older, larger) 1000-byte TLV example still parse.
The TC asserts the length it built rather than trusting the arithmetic, since a filler byte count that
misses lands on a payload the plan did not ask for.

**Onboarding the same TH twice: factory reset it between attempts.** A chip TH does not return to
commissioning mode when its last fabric goes. It re-advertises as the fabric is removed —
`[DIS] Updating services using commissioning mode 0` — and mode 0 is `kDisabled`, so no commissionable
service goes out; the next commissioning then fails as `No device could be commissioned (1 of 1
started attempt(s) failed, 1 discovered)` against a stale advertisement. The plans cover this with a
precondition ("place the TH back into commissioning mode using the TH manufacturer's means"), and for
a TC that drives everything itself that means asking the device for a factory reset. Two helpers in
`tc-dd-support.ts` split the work — `recordUnpair` removes the fabric, `recordBackInCommissioningMode`
does the reset — and `restoreCommissioningMode` is the private assembly `commissionByQr` runs when a
TC has not driven the steps itself:

```ts
await cx.controllers.dut.node(ref).decommission();
if (flavorFamily(th.flavor) === "chip") {
    const from = th.log.mark();
    await th.backchannel({ name: "factoryReset" });
    // wait for the restarted app's own SetupQRCode line before any mDNS check
}
```

Three things about that shape are load-bearing. The fabric comes off first, so the controller never
holds a peer for a fabric the device has forgotten — a later `decommissionAll` against a wiped device
fails. The matterjs leg is excluded because it is already back in commissioning mode, and erasing it
would restart a TH that needs nothing. And the wait for the restarted app matters because
`ChipLocalDevice.start()` returns when the *process* is up, not when the app is, so without it the
probe can run before the new generation exists at all.

**The device's line still carries the claim; the probe corroborates it.** The probe now needs an answer
received after it started, so a record cached before the reset no longer satisfies it. It still cannot say
which generation of the device answered, and a matter.js TH that never stopped advertising answers it as
well. `recordBackInCommissioningMode` therefore requires the device's own announcement that it is
advertising commissionable (`mDNS service published: _matterc._udp` /
`MdnsAdvertisement Publishing kind: commissionable`) and treats the probe as corroboration. See
"Freshness: a cache hit is not a state transition" below.

Earlier revisions instead opened a *basic* commissioning window and then removed the fabric, which
works on paper but publishes `_matterc._udp` twice inside about 15 ms; avahi calls that a name
collision and withdraws the service, so the TH ends up advertising nothing. That was an intermittent
failure of this helper on the own-built leg, root-caused from the TH's own log in the evidence bundle
and filed upstream.

**A factory reset is not the same operation on every flavor**, which is why it is the *device* that
implements it, behind one `BackchannelCommand`:

| Flavor | `factoryReset` | `reboot` | `factoryResetWithAppArgs` |
| --- | --- | --- | --- |
| `chip-local` | stop, drop the storage directory holding `chip_kvs`, start | stop, start (store kept) | as `factoryReset`, starting with the case arguments it names in place of the declared ones |
| `chip-docker` | stop, start — the store lives in the container's own filesystem, which the composition discards | refused: it cannot keep the store, so a caller wanting one must use `chip-local` | refused |
| `matterjs` | `Node.erase()`, which goes offline, resets storage and comes back | close, reinitialize, start | refused |

**A stop the harness asked for is not a crash.** `CertDevice.exit` settles only for an exit nobody
asked for, so `cert-test.ts`'s exit watch survives a step restarting a device and still fails the run
if the device does not come back. This is what makes a restart from inside a step possible at all;
TC-DD-3.20's "manufacturer's means" precondition needs nothing further.

**On a developer host, limit mDNS to one interface.** With VPN tunnels up (`utun*`), a local run of the
whole cert suite floods `UDP send timeout`/`EMSGSIZE` on every extra interface, stretches a 1m 40s run to
12–20 minutes, and turns timing-sensitive steps in unrelated TCs into failures — including the
harness's own "process did not exit cleanly" check. `MATTER_MDNS_NETWORKINTERFACE=en0` (matter.js's
`mdns.networkInterface` variable) is what makes a local run representative; CI runners have one
interface and need nothing.

**And an mDNS gate after the removal.** `decommission()` returns as soon as the TH answers
`RemoveFabric`; the TH re-advertises itself commissionable a moment later, and a discovery started
before that finds only devices this run is not looking for — every cert TH in the process uses
discriminator 3840, which is all discovery matches on. `recordBackInCommissioningMode` closes that
race: it waits for the TH's own advertising line, then probes with `commissionableCheck(th)`, and records
the wait as the step's own network evidence. A probe right after `decommission()` without that wait reads
the instance names logged so far, which may not include the new one yet.

## The commissioning-flow block shares one support module (`TC-DD-3.21`)

Everything the DD plans repeat — reading the TH's own payload, recording what the DUT parsed out of
it, waiting for the commissionable advertisement, and onboarding from a payload — lives in
`tc-dd-support.ts`, on the same "a second TC needs the same shape" trigger every other promotion in
this file followed. `record` (record a check, throw if it failed) moved to `tc-support.ts` at the same
time, since three TCs had their own copy.

**Read the TH's endpoint topology, don't assume it.** TC-DD-3.21 needs every endpoint implementing the
On/Off light device type. Both flavors happen to put one on endpoints 1 and 2, but that is a
requirement the plan states of the *TH*, so the TC walks `Descriptor.partsList` and each endpoint's
`Descriptor.deviceTypeList` for device type 0x0100 instead of naming endpoints. A TH that stops
satisfying the precondition then fails the step that says so, rather than silently proving less: the
step also asserts the plan's own "at least 2".

## A refusal must be the controller's own (`TC-DD-3.14`)

The negative payload plans all read "DUT parses the code and terminates the commissioning process".
The only way to record that is to hand the payload to `commission()` and require a rejection — and
that only proves something about the DUT if the DUT is what refused, for the reason under test.

`ChipToolControllerAdapter.commission` used to run every payload through matter.js's own codec first
(`singleQrPayload`), so on a chip-tool leg matter.js refused before chip-tool ever saw the code, and
the evidence would have carried matter.js's message under chip-tool's name. It now calls
`assertSingleQrPayload`, which refuses a **concatenated** code and judges nothing else: that one is
the harness's to refuse, because chip-tool told to pair one device from such a code silently pairs
whichever answers first. Everything else reaches chip-tool, which rejects it in
`SetupPayload::FromStringRepresentation` — captured in this TC's own evidence as
`src/setup_payload/SetupPayload.cpp:361: CHIP Error 0x0000002F: Invalid argument` for an unsupported
version and each forbidden passcode, and as `ManualSetupPayloadParser.cpp:46: CHIP Error 0x00000013:
Integrity check failed` for a prefix that is not `MT:` (chip-tool treats a non-`MT:` code as a manual
one). matter.js rejects the same three in `QrPairingCodeCodec`, inside a millisecond.

**"It failed" is not the assertion; "it refused this payload" is.** `expectRejection` takes an
`accept` predicate, and `CommissioningRefusals` accepts only `OnboardingPayloadRefusedError`. Without
a predicate the steps pass on a controller that crashed, timed out or was never asked —
`ChipToolClient.execute` alone has a 3-minute budget whose expiry is a rejection like any other, and
every adapter refuses these payloads before touching the network, so the steps would also pass with no
TH running at all.

**No controller's own error types are enough, and this is the subtle part — it caught two
rounds of review.** chip-tool funnels discovery, PASE, attestation, CASE, timeout and argument-parse
failures into one `ChipToolCommandError`; matter.js raises `UnexpectedDataError` from the
commissioning flow as well (`ControllerCommissioningFlow.ts`'s "Invalid response from device", for
one). Accepting either type means a commissioner that *took* a forbidden passcode and only then
failed its handshake is recorded as having refused the code — the exact false pass this TC exists to
prevent, reintroduced through the check meant to prevent it.

So the refusal is marked **where it happens**, never recognised by type afterwards.
`OnboardingPayloadRefusedError` (`onboarding-payload.ts`) is the one marker, raised by every adapter:

- matter.js — `refusalOf()` wraps the codec call in `singleQrPayload` and in the manual-code branch of
  `resolveCommissioningTarget`, so only the codec's own rejection carries it.
- chip-tool — `commission()` matches `Run command failure: src/setup_payload/` in the command's logs.
  `SetupPayload::FromStringRepresentation` is where chip-tool applies § 5.1's payload rules and it
  names its own source location; that location is the only discriminator chip-tool offers.
- matterjs-server — `commission()` decodes the code locally with the same matter.js codec before it sends
  anything, because the WebSocket API reports a server refusal only as a message. This assumes the server
  runs the same codec version.

Real evidence from all four legs: `chip-tool refused the onboarding payload for node 4097: Run command
failure: src/setup_payload/SetupPayload.cpp:361: CHIP Error 0x0000002F: Invalid argument`, and
`Refused onboarding payload MT:034J042C00KA0648G00: Unsupported onboarding payload version 2`.

**A negative check needs a bound and a cleanup path.** `expectRejection` (promoted from
`TC-CADMIN-1.17` to `tc-support.ts`, now taking its own timeout) reports `"fail"` for a call that
neither resolved nor rejected — verified by deleting matter.js's passcode validation, where step 5.b
turned into "neither resolved nor rejected" rather than hanging the run. `CommissioningRefusals`
keeps every attempt it started and `settle()` decommissions the fabric of any that succeeded after
its own budget expired; it owns those refs rather than writing them into the TC's `CommissionedRefs`,
which holds one ref per role and would collapse two stray fabrics into one. Its budget is under
`CertTest`'s own 2-minute finalization timeout, and deliberately does not try to outwait a chip-tool
command stuck in its 3-minute one — a controller stuck that long has left the TH in a state this run
cannot report on, which is what the `CertCleanupError` says.

**Building a payload the encoder refuses to write.** Every value these plans substitute — a non-zero
version, the twelve trivial passcodes — is exactly what `QrPairingCodeCodec.encode` validates
against, so `qrPayloadWith` writes the bits into the decoded structure directly (§ 5.1.3.1 Table 59's
own offsets) and re-encodes base38, carrying any appended TLV data through untouched. The plan prints
its own expected payload for each substitution against its example code; `tc-dd-support.test.ts`
asserts all thirteen of them, which is what caught the first version of the bit writer setting bits
without clearing them.

**Steps 3 and 4 substitute the discovery bitmask — they are not skippable.** They read as a
precondition on the TH ("ensure the TH's Discovery Capability bit string is NOT set to BLE"), but for
a TC that drives everything itself that is one more substitution, and `qrPayloadWith` takes
`discoveryCapabilities` for it. It is load-bearing rather than cosmetic: `chip-all-clusters-app`
publishes a **BLE-only** bitmask (`0b00000010`), so on that TH the precondition does not hold at all
and an unsubstituted step 3.a fails. With the OnNetwork form both steps commission for real and
record the DUT onboarding the TH over IP, which is the plan's own expected outcome.

Their `pics` (`MCORE.DD.DISCOVERY_BLE`, `MCORE.DD.DISCOVERY_PAF`) gates on every flavor, and every
flavor answers it from the same file: CHIP's `ci-pics-values` says `DISCOVERY_PAF=0`, so step 4 is a
PICS skip everywhere and the run reports `picsSkips: 2`. Do **not** answer these from a controller
overlay to force a skip — a test asserts that neither adapter declares them, because `certPicsFile()`
feeds every cert test's report, so a device-scoped key set there makes every other run's evidence claim
something false about its TH. A device-scoped key with a real answer goes in the cert app's own
declaration (`registerCertAppPics`), which says it only for the app and flavor it is true of. And note `notApplicable` is evaluated *before* both the `flavors` and
the PICS gate in `cert-test.ts`, so a step carrying both never evaluates its PICS on any flavor —
combining them documents nothing and hides the gate that would otherwise fire.

## The manual-code block (`TC-DD-3.17`)

**No subject publishes a 21-digit manual code.** A device on the standard commissioning flow prints
the 11-digit form, and §5.1.4.1 Table 64's longer form is what these plans test. `thManualPairingCode`
renders the TH's own identity — the same discriminator and passcode — in the longer form, which is
what the plan's own preconditions describe. On the harness devices that produces *exactly* the codes
the plan prints, because they share its example identity (discriminator 0xF00, passcode 20202021,
vendor 0xFFF1, product 0x8001). `manualPairingCode` lays the digits out against Table 62 rather than
encoding, since every negative case substitutes a value `ManualPairingCodeCodec` refuses to write, and
`tc-dd-support.test.ts` asserts all 22 codes the plan prints against it.

Two of those printed codes corrected the first implementation, and both are easy to get wrong again:

- **A reserved version is a first digit of 8**, not a bit set beside the other fields. A decimal digit
  holds 0-9, so the marker displaces the discriminator bits and `VID_PID_PRESENT`; CHIP only ever
  checks `chunk1 == 8 || chunk1 == 9`. Hence `futureFormat`, not a numeric version.
- **`VID_PID_PRESENT` and the identity digits must be settable independently.** A code where they
  disagree is precisely what step 3 tests, so a builder that drops the tail when the bit is clear
  cannot express it.

**"Terminates commissioning" is two different claims, and they need two different checks.** Steps 2,
3, 5, 7 and 8 are payload refusals — `requireRefusal`, accepting only `OnboardingPayloadRefusedError`.
Step 4 hands over a well-formed code naming a device that is not there, so the DUT fails for lack of a
commissionee; `requireGiveUp` first observes the TH advertising, then accepts only a give-up
(`isCommissioningGiveUp`).
The evidence keeps them apart: on chip-tool, steps 3/7/8 record `Run command failure:
src/setup_payload/…` while step 4 records a bare command failure plus chip-tool's own
`[CTL] Discovery timed out` line (`chipToolDiscoveryGaveUp`).

**Step 4 needs a discovery bound, not a longer wait.** matter.js looks for a commissionable device for
the specification's 3-minute minimum commissioning window (`CommissioningDiscovery` defaults
`timeout` to `Minutes(3)`), so a step budget under that reports "neither resolved nor rejected" — as
it did until `CommissioningTarget.giveUpAfterMs` was added. matter.js maps it to that discovery
timeout; chip-tool cannot be bounded and says so, stopping on its own after 30 s, so the step's own
budget has to outlast chip-tool rather than matter.js.

**Step 6: a manual code's vendor id is not informational, and both controllers act on it.** The
obvious reading — "no commissioner matches a code's vendor id against the device it found" — is false
for chip-tool: `SetUpCodePairer::NodeMatchesCurrentFilter` (`src/controller/SetUpCodePairer.cpp`)
skips a discovered device whose advertised vendor or product id disagrees with the code's, so a code
naming another vendor finds nothing and chip-tool gives up after its 30s discovery budget. It is
false for matter.js too: `resolveCommissioningTarget` hands the code's `vendorId`/`productId` to
`peers.commission`, whose discovery passes over a device whose advertisement disagrees, and the attempt
ends in `DeviceNotDiscoveredError` after `giveUpAfterMs`. **The plan's expected outcome admits both
outcomes** — terminate, "unless the user is made fully aware of the security risks" — so the step
records which happened instead of asserting one.

Two things the step's evidence has to say, and did not until it was made to. A `DiscoveryError` other than
`NoDiscoveryTransportError`, or a chip-tool command failure, is what termination looks like, but so is a TH that stopped advertising, so
`recordVendorOutcome` proves the TH is advertising commissionable immediately before each attempt (the
`restoreCommissioningMode` that precedes it only does so for a code that follows an onboarding). And
one of `TEST_VENDOR_IDS` is the vendor id a harness TH advertises for itself, so that code is step 1's
code and its outcome says nothing about a substituted id — the detail now says which of the two the
attempt was.

**All four codes go to the DUT, which needs the TH restored between them.** The plan says "provide
each", and an attempt that onboards leaves the TH out of commissioning mode for the next one — so
`recordVendorOutcome` runs the same open-window-then-remove dance `commissionByTarget` does, hoisted
into `restoreCommissioningMode`. A first version handed over only two of the four codes; a reviewer
caught it.

Two traps behind that, both of which a green run hid at first:

- **Substituting the TH's own vendor id substitutes nothing.** `thCodeParts` reads VID/PID back from
  the TH, so `0xFFF1` on a harness device reproduces step 1's code byte for byte and the step
  commissions from an unmodified code while claiming to test a substitution. A reviewer caught that.
- **Fixing it turned the chip legs red**, which is what exposed the vendor-matching behaviour above.
  Do not "fix" a failure there by reverting to the matching id — that restores a step that proves
  nothing.

**`requireGiveUp` must refuse a payload refusal.** Without the complementary predicate every
outcome that satisfies `requireRefusal` also satisfies it, so a malformed generated code would make
step 4 pass at ~1ms having never reached discovery. The two checks are only a partition because the
predicate says so.

## The 11-digit block (`TC-DD-3.15`, `TC-DD-3.16`)

**The 11-digit code is the TH's own artifact.** Both flavors print it for their standard flow (chip
`Manual pairing code: [<11 digits>]`, matter.js `… manual pairing code: <11 digits>`), and
`thPrintedManualCode` reads it the way `thQrPayload` reads the QR payload. TC-DD-3.16 builds every
substitution from `thElevenDigitCodeParts`, and each generating step checks its code against the printed
code with `unchangedFrom`, which is what ties it to "the manual code from Step 1". TC-DD-3.15's 21-digit
half has no printed form on the standard flow: matter.js's `ManualPairingCodeCodec` renders the TH's
identity and step 2.a reads it back with `manualPairingCodeDigits`. TC-DD-3.17 keeps
`thManualPairingCode`, because its negative codes need values the codec refuses to write. `tc-dd-support.test.ts` asserts all 17
11-digit codes TC-DD-3.16 prints.

## A transport the controller has no radio for is not applicable, not skipped (`TC-DD-3.11`)

The plan runs the same three steps over BLE, Wi-Fi PAF and IP: produce a QR code offering that
capability, scan it, commission over it. A payload's discovery-capability bitmask is what the
*commissionee* offers, though, and nothing makes a commissioner use it. `InProcessControllerAdapter`
takes only the discriminator, passcode, vendor and product out of a QR target and discards the bitmask
entirely, and neither adapter wires a radio — so a commissioning step driven from a BLE payload
proceeds over IP and passes on a transport it never used.

Those two steps therefore carry `notApplicable`, whose reason reaches the bundle as `skipReason`.
A PICS gate cannot express it. The value that reaches a step's gate is the device file's, and
`ci-pics-values` answers `MCORE.DD.DISCOVERY_BLE=1` / `MCORE.DD.DISCOVERY_PAF=0`; the controller
adapters deliberately declare neither (`controller-adapter.test.ts` holds them to that). So the BLE
leg is gated by an answer about the TH while the step is about the DUT, and the bundle carries both
statements side by side — the `notApplicable` text says which subject it means for that reason.

**Never gate a transport leg on `MCORE.DD.DISCOVERY_BLE` alone.** The value reaching that gate comes
from the device file and answers for the TH, while the step's claim is about the DUT. Use
`notApplicable` with a reason naming the subject, as above. (The PICS register defines the key as a
commissioner question, which would make the adapters the right place to declare it; that is parked
with the BLE work and does not change what to write today.)

Generating and parsing a payload needs no radio, so those steps are left executable — though only the
BLE leg's actually run today, since `DISCOVERY_PAF=0` skips the PAF leg entirely. A leg is reported as
a unit, so its scan step must not outlive its generate step's gate: step 2.b is gated on
`MCORE.DD.SCAN_QR_CODE & MCORE.DD.DISCOVERY_PAF`, not because it consumes 2.a's artifact (it rebuilds
its own) but because recording a PAF-leg scan while the PAF leg is out of scope misreads. Step-level
`pics` takes a full expression (`&`, `|`, `!`, parentheses), and `certTest` parses it at declaration
time so a typo cannot surface as the step failing.

**A scan step must judge the field that defines its leg.** `recordParse` alone settles its verdict on
the discriminator and passcode, so every leg's scan step otherwise passes on identical evidence and one
handed another leg's payload still passes. Its `offering` option adds a second check on the same parse
that puts the capability and the commissioning flow into the verdict; both checks are recorded even
when the first fails.

**The TH's own QR code already satisfies the plan's precondition**, so this TC verifies rather than
fabricates: both chip builds publish `flowType` 0 — `MT:-24J042C00KA0648G00` from the cert-bins app,
discovery `0b10`, BLE only, and `MT:-24J0AFN00KA0648G00` from the own-built app, discovery `0b100`,
OnNetwork. Only the capability bitmask needs substituting. Assert the version explicitly rather than
through `unchangedFrom`, which supplies it from the source payload and so compares the TH's version
against itself — the plan's "ensure the Version bit string follows the current Matter spec" is a claim
about the artifact, not about the TH. Note the plan's own example payload, `MT:-24J029Q00KA0648G00`,
decodes to `flowType` 2: it is copy-pasted into 3.11, 3.12 and 3.14 from 3.13, the one case whose flow
value it actually matches.

## Discovery without commissioning (`TC-DD-2.2`)

Only step 6 (DNS-SD) runs; the BLE and Wi-Fi PAF legs carry `notApplicable` and no `pics`, for the
reason the `TC-DD-3.11` section gives. Step 6 uses `ControllerAdapter.discoverCommissionableNodes` (capability
`commissionable-discovery`), and the three controllers report differently:

- **chip-tool searches for a fixed 30 seconds.** `--discover-once` defaults to true and stops at the first
  match. Every primary TH uses discriminator 3840, so that match can be an earlier TH whose advertisement is still
  visible. The adapter passes `--discover-once false` and reports every node. The search then always ends in
  chip-tool's command timeout, a failure status. The adapter rejects only where chip-tool recorded no node.
  Do not commission by QR or manual code on the same adapter after this search: the search stays registered in
  chip-tool and can stop the discovery of the pairing at the first node found.
- **matterjs-server ignores the filter.** `discover_commissionable_nodes` takes no arguments and
  reports every node it found in its own 3-second window, with -1 for a vendor or product left out.
- **The check selects.** `discoveredThCheck` passes on one reported node with the TH's long
  discriminator and the vendor and product of the TH's own QR payload; the detail lists every node the
  DUT reported.

## Commission, unpair, re-commission (`TC-DD-3.20`)

The plan drives the same device onto the fabric twice, with an explicit unpair between the attempts,
so what `commissionByQr` had been doing silently — return the TH to a factory-new state before a
second onboarding — becomes two of the plan's own steps. `restoreCommissioningMode` is now assembled
from the two exported halves the TC drives directly:

- **`recordUnpair`** removes the DUT's fabric and takes the TH's own two statements about it: the
  removal succeeded, and the removed fabric's sessions are gone (`removeFabricSucceeded` /
  `fabricSessionsEnded` / `readOwnFabricIndex`, all promoted from TC-CADMIN-1.17's support module to
  `tc-support.ts` now that a second TC needs them).
- **`recordBackInCommissioningMode`** is the plan's "manufacturer's means" precondition: a chip TH
  factory-resets and its restarted app's own `SetupQRCode` line is waited for, a matterjs TH returns
  on its own. Either way the step then requires the **device's own announcement** that it is
  advertising commissionable again, and only treats the mDNS probe as corroboration.

**A probe alone passed 35 ms before the device returned to commissioning mode.** Measured, in this
TC's own matterjs bundle: step 4's `commissionable` check passed at 13:05:44.088 off a record cached
in step 1, and the TH logged `MdnsAdvertisement Publishing kind: commissionable` at 13:05:44.123. The
step was green for 35 ms on evidence that predated the transition it claims. That is why the device's
line is what carries the claim here. `mDNS service published: _matterc._udp` is the chip half:
`Discovery_ImplPlatform` and `Advertiser_ImplMinimalMdns` print the same prefix, so it is the one form
a Linux CI build and a Darwin build both emit — chip's `Registering service …` line is Darwin-only and
would have passed locally and gone unverified in CI.

**The announcement is searched from a mark the *caller* took.** For a matter.js TH the transition is
caused by the previous step's `decommission()`, so a mark taken inside
`recordBackInCommissioningMode` can already be past the line. `recordUnpair` returns the mark it took
before removing the fabric, and TC-DD-3.20 threads it into step 4 — the same capture-in-one-step,
use-in-a-later-one shape TC-CADMIN-1.17 uses for its operational instance name.

**The network settles the removal too.** `recordUnpair` takes the removed fabric's operational instance name,
records that it answers before `decommission()`, and then checks `operationalRecords: 0` for that name within 10 s
with that presence check as its control, alongside the two log lines. The check probes without known answers and
judges only answers received in its window, so a device that withdrew the record shows as unanswered probes. A
goodbye is named only if it arrives inside that window, which starts after `decommission()`. A cache-based check
once failed here on chip-local with a live SRV after its 30 s window; it never queried a name whose record it still
held, so that result says nothing about chip.

What the *code* establishes, independently of any run: chip's fabric-removal path does update its
advertising. `OperationalCredentialsCluster::OnFabricRemoved` is a `FabricTable::Delegate` and calls
`DnssdServer::StartServer()`, which runs `RemoveServices()` and then re-advertises only the fabrics
that remain.

**Not established: whether chip sends a goodbye for the removed instance.** The check cannot tell: it listens only
after the removal, when the goodbye has normally gone already. A missing goodbye is a CHIP finding only once a capture
of port 5353 taken across the removal shows that none left the device.
TC-CADMIN-1.17 step 10 runs the same check for one fabric of three.

**The fabric index is read before the fabric comes off**, because the in-process controller drops the
peer as the device announces the removal and it cannot be read afterwards. On chip only the session
line names a fabric — the removal line is unqualified — so the index is what separates this removal
from another's on one leg and from nothing on the other.

**Both lines are searched from the step's own mark, not from each other.** matter.js closes the
removed fabric's sessions before it answers the invoke and chip after, which is the same rule
TC-CADMIN-1.17 step 7 states.

**The ref is surrendered as soon as `decommission()` resolves, not once the checks pass.** The fabric
is off the TH whatever the log went on to say, and a `commissioned` entry outliving it has the
finalizer remove a fabric that is already gone. This is the opposite of TC-CADMIN-1.17 step 7, which
holds its ref until its checks pass — there the removal is a raw `RemoveFabric` invoke and the
controller still owns the peer either way.

**Step 5 needs no restore of its own.** `commissionByQr` restores only where `commissioned` still
holds a ref, and step 3 cleared it, so the TC's own steps 3 and 4 are what run — the helper does not
factory-reset a TH that was just reset.

## Freshness: a cache hit is not a state transition

A step that *drives* a transition must not prove it with a check that only observes a *condition* —
the condition was already true beforehand. The instrument that witnesses a transition here is the
**device's own log**. The network shows that a device answers now, not which transition made it
answer.

**The mDNS probe witnesses that a device answers now, not which transition made it answer.** The checks count
only answers received in their window (see "`expectMdns`" above), and they do not use the shared solicitor: that
solicitor puts the records we hold into its queries as known answers, and a responder's known-answer suppression
then keeps it silent while the record has more than half its TTL left. A cache-based probe once passed TC-DD-3.20
step 4 at 13:05:44.088 off a record cached in step 1, while the device published the record at 13:05:44.123. A
probe started after the cause needs a fresh answer, but a device that kept advertising across the transition still
answers it. So a step
that proves a transition keeps taking the device's own line:
`mDNS service published: _matterc._udp` (chip) / `MdnsAdvertisement Publishing kind: commissionable`
(matter.js), which is what `recordBackInCommissioningMode` requires, with the probe beside it as
corroboration. Pick such a pattern from CHIP's *source*, not from a local run: `Registering service …`
is `platform/Darwin` only and would pass on a Mac while matching nothing on a Linux CI build.

**The other instrument is fixed rather than documented.** `LogFollower.mark()` counts lines
*ingested*, so a line the device wrote just before the mark can still be in flight and land after it,
where a check reads it as caused by whatever the caller did next. `markSettled()` lets the pump
deliver what its source already holds first, and `markTransition(cx)` is the cert-side wrapper. A
mark that anchors a causal claim must be one of those, and it must be taken before the **cause** —
which for a matter.js TH returning to commissioning mode is the *previous* step's `decommission()`,
not anything the checking step does. `recordUnpair` returns the mark it took for exactly that reason,
and TC-DD-3.20's steps 4 and 5 use it.

**Related, and fixed with it:** `thQrPayload` takes a cursor. Its default reads the whole log and so
returns the payload the generation *before* a restart printed, which is benign only while the harness
pins the discriminator and passcode across restarts.

**Also fixed:** a gated scan step's claim is no longer re-recorded by its ungated sibling. `2.a` is
gated on `MCORE.DD.SCAN_QR_CODE` and owns the parse evidence; `2.b` commissions (TC-DD-3.20,
TC-DD-3.21, and TC-DD-3.11's `3.b`/`3.c`, where the capability offering was duplicated as well).
Before, a controller whose PICS said it cannot scan got a `skipped` step and a pass for that same
step's claim in one bundle. The reasoning at the time — that commissioning from the payload is itself
evidence the DUT parsed it — has since been retired; see "What a commissioning step owes its own
evidence". A commissioning step now records its own parse, which is that step's claim rather than the
scan step's, so the two no longer collide.

**TC-DD-1.8 is the exception, and stays as it is.** Its `.b` steps carry their own expected outcome —
"verify the TH's QR code *with the appended TLV data* was parsed successfully" — which is a different
claim from `.a`'s "the QR code has been scanned successfully". Read the plan's expected column before
deciding a `.b` step's parse is redundant: it usually is, and there it is not.

## More than one device in a run (`TC-DD-3.18`)

`certTest`'s `devices` option takes as many roles as a plan names, and each declared device gets its
own onboarding identity — discriminator, passcode, and operational port — from `identityFor(index)`
in `cert-dsl.ts`. This used to throw.

**Roles may name different apps** — an OTA requestor as `th` and an OTA provider as `th2` in one run.
One of them must name the test's own `app` option, which is the device the harness activates itself;
the rest are started by `WiredCertTest` in declaration order. The evidence bundle carries
`run.devices`, one `RunDeviceRecord` per role naming the role, the binary, its variant, the flavor, the
arguments it was started with and the chip revision that binary came from, so a reader of a finished
bundle can say what every device in the run actually was. Nothing in the bundle states a single app any more; a consumer that read
`run.device` or `run.chipRef` reads the array instead.

**A device crash names its role.** `deviceExit` in the record, the `deviceExited(role, info)` recorder
hook and the run's own failure text all carry the role of the first device to exit — with several
devices in a run, "a device exited unexpectedly" sends the reader to the wrong log. Only the first
exit is recorded: one device dying commonly takes the rest with it.

**Why it had to.** Every discovery instrument in this directory matches on the long discriminator
alone, and every flavor defaulted to 3840 / 20202021 / 5540. Two subjects sharing that would have the
commissioner reach whichever the scanner found first, and the run would pass having proven nothing
about which device it talked to. The chip flavors would not even get that far: two apps contend for
port 5540 and the second exits, which surfaces as `Cert-test device "<role>" exited unexpectedly while
a step was running` rather than as a port collision.

**The primary keeps chip's defaults, deliberately.** Index 0 is 3840 / 20202021 / 5540, so all
fifteen existing single-device TCs record exactly what they recorded before — same discriminator in
their evidence, same payload. Only a second device gets new values. Identity is assigned by
declaration order rather than randomly, so a bundle's discriminator means the same thing across runs
and a failure reproduces; the cost is that a clash with an unrelated device on the LAN repeats every
run instead of clearing, which is the better failure because it is diagnosable.

**What each flavor needed:**

| Flavor | Discriminator / passcode | Port |
| --- | --- | --- |
| `chip-local`, `chip-docker` | already per-instance `--discriminator`/`--passcode` | new `--secured-device-port` |
| `matterjs` | already per-instance via `TestInstanceConfig` | new `port` on `TestInstanceConfig`, replacing a hardcoded 5540 in each `TestInstance` |

**Two traps this cost:**

- **A non-primary device's domain cannot be the TC's name.** The primary's is `descriptor.kind`
  ("cert"); a name like `TC-DD-3.18` carries dots, and a matter.js subject rejects them as an endpoint
  id. Non-primary devices are named `cert-<role>`.
- **`CommissionedRefs` is keyed by *controller* role, not device role** — `decommissionAll` removes
  each fabric through `cx.controllers[role]`. A plan whose devices share one controller therefore
  gives each device its own `CommissionedRefs` and joins them with `runCleanups`, rather than
  inventing device-named roles that resolve to no controller.

**"Only TH1 was commissioned" is a claim about TH2, and TH2's own log is what states it.**
`recordNotCommissioned` counts completion lines in the step's window and fails if there are any.
The obvious alternative — a device that joined a fabric stops advertising commissionable, so check
that TH2 still does — is the freshness trap above: the probe is answered out of the shared DNS-SD
cache, which still holds the record step 1.b installed whether or not TH2 has since joined. The first
draft of this TC used it. Step 3.b makes the symmetric check, that TH1 was not commissioned a second
time, which the plan asks for in the same words.

**A negative check cannot be proven by a run where nothing happened** — it passes whether or not it
looks in the right place. Its unit tests supply the positive case: a completion after the mark must
fail it, one before the mark must not.

**The precondition is that the two devices differ in their long discriminator**, since that is the
only field discovery matches on, and it is read out of the payloads the *devices themselves printed*.
Comparing `device.commissioning` would not do: on a chip flavour that is the identity the harness
handed the app, so it compares `identityFor(0)` with `identityFor(1)` and cannot fail. Comparing whole
payloads is also not enough — two could differ only in passcode and leave discovery just as ambiguous.

**Steps 4.a/4.b name the node and operational instance they reached.** Both harnesses run the same app
with the same vendor id, so the attribute value alone cannot tell them apart and swapping the two refs
would satisfy either step.

## Compressed fabric id comes from the TH, not the DUT (`TC-SC-4.8`)

The plan says "extract the Compressed Fabric ID assigned from DUT to TH" and gives no method.
`CertNodeApi.operationalMdnsInstanceName()` is not one: the in-process adapter computes it from the
DUT's own fabric, so it is the same for every node by construction, and the chip-tool adapter derives
it from the TH's own `Fabrics` attribute. The TC uses it only for the node id the DUT assigned.

The TH states the value in its own log each time it advertises a fabric:
`Advertise operational node <CFID>-<NODE>` (chip, `app/server/Dnssd.cpp`, both ids fixed-width
uppercase hex) and `MdnsAdvertisement Publishing kind: operational service: mdns:<CFID>-<NODE>…`
(matter.js; note the `mdns:` prefix). Each TH's own log is searched from a mark taken before the
commissioning, for the node id the DUT just assigned.

The compressed fabric id is never taken from the network: a probe cannot witness a transition (see
"Freshness").

## A TH advertisement the TH cannot produce (`TC-SC-4.2`)

The plan has the TH add an unknown TXT key "by any means". A chip TH advertises only what its build
does, so the harness publishes a second commissionable record from its own mDNS responder
(`advertiseCommissionableAlias` in `src/cert/mdns-alias.ts`), pointing at the TH's own port and carrying
`AB=12345`. CHIP's manual procedure also publishes a second record (`avahi-publish-service`), but as a
distractor next to the TH's real record, on a dummy port. Ours is the only record that leads to the TH:

- **It names a discriminator nothing else advertises** (the TH's own XOR `0xaaa`), and step 2 hands the
  DUT the TH's QR payload with that discriminator. Step 0 (`recordDiscriminatorHonored`) establishes that
  the DUT uses the discriminator at all; without it, a DUT that ignored it would reach the TH's own record
  and pass. The value differs from the inverted one step 0 offers, which nothing may answer.
- **It copies the TH's identity from the TH's QR payload**, and step 1 accepts only a discovered record
  whose VP matches it. The shared cache can still hold a record an earlier device left for discriminator
  3840; a matter.js DUT passes over an alias whose VP does not match its code.

Step 1 reads `AB=12345` back from this process's DNS-SD cache (`cachedTxtValue`), which shows the record
that went out. The alias advertises the harness's own addresses, so the TH must run on this host
(`chip-local`, `matterjs`).

**The cleanup order of the alias does not matter for the TH's addresses.** The alias publishes through the
responder of this process, under the host name an in-process matterjs TH also announces under. The responder's
goodbye leaves out records that another registered service still publishes, so closing the alias keeps the TH's
A/AAAA records.

## What a commissioning step owes its own evidence

A step that commissions from an onboarding code used to record two things: that the commissioning
succeeded, and that the TH logged it completing. Neither says the DUT read the code. The rule this
directory used to state — "commissioning from the payload is itself evidence the DUT parsed it" — is
retired.

**`commissionByTarget` records what the DUT read from the code before it uses it.** Every
`commissionByQr` and `commissionByManualCode` call gets it. `recordParse` / `recordManualParse` compare
that reading against the TH's own discriminator and passcode, and `recordManualParse` also against the
vendor and product id the code carries, rather than merely reporting it. Do not add a second `recordParse` beside a
`commissionByQr` in the same step — it records the same claim twice. Where a scan step and a
commissioning step are different steps, both legitimately parse: the scan step's claim is that the
payload was *scanned*, the commissioning step's is about the code that commissioning used. Their
verdicts sit under different labels for that reason.

**The commissioning response and the TH's completion line go into the caller's `checks`.**
`commissionByQr` and `commissionByManualCode` take the `checks` list of the step's `withChecks`, so the
checks a step makes after the commissioning (TC-SC-4.8's operational advertisement and fabric id
comparison, TC-DD-3.18's `recordNotCommissioned`) still reach the evidence when that line is missing.
Both are taken even when the DUT's commissioning throws; its error then fails the step. A helper that
checks more after commissioning takes the step's list too, so a value it extracts still reaches the
step's comparison when a check inside the helper fails.

**What that still does not prove, and what does.** A commissioning that succeeds proves the passcode
by itself: SPAKE2+ cannot complete on a wrong one. It proves nothing about the discriminator. On a
network holding one commissionable device — which is every run of this harness — a commissioner that
discarded the discriminator entirely passes every check above and onboards the TH anyway.

`recordDiscriminatorHonored` separates the two. It offers the DUT the TH's own payload carrying a
discriminator nothing advertises and requires it to give up: a DUT that uses the field cannot find the
device, and one that ignores it commissions and fails the check. The substitute is the payload's own
discriminator inverted, because `identityFor` hands devices consecutive values and an inverted one
lands far outside that span whatever the plan declares — and the helper throws if it names a device in
the run anyway, since that would turn the control into an ordinary commissioning.

**Because a refusal is what a pass looks like here, two conditions are established rather than
assumed.** The TH is observed advertising first; otherwise the DUT would give up because there was
nothing to find, and the check would pass on the TH's absence. Only a give-up counts
(`isCommissioningGiveUp`), so a controller that would not start does not pass. Both checks are
`CommissioningRefusals.requireGiveUp`'s, which the manual-code plans call directly.

**On chip-tool the give-up is read from chip-tool's own log.** `ChipToolCommandError` covers
discovery, PASE, attestation, CASE, timeout and argument-parse failures alike, so the rejection alone
cannot tell a give-up from a controller that failed for any other reason. `chipToolDiscoveryGaveUp`
settles it: `[CTL] Discovery timed out` with no `Attempting PASE connection` before it. chip-tool cannot
be bounded, so the step spends chip-tool's own discovery timeout of 30 seconds.

**Budgets.** `ABSENT_DEVICE_GIVE_UP` (20s) is what the DUT is asked to spend; `ABSENT_DEVICE_WAIT`
(90s) is how long the harness waits for that give-up. They must not be equal: a wait equal to the
deadline it is waiting on observes the attempt still pending and records the DUT as having neither
onboarded nor refused. matter.js honors the bound. chip-tool ignores it and gives up on its own after
30 s (`CHIP_CONFIG_SETUP_CODE_PAIRER_DISCOVERY_TIMEOUT_SECS`), so the wait outlasts both.
Erring long only delays reporting a DUT that hangs; erring short fails a working one.

**Where it goes.** A precondition step numbered `0`, before the first commissioning whose evidence
rests on it, following the `0.1`/`0.2` precedent in TC-IDM-1.3. The claim is about the commissioner
rather than about any plan step, and a step of its own is also the only placement no PICS gate can
skip: attaching it to TC-DD-3.14's `3.b`, which is gated on `MCORE.DD.DISCOVERY_BLE`, let a DUT
without BLE skip the control and commission unbacked two steps later. No plan table numbers a step
`0`, so the step's `expected` text says it is a precondition — a reviewer diffing bundle against plan
has to be able to see why it is there. TC-DD-3.12 and TC-DD-3.13 are the exception: their TH does
not advertise until the IP leg's ungated `3.d` opens the window, so the probe runs there.

The test case owns a `CommissioningRefusals` for the attempt and settles it in `finalize` alongside
`decommissionAll`, through `runCleanups` so a failing settle cannot skip the decommission.

**What this still does not cover.** Which discovery capability the DUT honoured: every leg commissions
over IP whatever the payload's bitmask says, so that field remains parse evidence only. And the
substituted discriminator is only known absent from `cx.devices` — a foreign commissionable device on
the LAN answering it would make matter.js record a failure for an unrelated reason. The value is
deterministic, so if that ever happens it happens every run.

## A TH that waits for the user, and a flow written into its payload (`TC-DD-3.12`, `TC-DD-3.13`)

On the matterjs-server leg both cases skip: the server's declaration answers `MCORE.DD.USER_INTENT_COMM_FLOW` and
`MCORE.DD.CUSTOM_COMM_FLOW` 0.

These two are one test case with one field changed — user-intent flow (1) and custom flow (2) — so
they are declared from one place, `tc-dd-flow-support.ts`, and differ only in the constant they pass.
Three transport legs of four steps each: generate, scan, parse, commission.

**The flow in the payload is written by the test, unlike TC-DD-3.11's capability bitmask.** The TH
runs a user-intent flow (see below), but no TH flavor offers a custom flow with its own vendor steps.
So `qrPayloadWith` writes the flow the test case is named for into the TH's own payload, and the scan
step reads it back through the DUT's own parser — which is what makes the step evidence about the
flow rather than about the TH.

**`recordParse`'s `offering` takes the expected flow from the caller.** A helper whose verdict names a
property must take that property from the caller; one holding the value itself records a `pass` whose
text names a flow nobody checked, and the second test case to use it silently asserts the first one's
value.

**The TH starts without a commissioning window and opens it only on the user action.** Both cases
pass `USER_INTENT_TH_ARGS` (`--custom-flow 1`) to the TH. chip's apps then skip the boot window
(`advertiseCommissionableIfNoFabrics = false` in `AppMain.cpp`) and open it on the pipe command
`UserIntentCommissioningStart`. The matter.js all-clusters app takes the same argument: it sets
`commissioning.enabled = false` and opens the window on the backchannel command
`userIntentCommissioningStart`. chip skips the boot window for flow 1 only, not for flow 2, so
TC-DD-3.13 starts its TH with flow 1 as well. The flow the DUT reads is still written into the
payload, so the TH's own flow does not matter there.

**The TH's own log is the witness that it is not advertising, not mDNS.** Each leg's `.a` checks
that the TH's log has no `COMMISSIONING_MODE_ADVERTISEMENT` line. An mDNS absence check is not
reliable here: every primary TH uses discriminator 3840, so another TH of the run that still advertises
answers it. The IP leg's `.d` is the user action: it
sends the trigger, matches the same pattern in the TH's log, which shows the pattern matches this TH's
log at all, then waits for the published line `ADVERTISING_COMMISSIONABLE`, because chip logs its
decision before the advertisement goes out. Only then does it run the discriminator check and
commission.

**The log is read only after the TH has logged its start-up decision.** A chip app's `start()`
returns when the process is up, so a scan right after it can run before the app has decided anything
and pass. `.a` first waits for `ADVERTISING_DECIDED`:

| TH | Decision line | Commissioning mode line |
|---|---|---|
| chip | `Updating services using commissioning mode <n>` (`DnssdServer::StartServer`) | same line, `n` 1 or 2 |
| matter.js | `does not advertise as commissionable: commissioning is disabled` (`CommissioningServer`, debug) or the publish line | `MdnsAdvertisement Publishing kind: commissionable` |

chip prints its line on every platform at progress level, also when the decision waits for the
platform's mDNS to come up (avahi). Mode 0 is no window, which includes extended discovery. The `mDNS
service published` line other cases use is not usable for an absence: on Darwin it comes from an
asynchronous Bonjour callback, and a TH that advertised from boot did not print it. The scan skips
synthetic lines, which carry the step banners and reports the harness writes into every device's log.

**The discriminator precondition runs inside `3.d`, not as step 0.** `recordDiscriminatorHonored`
first checks that the TH advertises, so that a give-up proves the DUT used the discriminator and not
that nothing was there. Before the trigger nothing advertises, so the check can run only after it.
`3.d` is also the only step that commissions, so the precondition sits right before the commissioning
it protects.

**Both `.b` and `.c` parse the code, so both carry the `MCORE.DD.SCAN_QR_CODE` gate.** `.c` re-parses
rather than citing `.b`'s parse, so on a controller declaring it cannot take a scanned payload an
ungated `.c` would record a parse pass beside `.b`'s skip — the contradiction the "gated scan step"
rule above exists to prevent. Where a step genuinely re-does the gated operation the fix is the gate,
not dropping the claim.

**`.c` records the parse and the leg's payload offering, as `.b` does, and stops there; the plan's second sentence is why this is worth stating.**
The plan asks to verify the DUT parsed the code *and* that the TH has not been commissioned. The second half looks like
the valuable claim and is not testable here: the only thing `.c` asks of the DUT is `parseQrPayload`, which is a local
decode on every controller — `singleQrPayload` in-process, `parse_onboarding_payload` on matterjs-server,
`payload parse-setup-payload` for chip-tool — and contacts no device (on matterjs-server the parse is a WebSocket round
trip to the local server). A `recordNotCommissioned` after it searches a window nothing could have written to, and
passes for a claim nobody tested.

The general rule: before recording a negative check, ask what could have produced the thing it looks
for. If the step's own actions cannot, the check is not evidence, and a bundle full of such checks
reads exactly like one full of real ones. Whether a commissioner honours a flow that says "not
commissionable yet" is observable only where it is offered the chance to commission — `.d` — and
what to do there is an open item, because a commissioner that correctly declines such a code
currently fails the step.

**The flow's title comes from `flowTitle(flowType)`, not from the caller.** A test case states the
flow once, as the constant it passes; the step prose, the check verdicts and the payload all derive
from that. Passing a name alongside the value lets the two drift, which is the same defect as a
helper hardcoding a flow it claims to check, one level up. `flowName` handles the value the field can
carry but the specification does not define — the field is two bits, so 3 is reachable — and
`flowTitle` throws for it, because a test case named after an undefined flow is our own mistake.

**The plan's own example payload is a custom-flow code, in both test cases' preconditions.** It
decodes to `flowType` 2, which is right for TC-DD-3.13 and contradicts TC-DD-3.12's own title. Worth
knowing because the run confirms it from the other direction: TC-DD-3.13's IP leg fabricates
`MT:-24J029Q00KA0648G00`, character for character the payload the plan prints. Reported upstream
rather than worked around — see the `spec-qr-example-payload-wrong-flow` task.

## chip-tool delivers one result per async report and discards the rest

`step 4: write 1/3 … produced no subscription report carrying "tc-idm-4-1-a" within 30s`,
intermittently, on the chip-tool controller against a matterjs device — about half of full-suite runs
locally, once in CI.

**Root cause**, readable in chip-tool's own source and corroborated by a traced reproduction (add a log
line to `ChipToolClient`'s frame handler and `ChipToolControllerAdapter.#dispatchReports`, then run the
whole suite with `MATTER_CERT_CONTROLLER=chip-tool` until a run fails — roughly one in two): while no
command runs, the client parks an async-report frame (`ChipToolClient`). chip-tool's
`InteractiveServerCommand::LogJSON` (`examples/chip-tool/commands/interactive/InteractiveCommands.cpp`)
sends the reply and calls `Reset()` on the **first** result recorded in that mode, and `Reset()` clears
`mEnabled`, after which `MaybeAddResult` drops the rest. One parked frame yields exactly one attribute;
a numeric park does not batch, its timer only logs a timeout error. matter.js reports every changed
attribute of a cluster in one `ReportData`, and writing `nodeLabel` bumps the whole `BasicInformation`
data version, so step 3's still-live subscription on `localConfigDisabled` rides along and can win the
race. Nothing on the client side recovers the dropped result.

**What the plan actually asks for is the TH's own view**: "verify on the TH that the status response
received from the DUT for every report data sent is a Success". So the fix is to read that from the
device, as the chip flavors already did, rather than from a controller callback. `expectSubscriptionId`
and `expectReportAck` now have matterjs branches:

- `Message » for: I/SubscribeResponse sub#: <id>` names the subscription.
- `Message » for: I/ReportData sub#: <id> attr: N` (or `ev: N`) is a report carrying data; the
  keepalive an idle subscription sends at its maximum interval is marked `empty` and must not stand in
  for one. chip draws the same line differently: a report prints `AttributeReportIBs` (or
  `EventReportIBs`) right after its subscription id, where a keepalive prints
  `InteractionModelRevision`. `expectReportAck` requires that data line by default — a chip-local
  TC-IDM-4.1 run's device log carries six keepalives on the subscriptions the steps use, so this is a
  window that really opens — and takes `{ carriesData: false }` for the one case where an empty report
  is a legitimate answer: a priming report, since a subscription can be established with nothing to
  report yet, which is ordinary for an event subscription (`TC-IDM-6.4`).
- `Message « for: I/StatusResponse … acked: <that report's counter> … payload: 152400 00` is the DUT's
  answer to **that** report — matter.js names the acked message counter, which is a tighter correlation
  than the chip path's exchange id — and the byte after `152400` is the status, `00` being Success.
  Message logs carry the `payload:` field by default, and the cert harness also sets
  `Logger.logPayloads` explicitly (`GenericTestApp`, the in-process nodes in `src/cert/index.ts`, and
  `MATTER_LOG_PAYLOADS` for the spawned matterjs-server), so an environment that turns payloads off
  does not break these checks. The harness also turns off
  `Logger.redactSecrets` the same way, because checks such as `matterjsCommandFields` and the
  matterjs-server ICD client read keys, datasets and credentials from those logs.

Two traps in those lines. matter.js renders a subscription id through `Subscription.idStrOf`, which is
`hex.fixed(id, 8)` — an id built with a plain `toString(16)` matches no line at all whenever the id has
fewer than eight significant digits. And an event report says `ev:` where an attribute report says
`attr:`, which TC-IDM-6.4 needs.

With the device's own log carrying every write, `subscribeAndModify` does not fail a step outright when
the controller's `onUpdate` callbacks come up short — it records that as `"unverified"` with the
counts, and states the gap as `accepted` only under chip-tool, whose interactive server is known to
hand over just the first result of a batch. On any other controller the shortfall is that controller's
own defect, so the check stands unaccepted and fails the run. A report carrying a value nobody wrote is
still a failure. What this gives up: a controller that delivered the values out of order is no longer
caught, which the plan never asked about anyway.

## An operator-prompted step, when the DUT is a controller the test drives (`TC-LVL-8.1`)

The plan's single step reads "TH prompts the operator to make the DUT send one or more supported
commands". There is no operator here and the DUT is a controller this suite drives, so the step
itself is the prompt: it makes the DUT send the commands, and the TH's log is the evidence, exactly
as in every other DUT-as-client TC.

**Know what the "consistent with the attribute values reported by the TH" clause can and cannot
buy.** The obvious reading — read `MinLevel`/`MaxLevel`, derive the commanded level from them — reads
as strong evidence and is not: with the Lighting feature the spec *fixes* those bounds at 1 and 254
(§ 1.6.6.4, § 1.6.6.5), both THs are lighting devices, and 1-254 is also what any hard-coded
fallback would use. A first draft did exactly this, and hard-coding the bounds left the run passing
with byte-identical evidence. What the reads are worth is the two claims that can actually fail:

- the TH reports bounds a conforming device may report — `MinLevel` is `max 254` and `MaxLevel` is
  `minLevel to 254`, so **0 is a legal minimum** for a device without Lighting, and only a Lighting
  device is pinned to 1-254. A precondition demanding `min >= 1` outright would fail a legal TH;
- the level the DUT sends stays inside what the TH reported, whatever that turns out to be.

`MinLevel`/`MaxLevel` are optional in general but not for this TC: its Required Devices row asks for
a TH "exposing all optional attributes", so an absent one fails the precondition rather than falling
back to a constant. A fallback here would be a branch no leg exercises, reporting a provenance
nobody checked.

The check that carries the step is the **read-back**: `CurrentLevel` after the command. It is what
catches a well-formed, successfully-acked command the TH silently ignored — swapping
`MoveToLevelWithOnOff` for a plain `MoveToLevel` produces exactly that (a command reaching a TH that
is off has no effect unless the Options bits say otherwise, § 1.6.4.1.3, § 1.6.6.9), and nothing else
in the test notices. For the read-back to mean anything the commanded level must differ from the one
the TH already holds, and `CurrentLevel` is persistent on the chip TH — so the level is chosen
against the value read first, not fixed.

Two limits worth stating rather than hiding:

- Only the level is TH-derived. `Move`'s rate and `Step`'s step size are spec-legal constants; the
  plan does not tie them to an attribute, and `DefaultMoveRate` is not read.
- `Stop` has no fields but its Options bits, so its evidence is the command path alone — on the
  matter.js flavor that is a single `InteractionServer Invoke` line.

A bitmap attribute does not read back as a number. Every adapter decodes one through the model into an
object of named bits, so a `FeatureMap` read answers `{ onOff: true, lighting: true, frequency: false }`
and a `& bit` test against it is always falsy — read the named bit instead.

No PICS work: CHIP's register defines no per-command client keys for LevelControl, so `LVL.C` (which
the device file already answers 1) is the only gate, and choosing which commands to send is ours.
## The cluster-client block opens with `TC-G-3.2`

The first WP-5 test, and the shape the rest of that block shares: four steps, each "DUT sends
*command* to TH; TH receives it", proved from the TH's own log through `expectCommandInvoke` — the
same check `TC-ACT-3.2` and `TC-IDM-1.1` use. What it adds over those two:

- **Preconditions that are themselves interactions.** Before a Groups command means anything the DUT
  must write a key set to the TH's GroupKeyManagement cluster (`KeySetWrite`), bind both group ids to
  it in `GroupKeyMap`, and add both groups. `AddGroup` is refused for a group the fabric's
  `GroupKeyMap` does not name, so the two `AddGroup` invokes are what proves the binding took: the
  precondition step gates on them rather than asserting a hard-coded pass.
- **Endpoint 1, not the YAML's endpoint 0.** chip's all-clusters app has Groups on endpoint 0 as
  well; matter.js's root endpoint has none, and its Groups clusters come from the `OnOffLightDevice`
  endpoints. Endpoint 1 is an `OnOffLightDevice` on both, so it carries Groups *and* Identify, which
  step 4 needs — and the plan names the endpoint `PIXIT.G.ENDPOINT` rather than fixing a number.
- **A `GetGroupMembership` with an empty `GroupList`** asks for every group the endpoint holds for
  this fabric, so the response names the two groups the preconditions added. The step checks that,
  because its log check alone cannot: chip renders the empty list field across several lines and
  `expectCommandInvoke` matches one line per field, so the command path is all the log proves.
- **`AddGroupIfIdentifying` is a no-op unless the TH is identifying**, so the step invokes
  `Identify.identify` first, as chip's own worked commands do.

## A command field that is a string (`TC-G-3.2`)

`CommandFieldValue.value` takes a string as well as a number. chip prints one as
`0x1 = "gp3" (3 chars),` — the count is the string's UTF-8 bytes — where matter.js prints the value
bare, `groupName: gp3`, so each flavor renders it from the same entry. The value is matched
literally: a name containing regular-expression syntax is escaped, and a longer name is not accepted
for a shorter one.

matter.js's bare rendering is the awkward half. Its fields are separated by a single space, so what
ends a value is either the line's end or the next field's `<name>:`, not "no further non-space" —
bound it that way and `gp` matches the `gp 3` of a name that has a space in it. A value matter.js
cannot render on one line, or renders indistinguishably from an absent one (empty, or carrying a
newline), gets no pattern at all: `matterjsFieldValue` throws rather than waiting out a timeout on a
line that cannot come.

## An `epoch-us` cannot carry the plan's literal start time

`TC-G-3.2`'s preconditions say `EpochStartTime0 = 1`. matter.js's `TlvEpochUs` takes a **Unix**
timestamp and subtracts the Matter epoch itself, so it rejects a value already offset to the Matter
epoch — the plan's literal is one. The TC writes Unix-microsecond start times instead; only their
order matters, since nothing in it sends group traffic. The chip-tool adapter's codec applies the
same offset in its own direction, so both controllers put the same instant on the wire.

## chip-tool reads a number's TLV type off the number, and its inference is 32-bit

Found by this TC's `KeySetWrite`: matter.js answered a bare `StatusResponse FAILURE` with
`Unexpected type 10, was expecting 4` — 10 is `TlvType.Float`, so the epoch start time had arrived as
a *float* where the field is a `uint64`.

`any command-by-id` and `any write-by-id` take their payload as chip-tool's `CustomArgument`, whose
parser (`examples/chip-tool/commands/clusters/CustomArgument.h`) types a plain JSON number by asking
jsoncpp `isUInt()`, then `isInt()`, then falling back to `asDouble()`. Both of those predicates are
**32-bit** (jsoncpp's `Int`/`UInt` are `int`/`unsigned int`), and `isUInt()` is asked first. So from
the JSON alone chip-tool reaches an unsigned TLV integer up to `0xffffffff` — whatever the field's
declared type is — a signed one only when the value is negative and no smaller than `INT32_MIN`, and
a float everywhere else. The field's own type never enters into it, and a peer decoding that type
rejects the rest: CHIP's own `TLVReader::Get(int64_t)` answers `CHIP_ERROR_WRONG_TLV_TYPE` for an
unsigned element. The case that looks safe and is not is a small **positive** value on a signed
field.

So the codec states the type instead, through chip-tool's own prefixes — `u:`, `s:`, `f:`, `d:` —
whenever the plain form would mistype the value (`matterToChipJson`, `chipTypedNumber`). A value
chip-tool already infers correctly stays a plain number. Two related refusals live there too, both
`ImplementationError`, because neither has a wire form that says what went wrong: a non-integral
value on an integer field, and a char string whose text begins with one of those prefixes (chip-tool
reads the prefix before it reads a string).

This was latent for every field the suite might send through chip-tool whose value leaves the 32-bit
window — a node id, an event number, a timestamp, a negative int64, any float — not only this TC's
epoch keys.

The prefixed form has a budget of its own: each of those parsers copies the text after the prefix into
a `char[21]` and `CopyString` truncates to fit rather than failing, so **20 characters survive**. The
widest integer a Matter field can hold fits exactly (`18446744073709551615` and
`-9223372036854775808` are 20 characters each), but a float need not — the largest finite double
renders as 23, and `stod` on the truncated text yields a well-formed number that is not the one asked
for. A value that would not survive is refused rather than silently changed.

## The second cluster-client TC of the same shape (`TC-S-3.1`)

Eight steps, each "DUT issues *command*, TH receives it", plus the same key-set / GroupKeyMap /
AddGroup preconditions `TC-G-3.2` needs — scenes are addressed by group, so a scene command names a
group the fabric's key map must already carry. What it adds:

- **The cluster's own PICS key needs declaring, not only its commands.** CHIP's file answers `S.C=0`
  as well as `S.C.C0x.Tx=0`, so without the overlay the *whole test* is pending rather than one step
  being skipped — a quieter failure than the per-command case, and one a `certTest`-level `pics`
  never announces.
- **A response's status is a separate claim from the invoke resolving.** Every command here but
  `RecallScene` answers with a status inside its payload, so `answersWithStatus`/`responseStatusOf`
  (promoted to `tc-support.ts` when this became the second TC to need them) gate on it. A command
  whose schema mandates a status and answers without one fails rather than skipping the check.
- **`EpochKey2`/`EpochStartTime2` go as null**, which the plan asks for and the in-process and chip-tool adapters carry.
- **A list or bitmap field needs its own lines, not a field entry.** `expectCommandInvoke` matches one
  line per field, and neither shape is one line on both flavors: chip nests a list across lines and
  numbers its members, while matter.js prints the whole nested value inline and names them
  (`extensionFieldSetStructs: { clusterId: 6, attributeValueList: [ { attributeId: 0, valueUnsigned8: 1 } ] }`).
  A bitmap diverges the same way — chip prints `0x0 = 0 (unsigned),` where matter.js prints
  `mode: { copyAllScenes: false }`. So these go through `expectSequence` with per-flavor lines instead,
  anchored on the mark the invoke took, which is what lets the step assert the nested `ClusterID` and
  `AttributeValueList` the plan actually names. Sending an empty list would have been the quieter
  mistake: the step would pass while exercising none of the shape it is about.

## The group-messaging block, and what its two cases share (`TC-SC-6.1`, `TC-SC-5.3`)

Both cases open the same way — an access-control entry admitting the group, a key set, and, on the legacy branch
(a TH without Groupcast on its root), the GroupKeyMap binding and AddGroup — and that opening lives in
`tc-group-support.ts` rather than in either file. `TC-SC-6.1` then reads the state back over unicast; `TC-SC-5.3`
sends a group message through it. See
"what sending one actually needed" below for the four things that are not in the plan.

`TC-SC-6.1` needed no new capability at all, only three more client PICS declarations (`G.C.C01.Tx`,
`GRPKEY.C.C03.Tx`, `GRPKEY.C.C04.Tx`; the last two are absent from the device file entirely, and an
absent key evaluates false).

Both cases branch on the TH's root the same way, through `GroupcastBranch` in `tc-group-support.ts`: step 1a reads
the root `ServerList` (and the Groupcast `FeatureMap` where it is listed), the GroupKeyMap and Groups steps skip with
`notApplicableAtRun` where the root has Groupcast, and the Groupcast steps (6–7) skip where it has none or lacks Listener.
In `TC-SC-6.1` step 6 is the shared `joinGroupStep` and step 7 reads `Groupcast.Membership` back and requires the
joined group, endpoint and key set; neither step sends a groupcast, so this case declares no `controllerGroups` and
no `group-messaging` capability. matter.js's `all-clusters` TH and the cert-bins chip app take the Groupcast steps;
the own-built chip-local `nogroupcast` variant takes the legacy ones.

Note the endpoint: `Groups` is not a root-node cluster, so both cases send `AddGroup`/`ViewGroup` to
the on/off light rather than to endpoint 0, whatever the plan's own step text says. A step's text names
the endpoint it exercises, because that is what the certification report describes.

## The TCP cases invert the topology, and a controller must be asked for TCP before it starts

`TC-SC-8.x` is the first block where the **DUT is the device** — the plan's preconditions say "DUT is a
TCP server, TH is a TCP client" — so these tests name their roles the plan's way
(`controllers: { th: … }`, `devices: { dut: … }`) and read `cx.devices.dut`'s log. Nothing else in the
DSL changes: the controller still commissions the device, which is the same direction as always. The
role *kind* (`"dut"`/`"helper"`) says which side is under test: a declaration giving no controller the
`"dut"` kind is what `CertTestDefinition.dutIsDevice` reads, and that decides whose self-declared PICS
win where the device's and the controller's disagree.

## A case whose DUT is a device declares its own PICS

The PICS file a run loads describes a generic device, and both sides state what they are on top of it:
a controller through `controllerPicsOverridesFor` and a cert app through `registerCertAppPics`. Where
the two disagree the DUT's own side wins, because the claim a step makes is about the DUT.
`MCORE.BDX.BlockQueryWithSkip` is the case in point: the controller answers for its own sending, which
says nothing about a device the plan puts in the sender's place.

**An app's declaration is per flavor**, because one app name is two implementations. `ota-requestor`
is `chip-ota-requestor-app` on a chip leg and matter.js's own requestor on a matterjs one, and they
answer differently — matter.js sends no `BlockQueryWithSkip` at all, where CHIP's PICS file answers
that key `1`. Only what was observed is declared: the BDX receiver roles were read off both flavors by
TC-BDX-1.4 and TC-BDX-2.1, which watch this exchange from the other side.

**Both PICS gates apply the overlays the same way** (`cert-app-pics.ts`'s `picsWithOverrides`): the one
that runs before a device is started (`cert-dsl.ts`, over `chip.defaultPics`) and the one that gates
each step (`cert-test.ts`, over the subject's own file). The bases still differ, so the two can still
disagree about a key the files themselves answer differently — what is shared is which side's
declaration wins. The overlays were applied in only one of the two once, and that is worth knowing
because the symptom is silent: a PICS-skipped cert test writes no evidence bundle and the suite still
reports green.

**A declaration answers what an app *is*, never what a case would like it to be.** A case that could
answer its own PICS could never be skipped by them.

**A transport is a property of the session, so it is requested before the controller starts.**
`certTest`'s `transport: "tcp"` reaches the adapter through the factory (`ControllerAdapterOptions`),
because a controller cannot change a session's transport afterwards. Only a test that needs TCP asks
for it — every other test keeps the transport its evidence and timing were written against.

What each side does with the request:

- **matter.js controller** gets `network: { tcp: true, transportPreference: "tcp" }`, a *soft*
  preference: it uses TCP where the peer's `SUPPORTED_TRANSPORTS.tcpServer` says it can, and falls back
  to UDP otherwise. The block does not rest on that preference, because a preference that fell back
  would leave a case claiming a transport nobody used: `commissionOverTcp`'s read carries
  `largeMessage: true`, which is the *hard* requirement — `ClientRequest.largeMessage` becomes
  `requiredTransport: ChannelType.TCP`, and a peer that cannot serve TCP fails the read with
  `TcpUnsupportedError` instead of answering over MRP.
- **chip-tool** gets `--allow-large-payload 1` on every model command it builds — read, write, invoke,
  event read and both subscribes, since it decides a session's transport when it establishes one and a
  test may begin with any of them — and it is **not enough**: chip-tool
  keeps using the session commissioning established, so the flag reaches the DUT over that UDP session
  and no TCP connection is set up. chip-tool declares `tcp-transport` among the capabilities it lacks
  (`CHIP_TOOL_CAPABILITY_GAPS`), and `transport: "tcp"` implies that capability for every controller
  role, so a chip-tool run skips the case at collection instead of passing on a transport nobody used.

**The evidence is the DUT's own session line.** matter.js renders a session's transport in its tag and
names the channel the peer connected on, so `CaseServer …(tcp) … Pairing request « tcp://…` followed by
`New session with …` is the device saying the connection underneath is TCP. Removing `transport: "tcp"`
from the test makes that check time out, which is the mutation that proves it.

**Only the matterjs device flavor can host these cases today.** chip's all-clusters app as built here
does not advertise TCP support, so even a TCP-preferring controller falls back to UDP against it and
the case would claim a transport nobody used. `flavors: ["matterjs"]` states that, and the test skips
before activation on the chip flavors.

**Two of the block's claims are the controller's to make, not the device's.** Nothing a device logs
says what a session *permits* — only what it was observed carrying — so `CertNodeApi.sessions()`
reports every live session the controller holds with a node: its id, the transport beneath it, whether
it permits large payloads, and the payload ceiling. That is held state in the sense `clientEndpoints()`
is, and chip-tool refuses it as its `session-introspection` gap: a session there lives inside the process it spawns
per command, and nothing it prints names the transport beneath one.

**Every session claim names a session, and that is the load-bearing decision here.** A controller may
hold more than one session with a peer at once — `Peer.connect` keeps one per transport — so an API
answering about "the session" answers about whichever is newest, and a case built on it does not
assert what it reads as asserting. Concretely, with a newest-session API: a check for a severed
session's absence passes on a UDP sibling that was never severed; a check that a session permits large
payloads fails on a sibling that never claimed to; and a sever aimed at "the session" can close the
wrong one. So `sessions()` returns a list, `severTransportConnection(sessionId)` takes the session to
sever, and `sessionGoneCheck`/`largePayloadSessionCheck` take the id the case captured in step 1 via
`tcpSessionIdOf` — which also refuses a controller holding two TCP sessions, not a state this
framework produces, so meeting it means the case is no longer about what it was written for.

The id is also what the block needs beyond the DUT's tag. A device may reuse the id of a session it has
closed, so an identical tag is not proof the old session survived and a differing one is not proof the
controller established a new one — the controller's own id decides both, which is why `TcpSessionRef`
keeps `{ tag, channel, controllerSessionId }` rather than the tag alone.

**A session operation naming a session the controller does not hold is a state error, not a refusal.**
`UnsupportedByControllerError` means "this controller cannot do this kind of thing": a step that declares the
capability is skipped before it runs, and a refusal that reaches the step runner ends the step as a framework error
(`error`). Using it for a runtime state would report the precise defect step 1 exists to rule out as a defect of
the framework instead of a failure. The in-process adapter throws `SessionStateError` for an unknown id,
a detached channel, or a transport with no connection to sever, so such a step fails.

## The claim only the controller can make (`TC-SC-8.2`)

`TC-SC-8.2` asks whether the session *allows* large payloads, which is not the same question as
`TC-SC-8.1`'s (is the connection underneath TCP) or `TC-SC-8.6`'s (did a large payload actually
cross). A device carrying one proves the permission after the fact; nothing it logs states the
permission itself. So this case's own evidence is `sessions()`, and it requires all three of
`transport: "tcp"`, `largePayload`, and a ceiling above 1280 bytes — a session claiming to permit a
large payload with an MTU-sized ceiling permits nothing the peer could receive, and one claiming it
over UDP is reporting something no transport it has can do.

The check is a pure function of the held record (`largePayloadSessionCheck`), so each way it can be
satisfied by the wrong thing is covered without a device.

## Severing the connection, and why not the session (`TC-SC-8.3`)

The stimulus is `severTransportConnection()`, which closes the session's own
`MessageChannel.transportChannel` and nothing else. Closing the *session* would send `CloseSession`
and the DUT would forget the session — which is this case's expected **outcome**, so it cannot also
be its stimulus. `MessageChannel.close()` deliberately leaves a TCP channel alone (the transport owns
it, 1:1 with the session), which is what makes reaching for the transport channel the honest way to
express "the TH closes the TCP connection".

**The claim rests on the controller, and the device half is not readable from a run.**
`sessionGoneCheck` asks whether the *severed id* is still among the sessions the controller holds and
passes when it is not — whatever else it holds, since a controller may reconnect on its own. What the
plan's "the secure session with DUT is inactive" forbids is the severed session remaining usable.

**The absence is waited for, not read once.** Severing closes the channel; the eviction that follows
runs on a worker nothing a step can await (`ExchangeManager` adds it to its own multiplex), and with
an exchange still open it suspends before marking the session closed. `recordSeveredSession` polls the
controller's sessions until the severed id is gone or `EVICTION_TIMEOUT` expires — a single immediate
read passes only by luck of the synchronous prefix.

**The device half reads from the DUT's own log.** `sessionEvictionCheck` matches an ordered pair —
the DUT naming the connection that dropped, then the session it dropped with it — because either line
alone is ambiguous: a device may reuse a session tag it has closed, and it may drop a connection of
its own accord. The check returns its record rather than recording it, so `recordSeveredSession` puts
both halves of the step in the evidence whichever one fails. `sessionGoneCheck` remains the gating
claim, because it is the controller's held state the plan speaks about.

**Which lines a device-log check may rest on.** A device's eviction lines are written from its
socket's close callback, and a socket's `'close'` handler runs with no `AsyncLocalStorage` store at
all — even when the close is initiated synchronously inside `als.run()`. Attribution keyed on the
device whose `initialize()`/`start()`/`stop()`/`close()` is on the stack therefore loses them to the
run's console, which is why this check could not be written before.

`ExchangeManager` and `SessionManager` — and only those two so far — log through
`Environment.logger()`, so their messages name the environment they originate from and
`src/cert/log-origins.ts` routes them whatever the call stack says. A device-log check for something
one of those two does from a socket or timer callback is therefore ordinary. Every other component
still logs through a module-level `Logger.get()`, keeps the old attribution, and keeps the old
limitation: do not rest a check on a callback-written line from a component that has not been
converted.

**What `TC-SC-8.2`'s controller-side check does and does not prove.** `CertSessionInfo`'s three
payload fields are not independent evidence: all come from the session's channel, and the channel type
fixes them (`TcpChannel` declares `supportsLargeMessages = true` with a 64000-byte ceiling; `UdpTransport`
and `Ble` declare `false`). Requiring all three is a consistency guard against a channel reporting a
combination no transport should produce — not three separate findings. What makes 8.2 a distinct case
is *who* asserts: the controller states what the session permits, where 8.1 has the device state what
the connection is and 8.6 observes a large payload actually crossing.

## Re-establishing, and what makes it a different session (`TC-SC-8.4`)

Steps 1 and 2 are `TC-SC-8.3`'s. Step 3 drives a read carrying `largeMessage: true`, so the session it
re-establishes is one the peer must serve over TCP — a step that read without it could be answered
over MRP and still find a session to report.

**Its claim is not attributable from the device's log, and trying was a dead end worth recording.**
The cert adapter leaves sustained subscriptions on for these cases, so a controller re-establishes a session on its
own schedule — a lost subscription reconnects by establishing one. A check that matches a
CASE-establishment line and calls it this step's therefore races either way around whatever mark it
takes: a mark before the reconnect matches a line the step's read did not cause, and a mark after it
finds no line at all, because the read reused the session the reconnect had already made — failing a
case whose outcome actually held. Both were found in review, one per round, on the same construct.

Session ids carry no such window, so the step gates on them: a TCP session exists, it is not the
severed id, and it permits large payloads — which is the whole of what the plan asks, all from
`sessions()`. `sessionGoneCheck` is the same comparison step 2 uses, so one covered comparison
carries both claims.

The device's own line is still recorded, by `furtherSessionCheck`, as corroboration that does **not**
gate the step: `unverified` with a reason when absent, which leaves the step passing. It is searched
from a mark taken *before* the sever, so a reconnect that beat the read is found rather than missed,
and it accepts `New` or `Resumed` because resumption is a CASE session establishment and a step
demanding a full handshake would fail a DUT doing the spec-preferred thing.

## An interaction over the TCP session, bound to that session (`TC-SC-8.5`)

`TC-SC-8.5` adds one step to `TC-SC-8.1`'s: an invoke over the session step 1 established. Three
things make that step's evidence say more than "an invoke happened".

**The step binds its evidence to the session, not to the transport.** `recordTcpSession` returns the
DUT's own tag for the session it matched (`@<fabric>:<node>•<id>`, which `(tcp)` follows) and the test
keeps it in a `TcpSessionRef`; `recordTcpInvoke` then builds every pattern around that literal tag. A
pattern that only asked for `(tcp)` would be satisfied by any TCP-backed session, which is the claim
the plan does *not* make.

**The command is `GeneralDiagnostics.TimeSnapshot`.** It carries a response of its own — the plan asks
for a command *response*, not a status — and changes nothing on the DUT, so a rerun does not depend on
what the previous run left behind.

**A TCP case is skipped whole on a controller that cannot establish a TCP session, not step by step.**
When the refusal came per step, the chip-tool leg skipped step 1 and then *failed* step 2 on `th has no
active commissioned node ref` — a failed run whose real cause is that the controller cannot establish
a TCP session at all. The collection-time gate on `transport: "tcp"` removes that ordering hazard.

Mutations that prove the step: pass a command id one higher (`TIME_SNAPSHOT_ID + 1`) and the log check
times out with the response check still passing; substitute a bogus session tag and it times out on the
invoke line. The controller-side response check (`TimeSnapshotResponse` carrying a `systemTimeMs`) is
what proves the response reached the TH.

`test/cert-framework/tc-sc-8-support.test.ts` covers the helpers hermetically — the session-tag
extraction, and each way `recordTcpInvoke`'s patterns can be satisfied by the wrong thing (another
session, another command, another endpoint, a response carrying more commands, no answer at all) —
so a regex regression surfaces without docker and without a chip binary.

Step 1's expected outcome here is the plan's "the session allows large payloads", which nothing the
*device* logs states: a TCP-backed session is large-payload-capable by construction, so this step's
device evidence is 8.1's. The two distinct witnesses live elsewhere — `TC-SC-8.2` asks the controller
what the session permits, and `TC-SC-8.6` observes a large payload actually crossing.

## The large-payload witness the earlier TCP cases lack (`TC-SC-8.6`)

`TC-SC-8.6` is the case that actually observes a large payload, and it is what `TC-SC-8.2`'s note
above defers to: step 2 reads every attribute of every cluster and requires the DUT's answer to be a
**single** `ReportData` too large for an MRP session. Against the matter.js all-clusters device that is
838 attributes in one report of 27432 payload bytes — twenty times the 1280-byte floor the check uses,
which is the IPv6 minimum MTU and so conservative, MRP's own budget being smaller (~1232 bytes). The
size on the line is the encoded message, without its framing, so the wire message is larger still.

Three things the check has to get right, each covered hermetically:

- **The read is identified by its own path, not by the search window.** The pattern requires
  `attributes: *.*.*` on the session, so a read of one attribute — which step 1 performs moments
  earlier, to exercise the session it established — cannot stand in for it.
- **The reports are counted, not merely found.** A device that chunked would still log a first report
  matching any "is there a report" pattern. The check takes every report on the read's own exchange
  between the request and a settled mark, and requires exactly one.
- **The size is read off the message, not assumed.** matter.js prints `size: <bytes>` on the message
  line, and anything at or below the floor — or a line stating no size at all — fails.

The first report is waited for, and only then is the buffer settled and the rest counted. Settling
alone bounds the follower's pump lag, not the device: a chunking device emits its remaining chunks
immediately after the first, so waiting for one report is what makes counting them trustworthy.

The evidence keeps only the first 300 characters of the matched line. matter.js renders a message's
whole payload as hex, so an unbounded `matched` would put ~55 000 characters of one report into the
evidence bundle.

## An interaction that could have gone either way, on the session that exists (`TC-SC-8.7`)

`TC-SC-8.7` asks for something the two cases before it do not: a **regularly sized** interaction, one
neither transport is required for, that nonetheless travels on the TCP session already established
rather than causing a new one. The controller is therefore asked for nothing special — an ordinary
invoke, no large payload — and the step's evidence is what distinguishes the case:

- **The request is one MRP could have carried.** `regularSizedRequestCheck` reads the size off the
  DUT's own `I/InvokeRequest` message line and requires it at or below what MRP may carry. That is a
  **different limit** from the one `TC-SC-8.6` requires its report to exceed, and the two are not
  interchangeable: 1280 is the IPv6 MTU, so above it nothing MRP-sized fits and it serves as 8.6's
  floor, while a request has to fit MRP's own budget — the UDP limit less Matter's header and MIC
  overhead — before this case may call it regularly sized. A payload only TCP could carry would prove
  the opposite of this case.
- **The answer came back on step 1's session**, through the same exchange-correlated check `TC-SC-8.5`
  uses.
- **No further session was established.** `noFurtherSessionCheck` scans the interaction's own span for
  a `CaseServer … New session with` or `… Resumed session with` — over *any* transport, since the
  failure this guards against is the controller opening an MRP session for a small interaction.

  What it adds is narrower than it looks, and worth stating exactly: the checks above are bound to
  step 1's own session tag, so an interaction that *travelled* on a second session would already fail
  them. This one covers the remaining case — a second session created alongside, whether or not this
  interaction used it — which is what the plan's "use whichever one is available" rules out.

  It keys on establishment rather than on the `Pairing request` that precedes it, and the difference
  matters twice: matter.js writes that line before it has read Sigma1, so an attempt the DUT went on to
  reject would read as a session it accepted, and an attempt inside the span whose session forms after
  it would be counted though its establishment falls outside the window this check bounds.

Nothing in the controller expresses "either transport is usable" as a request flag. `largeMessage`
expresses the opposite — TCP or fail — and `transportPreference` is a per-session preference, so an
invoke that sets neither is exactly the plan's "either is usable". The case's substance therefore
lives entirely in the three checks above.

## The group-messaging block, and what sending one actually needed (`TC-SC-5.3`)

`TC-SC-5.3` is the mirror of `TC-SC-6.1`: the same four setup steps on the legacy branch — an ACL entry admitting
the group, a key set, the GroupKeyMap binding, AddGroup — and then, where 6.1 reads that state back over
unicast, 5.3 sends a **groupcast** through it. The setup is one module (`tc-group-support.ts`) both
cases use, so the two cannot drift.

**The controller gained a group destination.** `cx.controllers.dut.group(id)` returns a `CertGroupApi`
with `defineKeySet` and an `invoke` that takes **no endpoint** — a group command's path names only the
cluster and command, and matter.js refuses a group invoke that names an endpoint. matter.js resolves
the group as a peer whose node id encodes it (`NodeId.fromGroupId`); chip-tool takes the same thing as
a destination id of `0xFFFF'FFFF'FFFF'0000 | groupId`.

Four things the plan does not say, each of which failed silently until found:

- **The sender needs the key too.** Writing the key set to the device is half of it; the controller
  encrypts the groupcast, so it must hold the key as well — which is what the plan's "DUT generates a
  random key" means in practice. `defineKeySet` does that, and `keySetWriteStep` takes a flag for it:
  provisioning also makes the controller join the group's multicast address, so a case that never sends
  a groupcast (TC-SC-6.1) does not take on that failure surface.
- **On the fabric the sender resolves.** The adapter's own `Fabric` handle is a *different object* for
  the same fabric index than the one `SessionManager.fabricFor` returns, and group state written on the
  adapter's copy is invisible to the sending path. The symptom is `No group key set found for groupId`
  from a controller that provably just provisioned one.
- **The ACL entry needs Manage, not Operate.** `Groups.AddGroup` is a Manage command. With Operate the
  message arrives, decrypts and dispatches — and does nothing, because a group message is
  unacknowledged and nothing reports the refusal. It reads exactly like a multicast that never arrived.
  `aclAdmitsGroupStep` therefore takes the privilege the case's own later steps need.
- **Both groups must be in the GroupKeyMap.** `AddGroup` answers `UNSUPPORTED_ACCESS` for a group the
  fabric's map does not name (Application Clusters § 1.3.7.1), so a case that adds group 2 *through*
  group 1 binds both in the GroupKeyMap step.

**What step 5 proves, and on which controller.** The plan asks for four things, and a **matter.js**
sender's log carries all four. The multicast address is not shape-matched: the DUT's membership line
names the group, the fabric and the address together, so the address is recomputed from that fabric id
and group id and compared byte for byte — which also establishes the destination is GroupID 1. The port
and address are read from the invoke's `dest:` field, which follows the group the message is for
(`•group#… group: 1 dest: [<address>]:5540`), and the session tag renders `•group#…`. That last
one is the sender saying which *kind* of session it used, not a read of the packet's own DSIZ field —
which is what makes it evidence for the claim rather than the claim itself, and the step's expected
outcome says so.

**chip-tool shows less, and says so.** Its log names the group it sent to (`Sending command to group
0x1`) and nothing about where the message went, so on that controller the address-and-port half is
recorded `unverified` with that reason rather than passing. The arrival evidence below runs on both.

The arrival is proved three ways, because the first is what makes the last mean anything: the TH does
not hold group 2 beforehand, the TH's own log shows it dispatching the AddGroup with the group and name
the message carried, and only then does a unicast `ViewGroup(2)` answer with them. The dispatch line is
also the step's synchronisation — an unacknowledged multicast orders nothing against the unicast read
that follows it, so without that wait the read races the device.

A group command's path is endpoint-wildcarded on the wire (`invokes: *.0x4.0x0`), so the dispatch is
identified by the endpoint it *reached*. Both implementations name the group the packet was sent to on
a receipt line, and then the dispatch: matter.js's inbound `InteractionServer Invoke « •group#… group: 1
invokes: *.0x4.0x0`, then its `ProtocolService Invoke «` line with endpoint, cluster, command and fields
on the same exchange (`⇵…`), which `expectGroupCommandArrival` requires; chip's `Received Groupcast
Message with GroupId 0x0001`, then `Processing group command for Endpoint=1 Cluster=0x0000_0004
Command=0x0000_0000`, tied by order alone since neither line names an exchange. The receipt line is the
receiver's own view of the destination, read off the packet. TC-BIND-2.3 relies on the same lines,
through the same helpers in `tc-support.ts`.

**A production change came with it.** The group invoke's diagnostic printed the address alone;
`GroupSession.destination` now renders `[<address>]:<port>` so the log says where a message actually
went.

**The TH's root decides the branch.** Plan step 3 names the DUT's root, but the CHIP YAML's verification text for
the same step says "If Groupcast cluster is enabled on the RootNode endpoint of the TH, skip to step 6", and step 6
sends JoinGroup to the TH. Step 1a therefore reads the TH's root `ServerList` after commissioning: without Groupcast
the legacy steps 3–5 run and 6–7 skip, with it 3–5 skip and 6–7 run (`notApplicableAtRun`, so the skips count as
plan conditions; `GroupcastBranch`, shared with TC-SC-6.1). matter.js's `all-clusters` TH and the cert-bins chip
app mount Groupcast on their root; only this project's own-built chip-local `nogroupcast` variant leaves it out. Step 6 invokes `Groupcast.JoinGroup` (group 1, endpoint 1, key set
1, no key: step 2 already wrote it) on the TH; step 7 sends `OnOff.Toggle` to group 1 and checks the DUT's log names
`ff05::fa` on port 5540 (matter.js `dest:`, chip-tool `[UDP:[ff05::fa]:5540]` on its `(G) Msg TX` line), the TH's
dispatch, and the OnOff state flipping. The plan's group ids (1 and 2) are kept; the YAML's 259/257 are its example
values.

**The controller's keys are declared on the case.** `certTest({ controllerGroups })` names each group the DUT
controller sends on, with its key set and an optional address policy, and the engine hands it to the DUT
controller as `ControllerAdapterOptions.groups`. It may be a function of the run setup: TC-SC-5.3 declares group 1
with `groupKeySet()` (the value step 2 writes), on `ianaAddr` for a TH with Groupcast and on the per-group address for
the `nogroupcast` variant, because a controller that needs its keys before it starts must know the branch before step 1a can read it.
Step 1a fails where the TH's root disagrees with that prediction. Every adapter validates the declaration when it is
built (`validateControllerGroups`: application group id, no key set 0, no duplicate group, one key per key set id,
policy 0/1, Unix-epoch start time), checks `defineKeySet` against it and refuses an undeclared group in `invoke`.
The in-process adapter applies the address policy on the sending fabric; chip-tool passes `--addressPolicy 0` to
`groupsettings add-group` for `ianaAddr` (without the flag it uses the per-group address).

**On the matterjs-server leg the key is in place before the server starts.** The WebSocket API has no command to
install a group key, so the adapter writes a certification-only `cert-context.json` into the server's
`--storage-path` before it spawns the server. The server reads it once at start, only with
`--disable-auto-subscription`, replaces the controller fabric's group state with it, and logs
`Loaded group key configuration from <path>: N key sets, M groups` (logger `GroupKeyConfig`) before its readiness
line. The start fails with `CertConfigError` at the refusal line (`Invalid group key configuration <path>: …`), at a
readiness line with no loaded line before it (a server build without the loader), or on other counts or another
path. Key sets never carry `groupKeyMulticastPolicy`, which the server refuses; the policy goes on the group map
entry. `defineKeySet` on this leg only checks and marks the group keyed; `invoke` refuses a group not keyed that way
(the other controllers fail without the key), then sends a `device_command` to the Group Node ID
(`NodeId.fromGroupId`) without `endpoint_id`, answered with `null`.

**Two server-leg traps seen live (server c8e3d07b).** The address policy from the file did not reach the send: with
`IanaAddr` declared, step 7 went to `ff35:40:fd00::100:1`. The server logs `Rotated NOC for fabric 1` after it applied
the file, so the policy set on the fabric object is most likely lost with that object (inferred). And against a
matterjs TH the server's group send fails with `UDP send timeout` unless `MATTER_MDNS_NETWORKINTERFACE` names the
interface: the session to that TH runs over TCP, so the UDP socket has seen no inbound message to learn its interface
from and falls back to a default one (inferred from `NodeJsUdpSocket.send`); a chip TH session over UDP does not hit it.

Step 5 reads the DUT's `Installing operational certificate … fabricId:` line from log offset 0. On the server leg
that is the server's own startup line (matter.js `Fabric`, debug), logged before the readiness line; the server's
`LineQueue` keeps every line and `follow()` replays from the first, so the adapter's log follower sees it.

## Operating a device, and observing the events it sends (`TC-SWTCH-3.2`)

**The client flags say which switches a controller handles, not what one switch is.** Step 0h applies the
conformance of MSR for a single switch device, `[MS & !AS]` (Application Clusters § 1.13.4), to the client flags,
and is not applicable here: every controller declares MSR and AS together, because it handles both kinds of switch.
Steps 0a-0g run as the plan states them, and the controllers pass them. Which kind of switch steps 4b-4f exercise
is the TH's: its momentary switch is an action switch (FeatureMap 0x3A, step 3b), so 4b and 4d are not applicable
whatever the client declares.

Three mechanics this TC needed, all reusable.

**An event subscription that does not ask for urgency sees almost nothing.** A publisher may hold
queued events until the subscription's maximum interval elapses, so a step that operates the device and
then waits a few seconds for the event sees one report and then silence — this TC's first run saw one
of four switch events, the rest arriving when the subscription closed. `SubscribeEventOptions.urgent`
asks for urgent paths (`isUrgent` on each `EventPathIB`, `--is-urgent` on chip-tool). It is off by
default because it is visible on the wire: chip's decode dump prints an `isUrgent = true` line inside
the `EventPathIB`, which breaks a log check that matches the subscribe envelope as adjacent lines
(`TC-IDM-6.4` does exactly that).

**Count events above a boundary, and take the boundary from the subscription, not from a read.** Events
an earlier step provoked can still be in flight when the next step starts, so a step that counts "the
events named X" counts the step before it too. Wait until the subscription has been quiet for a moment,
take the highest event number received, and count only above it — and fail the step if it never goes
quiet, since then the boundary separates nothing. Do not take the boundary from `readEvents`: chip-tool
folds a subscription report that arrives while a read is in flight into that read's reply, so the
step's own first event lands *below* a boundary read this way. That was observed in a captured run —
the read returned event numbers 4..8 where the subscription had delivered 4..7, and the step then
counted three of its four events.

**A backchannel command returning does not mean the device has acted.** The matter.js test device
awaits the state change before answering; a chip app reads the command from its named pipe on its own
thread and posts it to its event loop, so a read taken immediately afterwards can still see the old
state. A step that operates a device and then reads should poll to a deadline rather than assert once.

Beware also that a device's own idea of "idle" differs: `simulateSwitchIdle` resets the switch state on
the matter.js device but only moves the position on a chip app, so a step that presses needs its own
wait for the previous press cycle to close, not just the command.

## The bridge block, and what "the DUT contains the device" can rest on (`TC-BR-4`)

The first case whose claims are about the **controller's own state** rather than about what the TH
answers. Its section 1 asks whether the DUT gathered the bridge's endpoints, section 3 whether it
followed a rename, an added endpoint and a removed one. A read cannot answer any of that: it reports
what the bridge exposes now, so it passes whether or not the controller ever noticed.

`CertNodeApi` therefore gained `clientEndpoints()` and `clientAttribute()`, which report what the
controller holds without issuing an interaction — the matter.js adapter walks the `ClientNode`'s
endpoint tree and its behaviors' state, the matterjs-server adapter reads the server's node data (`get_node`,
kept current by the subscription the case's `sustained-subscription` declaration switches on at commissioning).
chip-tool keeps nothing between commands, so it refuses both,
and its overlay answers 0 for `MCORE.BRIDGECLIENT` and every `MCORE.DEVLIST.*` flag: **the whole case
is not applicable on a chip-tool controller**, which is the honest declaration, not a gap. The device
file answers 1 for the `DEVLIST` flags because it describes a device, so the overlay has to override
them rather than only add to them.

Each step still makes both claims where it can — the read says the TH answered, the held value says
the DUT took the answer in — because only the second can fail once a subscription is delivering.

**The DUT notices through the node-level subscription, which this suite deliberately leaves on** (see
"Subscription policy" above). A step that changes something at the TH waits for the controller's own
value to change rather than sleeping: `until()` polls `clientAttribute`/`clientEndpoints` against a
monotonic deadline.

### chip's `bridge-app` is driven by keystrokes, and drops the ones that arrive together

Its named pipe answers exactly one unrelated command and calls `VerifyOrDie` on any other name, so a
forwarded command does not no-op there — it aborts the TH. The simulation commands are single
characters on standard input instead (`c` toggle, `t` warm, `b` rename, `2` add, `4` remove), which
`ChipLocalDevice`/`ChipDockerDevice` now deliver, gated per app exactly as the pipe is.

**One character per poll interval, or the app loses the rest.** The app polls with
`ioctl(FIONREAD)` and reads with `getchar`: FIONREAD reports what the kernel holds while `getchar`
drains all of it into stdio's own buffer, so of several characters written together the app acts on
the first and never polls for the others again. Measured against the real binary: three toggles
written back to back produced one. `StdinPacer` serializes the writes and leaves 250ms between them.

A container's standard input also closes as soon as the first attached client detaches (Docker's
`StdinOnce`), and every later command then has nothing to arrive on — so a subject we write to for
its whole life is created with `stdinOnce: false`.

### The case runs on the matterjs flavor only, until chip's bridge-app is fixed

`chip-bridge-app` cannot encode `PowerSource.GeneratedCommandList` (0x2F/0xFFF8) on the composed
endpoint: its read handler fails with `TLVWriter.cpp:697: CHIP Error 0x00000024: Invalid TLV tag` and
moves to `AwaitingDestruction` **in the middle of a chunked report**, having already told the
controller more chunks are coming. The controller's wildcard bootstrap read is then orphaned — the
session stays healthy and later reads succeed, but that read never completes, so no node-level
subscription is ever established and every "the DUT took the value in" claim in this case fails on
what the controller never learned. Reported upstream as
<https://github.com/project-chip/connectedhomeip/issues/73561>, unfixed.

So `certTest("TC-BR-4")` declares `flavors: ["matterjs"]`. This is the one place in the suite where
the flavor policy above ("at least one chip flavor passing is the actual certification claim") is
knowingly unmet: the case currently proves the controller against `BridgeTestInstance` only, and is
not a certification claim until the chip flavors are restored. Restoring them is a one-line change
once the upstream defect lands — nothing else in the case is flavor-specific.

### The plan's endpoint list does not match the app the plan names

The plan puts five lights at 3 and 10-13 and a power source at 9. `bridge-app` puts its lights at 3
and 9-12 (one, plus the four the Actions plan uses), its power source **on the composed endpoint 6
itself** — declared as both a bridged node and a power source — and nothing at 13 until step 3c adds
it. This case follows the app.

`BridgeTestInstance` mirrors that layout for the matterjs flavor, and takes the same commands through
the backchannel. Note that an aggregator uses the full-family pattern (Matter Core § 9.2.3), so its
own `PartsList` names every descendant including the composed device's sensors; the composed
endpoint's own list is what says which sensors belong to it.

**A `chip-bridge-app` built with the default dynamic-endpoint table cannot run this case.** The app's
own configuration asks for 16 (`bridge-common`'s `CHIPProjectAppConfig.h`); a build that does not pick
that up stops after four bridged devices with `Failed to add dynamic endpoint: No endpoints
available!`, and step 1a fails naming the endpoints the TH answered for. That is the TH being the
wrong device, not the case being wrong.

## When the DUT must start the signaling (`TC-WEBRTCR-2.1`)

The first case whose peer invokes commands *on the controller*. A WebRTC provider answers a
solicitation by invoking `Offer` back on the requestor cluster, so a controller that hosts no such
cluster gives the command nowhere to land and the case cannot run at all. Several things follow, and
none of them is visible from the plan document:

- **The controller has to be a node with an endpoint.** `ControllerAdapterOptions.webRtcRequestor`
  adds a camera-controller endpoint to the in-process controller. matterjs-server hosts one in every
  build that supports WebRTC; its adapter reads the endpoint number from the server's `camera-controller ready endpoint#:` log
  line, because the WebSocket API does not report it. chip-tool's adapter refuses the option, since a
  commissioner process is not a node, so the cases skip there as a controller gap.
- **Every leg needs `MATTER_CERT_CAMERA_APP_PATH`.** Without it a case skips before the controller-gap
  check and writes no evidence, so a chip-tool leg without the path skips for the missing app, not
  for the gap. The matterjs-server leg runs the cases only where its CI sets the path: matterjs-server's
  `cert-controller.yml` sets it on the `chip-local` leg, not on the `matterjs` leg.
- **On the matterjs-server leg, refusals and held sessions come from the server's debug log.** The
  refused, registered and removed patterns (`matter-server-webrtc.ts`) all match lines captured in
  live server-leg runs.
- **The provider's Offer can arrive before a registration made after the solicitation's response.**
  chip's camera app sends its `Offer` from its local-SDP callback, which it schedules apart from its
  response, so the Offer can arrive before the response is processed, and a session registered on the
  response is refused — a failure that looks exactly like the defect the case hunts. The in-process
  adapter's `WebRtcRequestorApi.solicitOffer`/`provideOffer` keep a
  `WebRtcTransportRequestorServer.holdUnknownSignals` hold for the provider while they send the
  request and register the session. The provider's signaling for an id the requestor does not track
  waits until that session is registered, the hold is disposed, or 5 seconds have passed.
  matterjs-server takes the same hold itself before it sends `SolicitOffer` or `ProvideOffer`, so its
  adapter adds none. A controller that registers only after the response, without a hold, can fail
  this case.
- **A refusal is only evidence once something comparable was accepted.** The requestor refuses
  signaling for every id it does not track, so "it answered `NOT_FOUND`" is satisfied by an
  implementation that looked at nothing. Tracking the session the provider allocated is necessary but
  not sufficient: the case also
  solicits a second session once the injected fault is spent — it is armed for one call — and
  requires *that* Offer to be accepted. Only the pair separates "refuses by session id" from
  "refuses everything".
- **A python-wrapped case names its own TH_SERVER variable.** `MATTER_CERT_TH_SERVER_APP_PATH` is
  the CASE cases' all-clusters build; the WebRTC cases read `MATTER_CERT_CAMERA_APP_PATH` instead.
  Sharing one variable would hand a case the wrong app rather than letting it skip.
- **Judge the refusal from the controller, not from the peer's log.** chip's provider logs the status
  it received and never the session id, so its `NOT_FOUND` line cannot say which id was refused. The
  controller's own record can, and does (`WebRtcRequestorApi.signals()`). A prompt handler cannot read
  the script's log while it runs, either: the loop reading that output is suspended for as long as the
  handler is, so its line array is frozen and polling it waits forever.
- **`webrtc establish-session` in a plan's prompt is two commands, not one.** chip's
  camera-controller expands it to `VideoStreamAllocate` on the provider's
  `CameraAvStreamManagement`, then `SolicitOffer` on its `WebRtcTransportProvider` — a case driving
  the DUT by hand has to send both, in that order, and pass the allocated video stream id on.

Two more things the first live run settled, neither of which is visible from the plan or the script:

- **Every WebRTC signaling command carries the specification's Large Message quality, so the
  controller needs a TCP client.** matter.js requires a TCP session for such a command
  (`ClientInteraction`'s `requiredTransport`) and its own server refuses one arriving on an MRP
  session with `InvalidTransportType`, which is what the specification's "Large Message Quality"
  section states. An adapter with no TCP interface lets the solicitation stall and then fail as
  `Peer has been unreachable for 15s` — a message that names neither the transport nor the command.
  `webRtcRequestor` therefore implies TCP: the in-process adapter turns it on with the requestor,
  matterjs-server runs its node with TCP on and picks it for these commands itself, and a case does
  not also ask for `transport: "tcp"`.
- **On macOS the harness container advertises on the Docker bridge, not on the LAN interface.** The
  usual `MATTER_MDNS_NETWORKINTERFACE=en0` pins the controller to an interface the container's
  records never reach, and the case fails in commissioning with nothing discovered. Name the bridge
  the container's records arrive on (`bridge100` here; `dns-sd -B _matterc._udp local.` prints the
  interface index, and `python3 -c "import socket;print(socket.if_indextoname(N))"` names it).

The rest of the block (`TC-WEBRTCR-2.2` … `2.7`) shares all of that through
`tc-webrtcr-support.ts`: `certCameraCase()` owns the adapter, the recorder, the commissioning prompt
and the teardown, and a case supplies its commissioning shape and a step per prompt it answers. Four more things
those cases settled:

- **Where the plan says `webrtc establish-session` without `--offer-type`, the DUT offers rather than
  solicits.** `ProvideOffer` takes an SDP, and the provider only checks that it carries the
  session-level lines plus the ICE and DTLS attributes (`ValidateSdpFields` in chip's
  `webrtc-provider-manager.cpp`). A static offer describing a connection nobody builds is therefore
  enough for every case that ends in a refusal — the provider answers it, which is what those cases
  put to the DUT.
- **A provider sends its own ICE candidates only after the requestor has sent some.** chip's provider
  moves to `SendingICECandidates` when it handles `ProvideICECandidates`, so a case about incoming
  `ICECandidates` has to send one first.
- **A constraint violation never reaches the cluster.** Schema validation answers `ConstraintError`
  for a command field that breaks its own constraint before the behavior runs, so the requestor's
  `refused` event never fires for it and no refusal reaches `signals()`. `TC-WEBRTCR-2.7` reads that
  refusal from the controller's own log instead — take the mark with `markSettled()`, not `mark()`: a
  line already in the pump can otherwise sit at an index the mark does not exclude, and satisfy the
  check without the fault ever firing.
- **`2.3`, `2.4` and `2.5` need the controller to be a real WebRTC endpoint**, because each asks the
  provider to report `PeerConnection State: Connected`. `webrtc-peer.ts` is that endpoint, over
  `node-datachannel` — a dependency of this package alone, since the WebRTC media plane belongs to the
  application driving matter.js, not to the library. Three things that flow had to settle:
  - An offer needs something to negotiate: a peer connection with no data channel and no track cannot
    describe itself at all (`No DataChannel or Track to negotiate`).
  - The connection lives in a **child process**, and that is not incidental. `node-datachannel` keeps a
    process alive once a connection has run, and its only release is a process-wide `cleanup()` that
    kills a process still doing work. The certification specs share one process and report at the end
    of it, so in-process there is no safe option: without `cleanup()` the run never exits (`did not
    exit cleanly`, exit 101), and with it — from a test hook or from the harness shutdown alike — the
    process dies before the runner reports and a whole leg's summary goes with it. Both were observed
    in CI with every case passing. A child process holds one connection and nothing else.
  - chip's camera answers `a=setup:actpass`. RFC 8842 § 5.3 sends the answerer to RFC 4145 § 4.1,
    whose table leaves it `active` or `passive` and never `actpass`. libdatachannel refuses such an
    answer, so `WebRtcPeer.accept` settles the role and the case records that it did, rather than
    certifying a connection built on an answer the harness altered. Reported upstream as
    [connectedhomeip#74310](https://github.com/project-chip/connectedhomeip/issues/74310); both the
    substitution and the check that records it go when the camera app answers with a settled role.
  - Ending a session is two things: `EndSession` tells the provider, and the requestor stops reporting
    the session. `WebRtcRequestorApi.endSession` resolves only once both happened. The cluster drops a
    session by itself only when the *peer* ends it (chip's camera answers `EndSession` by cleaning up
    its own side and sends no `End` back), so a controller that skips the second half keeps a session
    it ended in `CurrentSessions`. The in-process adapter removes the session itself; matterjs-server
    removes it while it handles the `EndSession` the adapter sends through `device_command`, and the
    adapter waits for the requestor's removal line in the server's log. Read `TC-WEBRTCR-2.5`'s last
    read for what it is: it states the controller stopped reporting the session, not that the
    cluster decided to.

A prompt-driven script's multi-line prompt is one more trap of its own: each line arrives separately,
so a `PromptHandler` pattern that matches a hint line inside the prompt writes a second answer, which
the *next* `input()` consumes. Match the prompt's first line only.

## The BDX block, where the DUT is asked to send a file (`TC-BDX-1.4`, `TC-BDX-2.1`)

The BDX plans give their DUT the **sender** role, which in Matter means an OTA provider: nothing else
in the protocol hands a file to a peer. So these cases invert nothing — the DUT is still the
controller — but the controller has to become a provider, which no other case asks of it.

**`CertNodeApi.serveOtaUpdate()` is the whole capability, and it is one call for a reason.** It reads
the vendor, product and software version the controller *already holds* for the node, builds an image
one version newer, stages it, adds an OTA provider endpoint to the controller's own `ServerNode`,
announces itself through `SoftwareUpdateManager.forceUpdate()`, and resolves only once the BDX
transfer the node opens in response has completed. Splitting it would put a race between the stages:
the transfer can finish before a separate "now wait for it" call is made.

Three things in it are load-bearing:

- **The identity comes from held client state, not from a read.** `SoftwareUpdateManager` validates a
  `QueryImage`'s claimed vendor/product/version against what the controller holds
  (`#matchingBasicInformation`), so an image staged from a fresh read could be applicable to what the node
  says and inapplicable to what the controller believes. The answer to that is `NotAvailable`, with
  nothing in any log to point at.
- **It rejects rather than reporting a partial result.** A node that never queried, one answered
  `NotAvailable`, and one whose transfer stalled all reach the budget and throw. That is the failure
  these cases exist to catch, so there is no shape of success it can return without a transfer.
- **The adapter's environment needs a `MockFilesystem`.** `MockStorageService` covers KV storage only;
  `openBlobStorage` still resolves a driver through the `Filesystem` service, which otherwise reaches
  the developer's own `~/.matter`. The symptom is not a stray file but a crashed behavior —
  `No blob storage driver registered for "dir"` — because a real `driver.json` there names a driver
  the in-memory service does not have.

**matter.js's OTA requestor waits a random 1–600 s before querying an announced provider, and chip's
does not.** Matter Core § 11.20.3.6.1 asks for that window so a fabric's nodes do not all query at
once; chip's `DefaultOTARequestorDriver` leaves it at `mOtaStartDelaySec`, which its Linux app
defaults to zero. A cert run cannot wait out ten minutes, so
`OtaSoftwareUpdateRequestorServer.State.announcedUpdateQueryDelay` names a fixed wait and
`OtaRequestorTestInstance` sets it to 250 ms — the harness subject only, not the library default,
which still draws the window. The specification states a preference rather than a requirement here.
Without that the precondition step times out having done everything right.

**The negotiated transfer is receiver-driven, so there are no `BlockAck` messages at all.** The
requestor proposes `receiverDrive` alone (`OtaSoftwareUpdateRequestorServer.#handleBdxDownload`), and
under it the receiver's `BlockQuery` for the next block is what acknowledges the last one. Both plans'
step text says "TH sends a BlockAck message back to DUT", which describes the sender-drive form of the
same exchange; TC-BDX-2.1 step 1 records the `BlockQuery` and says so in the check's own detail rather
than asserting a message the negotiated mode never produces.

**Neither side names a definite length, and the plans' rules are conditional on one.** A receiver's
`ReceiveInit` carries no `maxLength` (`bdxSessionInitiator.buildInitMessage` only sets it for a
sender), and matter.js's `ReceiveAccept` then derives its own Length from that proposal rather than
from the file it is about to send — so the accept carries none either, and its Range Control's
definite-length bit is clear. TC-BDX-1.4's Length check is written the way the plan writes it ("if
this field is present, **and** the Initiator indicated a definite length"), so it passes on the
consistency rather than on a comparison it cannot make. Whether a sender ought to announce the size it
knows is a question for the library, not for the case.

**The evidence is the wire, not a rendering of it.** For TC-BDX-1.4 the accept's four mandatory fields
are checked against the bytes the TH's own log prints for the message it received
(`receiveAcceptPayload` builds them from what the DUT reports having granted), and the proposal
likewise against the `ReceiveInit`'s payload prefix. That is what makes "exactly one mode shall be
chosen" a real check: a transfer control naming two modes is a different byte. chip's TH gets the
structured `[ATM]` decode instead, whose values are computed from the same record.

**chip's BDX receiver logs a `BlockEOF` and nothing for a `Block`.** `TransferSession::HandleBlock`
records the block and returns; `HandleBlockEOF` beside it calls `LogMessage`, and so do the
`ReceiveInit`, `ReceiveAccept` and `BlockAckEOF` paths (`BdxMessages.cpp`). So on a chip leg
TC-BDX-2.1's steps 1 and 2 carry a device-log check that is `unverified` with an `accepted` reason
naming that source, while step 3 and the whole of TC-BDX-1.4 are fully evidenced. Do not reach for
`flavors: ["matterjs"]` there: the response checks are the DUT's own account and run on every leg, and
a step restricted to one flavor would drop them too. Every chip pattern in this block is derived from
`connectedhomeip`'s source rather than from a run — `ChipLogAutomation` prints under the module short
name `ATM`, `%X` renders a byte without padding (`0x0`, not `0x00`), and `ChipLogFormatX64` is sixteen
zero-padded uppercase digits — so a chip leg is what would confirm them.

**One transfer, read by every step.** Both cases run their transfer in a precondition step `0` and
hand the later steps the TH log cursor taken before it, because the whole exchange is over by the time
step 1 runs. Step 0 also waits for the TH's own last line of the transfer (`BlockAckEOF`), which is
what lets the numbered steps scan the buffer instead of waiting on it — a scan of a log that is still
arriving is the mistake that rule exists to prevent. A step taking its own `mark()` would search a
window every line it wants is already behind.

**`npm run --workspace support/chip-testing test-cert -- --spec "…"` runs the whole cert suite.** The
`test-cert` script already carries `--spec=test/cert/**/*.test.ts`, and a second `--spec` adds to it
rather than replacing it. To iterate on one case use the direct form with the shutdown timeout set by
hand:

```bash
MATTER_TEST_SHUTDOWN_TIMEOUT_MS=15000 MATTER_MDNS_NETWORKINTERFACE=en0 \
    npx matter-test esm -p support/chip-testing --spec "./test/cert/TC-BDX-*.test.ts"
```

## Revocation is something the controller has to be told (`TC-DA-1.9`)

The case commissions seven devices, six of which present a DAC or PAI the test PKI has revoked, and
the DUT has to refuse exactly those six. Three things about it are not obvious.

**The revocation information reaches the controller from the case, not from the DCL.** A commissioner
normally reads revocation distribution points from the ledger and downloads the CRL behind one. The
PKI this case uses is published in neither ledger — `/dcl/pki/revocation-points/<akid>` answers
`{"code":5,"message":"not found"}` on both `on.dcl.csa-iot.org` and `on.test-net.dcl.csa-iot.org` for
every issuer in the set. The test plan allows for exactly this: its setup says revocation information
may be "generated out of band and made available to the DUT". So the case reads the revocation set out
of the container and installs it through `ControllerAdapter.attestation`.

**The set is declared before the controller is built.** Every vector names the same file,
`revocation-sets/revocation-set.json`, so a run has one set. The case reads it before it builds the DUT and passes
its text as `ControllerAdapterOptions.revocationSet` (which needs `attestation: true`), the way `groups` declares a
group key. Every adapter reads the declaration when it is built (`declaredRevocationSet`,
`controller-revocation.ts`) and refuses an unreadable one; `installRevocations` refuses a set the case did not
declare (compared as read, so layout does not matter). The in-process adapter installs the set then. The
matterjs-server adapter has handed it to the server before the server started, so its `installRevocations` only
checks.

**On the matterjs-server leg the set is in place before the server starts.** The adapter writes the declared text to
`<storage>/revocation-sets/revocation-set.json` and starts the server with `--revocation-sets-dir` naming that
directory. The server (matterjs-server `loadRevocationSets`, checked at 749d9938) reads every top-level `*.json` there before
its web server starts and installs each set as a whole. It goes on starting after a file or directory it cannot use:
ERROR `Skipped revocation set <name>: …`, `Revocation sets directory <dir> does not exist…` or `Cannot read
revocation sets directory <dir>: …`, then WARN `No revocation sets installed from <dir>` where nothing was installed.
Only after an install does it log the NOTICE `Loaded revocation sets from <dir>: <F> files, <N> entries`. So the
start fails with `CertConfigError` at an ERROR or FATAL line about a revocation set, at a readiness line with no
NOTICE before it, or on another directory, a file count other than 1 or an entry count other than what
`DclCertificateService.parseRevocationSet` reads from the written text. A server build without the option exits on
the unknown flag. The NOTICE pattern is `REVOCATION_SETS_LOADED_LINE` in `matter-server-revocation.ts`. A refusal reaches the case as
`MatterServerCommissioningError` (reason `attestation-rejected`, error code 1) whose message carries the server's
`Commission failed: Device attestation refused: <Type>: <message>` text, findings joined by `; `, so the case finds `CertificateRevoked`
in it as it does in-process.

**A controller only judges attestation when asked, and asking changes two things.**
`createControllerAdapter("dut", { attestation: true })` gives it a certificate service seeded with the
chip test roots, constructed `offline` so it reaches no network — without that the service fetches
every production PAA from the live DCL while it starts, which both trusts more than the case says and
makes the case depend on ledger reachability. It also changes the commissioning policy: a cert
controller's `onAttestationFailure` accepts everything, because a cert device presents test
certificates and refusing those would stop every other case from running. A controller built to judge
refuses an error-level finding instead, and names the findings in the refusal, so a case can require
the refusal it asked about rather than any refusal at all — a controller that never found the device
refuses too.

A judging controller will not commission a matter.js test device at all: that device generates its own
PAA at runtime, which is in no trust store, so attestation fails with `PaaNotTrusted` before revocation
is ever considered. The TH for a case like this has to be a chip app presenting the chip test PKI.

The service lives in a root environment of its own rather than the shared default, so one controller
judging attestation does not change what any other controller in the run sees. A related landmine:
`DclBehavior.certificateService` resolves through `env.root`, which walks past the adapter's
environment to the shared default, so a case that ever touches it would create a second, differently
configured service and register it globally. Nothing in the harness does today.

**A serial number reads differently on the two sides.** A certificate states its serial as the content
octets of a DER INTEGER, which carry a leading zero whenever the top bit is set; a revocation set
states the number. `00E1234567` and `E1234567` are the same serial. Both sides are compared by their
significant bytes — see `canonicalSerial` in `DclCertificateService`. Every serial in chip's own test
set has a leading byte below `0x80`, so a fixture drawn from it will not show this.

**A refusal alone proves nothing.** Six vectors expect refusal and one expects success; without the
seventh, a controller that refused everything would score a full pass. The case also requires each
refusal to name `CertificateRevoked`, and fails the vector where a refusal came from anything else —
a timeout or a missing device answers `"N"` too, which is exactly what the script wanted to hear.

Also worth knowing: the script states the pairing code and the revocation set path on separate lines
of one prompt, and a handler answers on the line it matched. `statedInPrompt` (in `tc-support.ts`)
reads the earlier lines back out of what the script has printed, because a handler cannot wait for
more output — the loop reading it is suspended for the handler's whole duration.

## Refusal vectors, and proving the TH presented them (`TC-DA-1.4`)

`TC-DA-1.4` restarts the TH once per vector of the plan's table, as `TC-DA-1.8` does, and requires the DUT to
refuse each one. Three things are not obvious.

**chip's DAC provider falls back silently to its default certificates.** When it cannot open or parse the vector
file, it logs `Error opening json file` or `Error parsing json file` and keeps the development DAC, PAI and CD.
`ResolveDeviceAttestationCredentialsProvider` runs before `Server::Init`, so that line comes before
`Server initialization complete`. The case checks the lines between the restart and that ready line. A refusal
also proves nothing on its own, because a refusal is what the case expects. So every vector names the attestation
check the refusal must carry, and the case matches it in the `Device attestation refused: <Type>: …` text that both
matter.js controllers put in the error. The default certificates commission at product id 32768. At product id 177
the DUT refuses them as `CertificationDeclarationFieldMismatch`, which no product id 177 vector expects. A timeout,
a commissioning that fails before attestation, and a refusal for another check all count as not refused.

**One vector cannot reach the DUT's judgement.** `struct_dac_sig_curve_secp256k1` carries a secp256k1 DAC key.
chip's provider loads the key as a P-256 key pair to sign the AttestationResponse. `EC_POINT_oct2point` refuses
that point, so the TH answers the AttestationRequest with an error
(`OpCreds: Failed AttestationRequest request`). The DUT asks for the DAC and PAI before that request and judges
them only after it, so it never receives attestation information to judge. The case accepts that line from the TH
with a failed commissioning for this vector only.

**Step 4, "Commissionee is not yet certified", is the TH's default CD.** That CD has certification_type 0
(development and test). A cert controller accepts test certificates, or no vector could be judged on its own
defect, so it commissions this TH. It reports the CD through its attestation policy callback as the
`CertificationTypeTest` finding. The step reads that finding from the DUT's log as the indication "within its error
handling APIs" that the plan asks for.

The plan's table does not list every vector of the directory. CHIP generates the table with
`gen_commissioner_dut_test_plan_table.py`, which skips five on purpose: `struct_cd_cert_id_mismatch`,
`struct_cd_device_type_id_mismatch`, `struct_cd_version_number_wrong`, `struct_cd_security_level_wrong` and
`struct_cd_security_info_wrong`. The first two need DCL compliance data. For the other three, § 6.3.1 says
commissioners do not interpret or ignore the field. A commissioner accepts all five. Six more are newer than the
plan's table: `struct_cd_official_cd`, `struct_cd_provisional_cd` and the four `struct_{dac,pai}_fuzzed_*`
vectors. The case runs the plan's table only.

## The SU block, where the DUT is the OTA provider (`TC-SU-3.1`–`TC-SU-3.4`)

The Software Update plans give their 3.x cases a provider DUT, which here is the controller — the
same topology TC-BDX-1.4 and TC-BDX-2.1 use, and the same `serveOtaTransfer` precondition drives it.
What the SU cases need beyond the BDX ones is the **provider's own account of what it answered**.

**A provider's answer is not observable from outside it.** The requestor's log states what it
received, and neither requestor this suite runs as the TH renders the update token's length or the
image URI's exact text. `CertNodeApi.serveOtaUpdate()` therefore reports `exchanges`: every
`QueryImage`, `ApplyUpdateRequest` and `NotifyUpdateApplied` the controller's provider answered
during that update, with the fields of both sides. The requestor's log is what corroborates that the
answer reached it — chip's `DefaultOTARequestor` prints the whole response field by field under
`[SWU]`, matter.js's requestor prints none of it and its own account is the download it then ran.

The record comes from `CertOtaProviderServer` (`InProcessControllerAdapter.ts`), a subclass whose
overrides call `super` and record: every answer is the provider matter.js ships, not one shaped for
a case. The record is cleared before each announcement rather than filtered afterwards, so a case
serving two updates reads each one's own.

**`announceOtaProvider()` is how a case reaches a provider with nothing to offer.** It stages no
image, announces the controller to the node and resolves once the node's `QueryImage` has been
answered. TC-SU-3.2 step 2 needs exactly that — "there should not be any new software update
available" — and it runs **before** the staging precondition, because a staged image cannot be
un-staged. It announces `UpdateAvailable` rather than `SimpleAnnouncement`, which is what makes matter.js's
requestor query at once (`OtaSoftwareUpdateRequestorServer` schedules on any reason but
`SimpleAnnouncement`). chip's `DefaultOTARequestorDriver` treats the two alike and queries immediately
either way, because its Linux app leaves `mOtaStartDelaySec` at zero.

**A case may pass its app arguments, per role.** `certTest`'s `appArgs` is a role → arguments map
threaded to the chip binary's command line and to a matter.js subject's `TestInstanceConfig.appArgs`.
TC-SU-3.4 needs it: chip's `ota-requestor-app` ends the update at the download unless started with
`--autoApplyImage`, so the `ApplyUpdateRequest` that case is about would never be sent. `serveOtaTransfer`
takes an `expectApply` override for the same reason — its flavor default assumes the flag is absent.
The evidence bundle records each role's arguments (`run.devices[].appArgs`), which is what lets a
reader tell a flag that took effect from one that meant nothing on the flavor that ran.

**A plan step about an answer the provider reaches only in a state the harness cannot arrange is
driven, not skipped.** `CertNodeApi.scriptOtaProvider({ queryImage, applyUpdate })` queues answers the
provider gives in place of its own, one per command, falling back to its real answer once a queue is
spent. That is how TC-SU-3.2 step 5 gets a `Busy` with a `DelayedActionTime`, TC-SU-3.4 steps 2 and 3
an `AwaitNextAction` and a `Discontinue`, and TC-SU-3.3 steps 2 and 3 a `UserConsentNeeded`. A
scripted *status*, and a scripted `AwaitNextAction`, is answered without asking `super` at all: its
answer is a side effect as much as a value — it stages an in-progress entry, registers the peer for
BDX, closes that registration on the way to an apply — and writing a status over the top afterwards
would leave the provider expecting a transfer the requestor was just told not to start.

Two scripted answers do overlay the provider's real one, because the step is about a field rather than
about the answer: `UserConsentNeeded` on a `QueryImageResponse`, and `DelayedActionTime` on an
`ApplyUpdateResponse` the provider already answered `Proceed` (TC-SU-2.5 step 2, where the plan asks a
requestor to defer an apply it was allowed). The provider has no path of its own to a deferred
`Proceed`, and bypassing it would allow an apply it does not know it allowed. The overlay is not
written over a `Discontinue`: naming a time for something that is not going to happen says nothing.

**A scripted `UpdateAvailable` offers an image the provider does not hold.** The harness fills the
mandatory fields for a conformant offer unless the script names `softwareVersion` or `imageUri`, and a
node that starts the transfer is refused. TC-SU-2.2 steps 6 and 7 offer the DUT's own version and an
invalid URI this way. Two consequences for a case whose TH is the controller's provider:

- An image an earlier step staged stays in the catalog, so the provider's own answer offers it again.
  Every query a step's window can see needs a scripted answer; TC-SU-2.2 scripts the answer each step
  is about and one more for a conformant retry.
- That a requestor did *not* start a transfer is read from its own `StateTransition` events
  (`requestorStateChanges` in `tc-su-support.ts`). Starting one enters `Downloading`, whatever becomes
  of the transfer after, and a transition whose state cannot be read fails the check rather than
  passing it.

**The provider is one endpoint serving every node, so everything it holds is keyed by peer.** Its
record of what it answered and its queue of scripted answers both live in a `Map` keyed on the
`PeerAddress` the command arrived from, and `OtaExchangeRecording` waits only for its own peer's
query. Without that, a second requestor's periodic query settles another node's wait, consumes the
answer scripted for it, and lands in its evidence — and every SU case whose plan names more than one
device is one step away from that.

**The delay is the TH's to wait out, not the DUT's to be judged on.** In every one of those steps the
DUT is the provider and the claim is about the fields it sent; the minutes that follow are the
requestor's own. So the wait is shortened where it can be: `OtaRequestorTestInstance` lowers
`minimumQueryInterval` and `minimumApplyDelay` — the requestor's two-minute floors, overridable in the
library for exactly this and never lowered by a product — when `MATTER_CERT_OTA_FAST_RETRY` is set,
and the case then scripts a one-second `DelayedActionTime` and says so in the check's own detail.
chip's requestor floors the same waits at compile time, so there the step costs the plan's three
minutes and carries `longRunning`, which skips it unless `MATTER_CERT_LONG_RUNNING` is set. The daily
schedule sets it; a push does not.

What a shortened run gives up is stated rather than hidden, and it takes two checks to state it. A
single check whose verdict changed with an environment variable could not fail at all, which is how a
dropped field once stopped being a defect. So `delayedActionTimeCheck` asks only whether the DUT
echoed the value the case scripted — a pass or a fail on every run — and `planDelayCoverageCheck`
separately records whether that value was the plan's three minutes, reporting `unverified` with an
`accepted` reason where it was not. Every other claim in those steps — the status answered, the second
command, the download that followed — holds either way. `RunRecord.longRunningSkips` counts what a run left out, so a
bundle without it covers the plan and one with it covers the plan minus what its reasons name.

**A subject driven more than once has to leave nothing behind.** `CertOtaRequestorServer.applyUpdate`
deletes the file it verified. A real device reboots into the new image; this one does not, and a
downloaded file that outlives its update short-circuits every later query — the requestor applies what
it already holds instead of asking the provider — so without the delete a case could drive exactly one
update. The same subject declares `canConsent`, since it implements `requestUserConsent`; without the
declaration it sends no `RequestorCanConsent` and refuses any update whose provider asks for consent.

**What the DUT genuinely cannot do is still declared.** `MCORE.OTA.HTTPS` is `0`:
`SoftwareUpdateManager` serves from its own catalog over BDX and answers no https URI. Steps the
*harness* cannot stage — failing a transfer part way, resuming one — carry `notApplicable`, because
the capability is the harness's to lack rather than the DUT's.

**The image URI is checked against the controller's own node id**, which `OtaBdxTransfer.providerNodeId`
reports in the form `commission()` answers with. Reading the id out of the URI and then checking the
URI against it would be checking the URI against itself. A node id appears in three renderings across
this block — decimal on the API, sixteen uppercase hex in a BDX URI and in chip's log, decimal again
in matter.js's — and the API carries one of them; `bdxImageUriFindings` and `announcementLines` render
the others where they are needed.

**`OtaExchangeRecording` owns the record's lifetime, and that is the load-bearing decision.** The
provider's record is behavior state that keeps growing, so a call handing it back directly would give
a case an array the requestor is still appending to: a `NotifyUpdateApplied` or a periodic
`QueryImage` arriving after the call turns "the provider answered one QueryImage" into an
intermittent failure. Opening a recording clears the record and attaches its observer inside one
`act`, so no answer falls between the two, and reading it copies. Nothing else clears the record or
reads it live.

**Two reasons keep a step from running, and each has exactly one spelling.** A capability the *DUT*
lacks is a `pics` gate, whose body is `unsupportedByDut(...)` — a PICS-gated step still needs a body,
because a run whose PICS answer `1` must fail loudly rather than report a pass having checked nothing
(`cert-test.ts` passes any step that runs without throwing, so an empty body is the worst of the
three). A scenario the *harness* cannot stage is `notApplicable`. An empty body is neither.

**A check written against a value the harness itself produced proves nothing.** TC-SU-1.1's endpoint
check reads the OTA-P/TH2's own published device types rather than asking whether the announced
endpoint is a number, and its VendorID claim rests on the requestor's log line rather than on a check
of a field the controller filled in moments earlier. Where no independent account exists — matter.js's
requestor logs nothing for a `QueryImageResponse` — the check says so with `accepted` instead of
matching a line the precondition already guaranteed.

## The SU block, where the DUT is the OTA requestor (`TC-SU-2.1`, `TC-SU-2.4`)

The 2.x cases put the DUT in the requestor's role, so it is the device and the controller is the TH —
`BDX_RECEIVER_ROLES`, as TC-BDX-1.2 and TC-BDX-2.2 use. The TH is also the plan's TH2/Administrator:
one controller commissions, announces and answers as the OTA-P, and `exchanges` is the provider's own
account of what the DUT sent it.

**A requestor field is compared with a fresh read of the DUT, not with what the TH holds.** TC-SU-2.1
step 1 reads `BasicInformation` over the wire after the query. The TH's held client state is what its
provider validated the query against, so comparing the two would be comparing the query with itself.

**An outcome that depends on a PICS answer asks for it with `cx.picsMet(expression)`.** It reads the
same PICS a step's `pics` gate does, but where a gate runs a step with no active PICS, `picsMet`
fails it: the step would otherwise be owed both outcomes. The plan's "IF (MCORE.OTA.RequestorConsent) True. Otherwise
False" is then one check that holds both ways, rather than two steps of which one is always skipped.
The HTTPS check is written both ways on the same grounds, although the plan states only the positive
half: a DUT listing a protocol its PICS deny is as wrong as one leaving out a protocol they declare.

**The requestor's OTA keys are declared per flavor, because CHIP's PICS file does not describe chip's
app as this suite starts it.** The file describes a generic device and answers `MCORE.OTA.HTTPS` and
`MCORE.OTA.RequestorConsent` `1`. `chip-ota-requestor-app` lists BDX synchronous alone and, started
without `--requestorCanConsent` or `--userConsentState`, sends `RequestorCanConsent` false — chip's own
`Test_TC_SU_2_1.yaml` sample log shows `RequestorCanConsent: 0`. Both declarations live in
`src/cert/index.ts`. `MCORE.OTA.HTTPS` is one key for both roles, so in a case whose DUT is the
provider the requestor app's `0` answers wherever the controller declares nothing. chip-tool declares
nothing for it, so on a chip-tool leg the app's answer gates TC-SU-3.2 step 4; no verdict changes,
because chip-tool's `MCORE.OTA.Provider` `0` skips every provider case first.

**A case whose DUT is the requestor gates on the TH's provider keys too.** `MCORE.OTA.Provider` and
`OTAR.C.M.AnnounceOTAProvider` are answered by the controller there, since the requestor app declares
neither. chip-tool answers `MCORE.OTA.Provider` `0`, so its leg skips before commissioning instead of passing on the
precondition alone. Its `OTAR.C.M.AnnounceOTAProvider` is `1`: it announces another node as the provider, which is all
`TC-SU-1.1` needs.

**Step 2 is a `Busy` answer and a two-minute watch, as chip's own `Test_TC_SU_2_1.yaml` runs it.**
That script starts its provider with `-q busy`: `Busy` invites a retry, and § 11.20.3.2.4 requires the
requestor to hold it back for two minutes whatever `DelayedActionTime` says. A `NotAvailable` answer
invites nothing — the next query is a day away — so a step built on it passes whatever the DUT's
spacing is. The provider stamps every `QueryImage` with `receivedAtMs` on the controller's monotonic
clock, and the step fails a retry closer than 120 s to the `Busy` answer. It keeps recording a
margin past the window, so the conformant retry lands in step 2's own record and not in step 3's.

**A check that something did *not* happen has to prove the window was watched.** A record read at
once holds one query whatever the DUT does next, so step 2 also checks `OtaAnnouncement.observedMs`,
which the adapter measures from the answered query to the read and never reports short of the window
asked for. Removing the wait fails the step; the framework test in
`test/cert-framework/ota-requestor-test-instance.test.ts` fails the same way.

**A requestor DUT keeps the specification's floors.** `MATTER_CERT_OTA_FAST_RETRY` lowers the matter.js
requestor's two-minute floors for cases where it is the TH, whose wait is only the TH's. Where it is the
DUT, those floors are what is under test, so TC-SU-2.x start it with `SPEC_INTERVALS_ARG`, which keeps
them whatever the run shortens. The flag goes under the `matterjs` key of `appArgs`: chip's requestor
refuses to start on an argument it does not know.

**Step 3 announces the provider the DUT already uses.** The harness has one provider, so it cannot
tell "queried the indicated provider" apart from "queried its last provider". chip's own
`Test_TC_SU_2_1.yaml` step 3 announces the same provider too. What the step shows is that the DUT
received the announcement and then queried the provider it named.

**Neither requestor honors the 120-second spacing on an announced query.** Matter Core § 11.20.3.2:
"An OTA Requestor SHALL NOT query more frequently than once every 120 seconds". matter.js schedules
the query `announcedUpdateQueryDelay` after the announcement, and chip after `mOtaStartDelaySec`, with
no reference to the last query. The plan never asks this directly — its step 3 follows step 2's
two-minute wait — so a later announcement's budget (`SPACED_QUERY_TIMEOUT`) covers a DUT that does
honor it, and the case passes against both behaviours.

**TC-SU-2.4 is matterjs-only, for TC-SU-3.4's reason.** chip's requestor sends `ApplyUpdateRequest` only
under `--autoApplyImage`, and then exits, which the harness reads as the DUT dying mid-run.

**TC-SU-2.6 is matterjs-only, and its subject restarts on request.** A requestor sends
`NotifyUpdateApplied` when it starts up running the version it was updating to
(`OtaSoftwareUpdateRequestorServer.#handlePreviousUpdateOnStart`). chip's app cannot restart into the
image this harness stages. `OtaRequestorTestInstance` restarts in process into the applied version only
when started with `REBOOT_AFTER_APPLY_ARG`, under `appArgs`' `matterjs` key. It keeps what it booted into
under storage context `certOtaRequestor` and sets `BootReason` `SoftwareUpdateCompleted` on that boot.

- The subject declares `BootReason` from its first boot. matter.js exposes an optional attribute only
  when the state gives it a value, so setting it only after the restart would target an attribute the
  node does not have.
- `DGGEN.S.A0004` is declared in the app's PICS, because `matter-js-pics.properties` answers
  `DGGEN.S.A0003..7=0` for every matter.js app.
- Without the restart, both steps fail rather than pass: no `NotifyUpdateApplied` arrives, and
  `BootReason` stays `Unspecified`.

**A "vendor specific" consent step still has a checkable half (`TC-SU-2.3` step 1).** The consent itself
is the vendor's, but § 11.20.7.4.2 gives `DelayedOnUserConsent` for the state a requestor passes through
while it asks. So a requestor that obtained consent recorded a `StateTransition` into that state with a
lower event number than the one into `Downloading`, and a case reads the two rather than recording the
whole step unverified. Scripting `userConsentNeeded: false` instead makes the check fail, with the
DelayedOnUserConsent transition absent.

**The plan's Max Block Size rule is two rules, one per side.** `MIN_NON_TCP_BLOCK_SIZE` is the floor a
*provider* must be able to grant (TC-SU-3.3) and `MAX_NON_TCP_BLOCK_SIZE` the ceiling a *requestor* may
propose (TC-SU-2.3 step 2). Both are 1024, so a case reading the wrong constant states a claim about the
other side of the transfer and still passes.

**`MCORE.OTA.Resume` is `0` for the matter.js requestor.** `BdxSession` accepts a start offset only where
it sends, so a resumed download starts from the beginning. The key is declared and not gated on: the resume
steps are `notApplicable` on every flavor — with no transfer the harness can abort, there is nothing to
resume — and a step carrying both never evaluates its PICS, as the note on `notApplicable` above says.

**A check reading the TH's own answer is a premise, not evidence about the DUT.** TC-SU-2.3 step 2 first
recorded the `ImageURI` the TH offered against `bdxImageUriFindings`, which compares matter.js's
controller-side provider with itself: both the URI and the node id it is checked against come from the same
`rootNodeId` in the same process. A regression there would have failed the *device's* step. Where the DUT is
the requestor, the URI is TC-SU-3.2's claim, not this case's.

**Every OTA command the provider answers is stamped with `receivedAtMs`, not just `QueryImage`.** The
`ApplyUpdateRequest` exchange and the `NotifyUpdateApplied` record carry it too. That is what lets a
case time a deferral from the side the DUT's own restart does not disturb, and what tells a step
whether a notification arrived before or after some other command of the same update (`TC-SU-2.5`).

**A requestor's own `StateTransition` events cannot time anything across an apply.** The subject
restarts into the version it applied, and `NodeTestInstance.restartNode()` discards the occurrences the
old boot recorded. Numbering continues across the restart, so a mark taken with
`latestRequestorStateChange` before the step still selects what the new boot reports, but what the old
boot reported after the mark is gone. Time the wait on the TH instead. A live *attribute* read during
the wait is fine; it is the event log that does not survive.

**The waits `serveOtaUpdate` offers end on what the provider decided, which is not a window the DUT
has been watched for.** `applyTimeoutMs` settles as soon as the provider has recorded its answer to an
`ApplyUpdateRequest` other than `AwaitNextAction` — `Proceed` or `Discontinue` — so the wait ends before
the requestor has reacted to anything. A step whose claim is that the DUT sent
nothing asks for `observeAfterMs` and checks `OtaBdxTransfer.observedMs` against the window it claims,
exactly as the query side checks `observedMs` from `announceOtaProvider`. Measuring the step's own
runtime is how to tell the two apart: raising the window should raise the runtime by the same amount.

**`TC-SU-2.5` is matterjs-only and mostly `longRunning`.** Steps 1, 2 and 4 read `SoftwareVersion`
after an apply, which needs `REBOOT_AFTER_APPLY_ARG`. Steps 1 to 4 restart the DUT and each waits until the TH's
subscription delivered the `StartUp` with the applied version, so the next step does not serve while the TH
still has the restart to learn about; step 3 is about the DUT's own two-minute floor
under an `AwaitNextAction`, so it needs `SPEC_INTERVALS_ARG` and the run must not shorten it. Where the
deferral falls decides which budget covers it: an `AwaitNextAction` is allowed only once the DUT asks
again, so its wait is before the allowance, while a deferred `Proceed` is allowed at once and the DUT
waits after it. A step that gives its deferral to the wrong budget stops watching before the DUT acts,
and the failure reads like a device defect.

**`TC-SU-2.7` observes one subscription across three restarts.** Steps 1, 4 and 6 each apply an update,
and the subject restarts into it. What makes the steps after a restart see anything:

- **One `observeEvents` for the whole case.** Each call adds an observer that lives until the adapter
  closes, so a call per step reports every state once per earlier step. Clear the collected events per
  step instead.
- **The steps after a restart wait 45 s, not 10 s.** The controller ends its sessions on `ShutDown`, the
  subject deletes the subscription, and `RebootResubscribeArmer` resubscribes only after its 30 s grace
  from the subject's return, unless the subject restores the subscription itself. Events recorded
  meanwhile arrive once the subscription is live; that needs the subject's event numbers to keep
  increasing across the restart, which `NodeTestInstance.restartNode()` does.
- **Step 6 relies on its `AwaitNextAction` delay outlasting that grace.** It asks for 60 s, and the
  requestor's own 120 s floor raises it; `SPEC_INTERVALS_ARG` keeps that floor when
  `MATTER_CERT_OTA_FAST_RETRY` would shorten it. Step 6 starts as the subject returns from step 4's
  restart; if it applied and restarted again before the resubscription, it would discard DelayedOnApply
  undelivered.
- **An observation reports only what the default subscription delivered.** Only a node's default
  subscription and its read after commissioning emit events to its observers; a read and a
  `subscribeEvents` subscription return events to their caller only, so a seed or `readEvents` call cannot
  stand in for a delivery the subscription missed. The legacy `PairedNode` API is the exception: it still
  forwards the events of its own reads and subscriptions.

## DefaultOTAProviders on two fabrics (`TC-SU-4.1`)

**TC-SU-4.1 step 5's outcome depends on how the list write is encoded.** The plan expects TH4 to remain
after the refused `[TH4, TH2]` write. That holds only for the encoding the specification requires for a
non-ACL list: an empty REPLACE, then one ADD per entry, so only the last ADD is refused. A whole-list REPLACE
in one `AttributeDataIB` is refused as a unit by the matter.js requestor (the list stays `[TH2]`) and applied
entry by entry by chip's (TH4 stays). `any write-by-id` sends that forbidden form, so the chip-tool adapter
writes `DefaultOTAProviders` through `TYPED_LIST_WRITES` instead, one attribute per request: a `writeAttributes`
call that adds another attribute to it is refused as unsupported. A new case whose refusal step writes another
non-ACL list from chip-tool needs an entry there too. The requestor endpoint differs between the two
requestors (matter.js 1, chip 0), so step 0 finds it with a wildcard read.

## The border-router case, where only a chip app can be the TH (`TC-TBRM-3.1`)

Four "DUT sends *command* to TH" steps against chip's network-manager app, the same shape as the
cluster-client block. What it adds:

- **A test-level `flavors` skips a case before any subject is built.** `defineCertTest` checks it
  before `subjectFactoryFor` runs, so an app with no `registerMatterJsCertSubject` entry is fine
  there. The load-time throw described under "Declaring a device-flavor capability gap" applies only
  to step-level `flavors`. chip-docker is left out as well, since no per-app image exists for it.
- **Not every CHIP binary is `chip-<app>-app`.** This one is `matter-network-manager-app`, in
  chip-cert-bins and in this project's image alike. `appBinaryName` maps an app to CHIP's full name
  where it differs, so add the name there rather than renaming the binary.
- **`SetActiveDatasetRequest` needs an armed fail-safe.** CHIP's server answers `FAILSAFE_REQUIRED`
  otherwise. The step arms it, sets the dataset and sends `CommissioningComplete`, as CHIP's own
  TC-TBRM-2.2 does. The app only accepts an active dataset while it has none, so the case works on a
  fresh TH only.
- **The TH makes a pending dataset active once its delay timer runs out**, and clears the pending one.
  Steps 3 and 4 read both back, so the case raises the timer in CHIP's
  `PIXIT.TBRM.THREAD_PENDING_DATASET` from 20 to 300 seconds rather than race it.
- **chip prints an octet-string field over three lines**: `0x0 = [`, every byte as `0x0e, ` on the
  next line, then `] (107 bytes)`. A `CommandFieldValue` may carry bytes: `expectCommandInvoke` matches those
  three lines together on chip and the hex value on matter.js's single field line. The byte line fits
  only because CHIP's Linux and macOS builds with detail logging allow 1708 characters per log line
  (`chip_log_message_max_size`); the 256-character default in `CHIPConfig.h` would cut it after about
  40 bytes.
- **Building the app on macOS needs the zap version the CHIP checkout names.** An older `zap-cli`
  fails codegen with "Version validation failed". `scripts/tools/zap/zap_download.py --zap RELEASE`
  fetches the right one, and `ZAP_INSTALL_PATH` points the build at it.

## The Network Commissioning client cases, where only matter.js can be the TH (`TC-CNET-4.20`, `TC-CNET-4.21`)

Six "DUT sends *command* to TH" steps, built by `cnetClientCase` in `tc-cnet-support.ts`. Only step 3
differs: AddOrUpdateWiFiNetwork or AddOrUpdateThreadNetwork. What the block adds:

- **chip's apps cannot be this TH.** `support/chip/support/build-one` builds every app with
  `chip_enable_wifi=false` and `chip_enable_thread=false`, so no app has a Wi-Fi or Thread Network
  Commissioning cluster. The cases run against the matter.js `wifi-network` and `thread-network`
  THs (`RadioNetworkTestInstance`) on the matterjs flavor only.
- **The TH's server answers like chip's.** `TestWiFiNetworkCommissioningServer` and
  `TestThreadNetworkCommissioningServer` keep the Networks list and need no fail-safe for
  ScanNetworks and ReorderNetwork, as chip's server does. Matter 1.6.1 § 11.9.7.1
  requires one for ScanNetworks, but the plans send ScanNetworks in step 1, before ArmFailSafe in
  step 2.
- **`invokeCommand` does not check these responses.** It checks a response field named `Status`.
  The Network Commissioning responses carry `NetworkingStatus`, and ArmFailSafeResponse carries
  `ErrorCode`, so the steps check those themselves.
- **Each step sends its own number as Breadcrumb**, so the TH log line of every command differs from
  the others, also where two commands name the same network.
- **The plans leave the fail-safe from step 2 armed.** The cleanup sends CommissioningComplete
  before it decommissions the TH.

## The ICD client case, and what it takes for a TH to send a Check-In (`TC-ICDB-1.3`)

The DUT registers as TH1's Check-In client, TH2 (a helper controller on TH1's second fabric) sends CHIP's ICD test
event triggers, and the DUT must refresh its key after half the counter range and drop a Check-In whose counter
repeats. `CertNodeApi.icdClient()` is the controller side: `register()`, `unregister()`, `stayActive()`,
`stopSubscription()`, and the Check-Ins and key refreshes it accepted (`events()`, `waitFor()`). TC-ICDM-6.1 uses
the first three against the same `lit-icd` TH and needs none of the Check-In conditions below, so it also runs
chip-cert-bins' stock `lit-icd-app`. Four things had to line up before any Check-In arrived:

- **An ICD sends no Check-In to a client that holds a subscription, active or persisted.** CHIP's
  `ICDManager::ShouldCheckInMsgsBeSentAtActiveModeFunction` checks both. A persisted entry goes away when the
  subscription ends with an answer: a DUT that answers a report with INVALID_SUBSCRIPTION makes CHIP's
  `ReadHandler::Close()` delete it. It stays when a report times out unanswered ("Time out! failed to receive status
  response"): with subscription timeout resumption (stock `lit-icd-app`) it then lives until every resumption attempt is
  spent, and a retry after a failed attempt waits at least 300 seconds. With persistence but no resumption,
  `mIsBootUpResumeSubscriptionExecuted` is only set after a boot-time resumption, so on a freshly started app such an
  entry blocks Check-Ins for good. A matter.js controller that cancels a subscribe before the SubscribeResponse
  answers the device's pending report with INVALID_SUBSCRIPTION, so the case runs against the stock app on cert-bins.
  This project's image carries only `lit-icd-app-nopersist`, built with neither, which the own-built legs run. The matter.js TH (`IcdTestInstance`) checks active subscriptions only and needs no variant. It implements
  the counter triggers (`…03`, `…04`) through `IcdCounter.advance()`, by the amounts CHIP uses.
- **TH2 must not become a Check-In client too.** `IcdClient` auto-registers with a LIT peer while subscribed, and
  TH1 turns LIT when the DUT registers, so step 0 ends TH2's subscription first.
- **The DUT has to drop its own subscription.** `IcdClient.register()` requires an active subscription (it reads the
  peer's operating mode), and a registration makes matter.js recreate that subscription for the new operating mode.
  `stopSubscription()` turns the peer's `autoSubscribe` off. A CHIP TH sets SuppressResponse only on read reports, never
  on subscription reports, so each report asks for an answer, and a DUT without the subscription answers
  INVALID_SUBSCRIPTION, which ends it. Step 1 has TH2 write TH1's NodeLabel, which makes TH1 send a report at once
  rather than at the next max interval. The server leg ends the DUT's subscription this way; it refuses
  `stopSubscription()` for a node a `sustained-subscription` case holds, so these cases cannot declare that
  capability. The in-process leg drops
  the recreated subscription while its priming report is in flight, and matter.js answers that report with
  INVALID_SUBSCRIPTION too, so the TH ends the subscription and deletes its persisted entry.
- **The controller has to advertise operationally**, or the TH fails with "Node Address resolution failed for ICD
  Check-In". Every in-process cert controller advertises `_matter._tcp`: it creates its fabric before `start()`,
  and `CommissioningServer` counts such a fabric as commissioned once the node is online. TC-ICDB-1.3 is the case
  that breaks if that stops holding.

Two more traps:

- **`IcdClient.keyRefreshed` fires after commit, once per real key change** (from `key$Changed`), so state read in
  the listener holds the new key. A Check-In under the new key can confirm it before the RegisterClient response
  arrives; `counterStart` then is the Check-In baseline, and the response replaces it with the node's `ICDCounter`
  (a second `counterStart$Changed`). The recorder updates the reported counter of the refresh event on that second
  change. A failed refresh keeps the new key pending, and the next Check-In under it confirms it. The matterjs-server
  log parser (`icdEventsOf`) mirrors this: a failed refresh is stored once a Check-In under its key is accepted, but
  not on a dropped one. A server on an older matter.js ignores Check-Ins under the failed key, so it stays failed.
- **The step-3 trigger invalidates exactly one Check-In.** It advances the counter by 2^32 − 1, so the next
  Check-In repeats the last counter and the one after is valid again. The trigger's own exchange can also wake TH1
  into a Check-In that is still valid, so step 3 does not count Check-Ins: it requires the drop line and that no
  counter was accepted twice.

The TH's active mode came every 10–20 seconds rather than the configured 5, so every wait is 90 seconds.

## The binding block, where the DUT only sends what it was bound to (`TC-BIND-2.1`, `TC-BIND-2.3`)

**TH1 sets up everything between the other devices; the DUT only sends.** TH1 (a helper controller) commissions the
DUT, TH2 and TH3, writes the ACL entries that let the DUT or its group operate them, writes the DUT's Binding entries
and, for a group case, gives the DUT and TH2 the group's key and TH2 its membership. The DUT's one action is to send
along the bindings it holds when the case triggers it. The roles are `controllers: { th1: "helper" }` and `devices`
naming `dut`, `th2` and, in 2.1, `th3`. The device whose app is `app` is the primary, with `identityFor(0)` and port
5540, and the rest get the next identities in declaration order. TC-BIND-2.1 makes the DUT primary; TC-BIND-2.3 makes
TH2 primary (see below). Either way the DUT's PICS come from the app of the device role named `dut`
(`CertTestDefinition.dutApp`), not from `app`. A binding entry or an ACL subject names a node by the id TH1 assigned
when commissioning it, which both adapters return as the decimal `CertNodeRef`, so `BigInt(ref)` is that id. The
shared steps live in `tc-bind-support.ts` (`BindRun`), with one `CommissionedRefs<"th1">` per device, removed DUT
first in the finalizer.

**TC-BIND-2.2 is not implemented.** Its plan makes the DUT the Group Admin that provisions TH2 itself (steps 5–8:
key, KeySetWrite, GroupKeyMap, AddGroup). The matter.js light switch is a binding client and does not do that, by the
maintainer's decision; the mismatch between the plan and a binding-client DUT is recorded in the testplan-feedback
todo.

**The trigger is `BackchannelCommand.SendOnOffToBindings`.** `LightSwitchTestInstance` sends the command to every
OnOff entry its Binding attribute holds when the command arrives, and fails the command when a send fails or an entry
does not resolve within 30 s, so a refused command cannot pass as sent. The attribute is the authority rather than
the `established`/`removed` events BindingServer emits: those arrive asynchronously after the write that caused them,
so a trigger right after a write would otherwise reach the targets from before it. An entry naming another cluster is
not an OnOff target and is left out. A factory reset needs nothing of its own: BindingServer emits `removed` for every
live binding when the endpoint is disposed, which clears the instance's resolutions. Only matter.js implements the
command; chip's `light-switch-app` is not in our image, which is why the cases run on the matterjs flavor only.

**The DUT's PICS are its own.** `registerCertAppPics` answers `BIND.C`, `OO.C` and `MCORE.ROLE.CONTROLLER` `1` for
`light-switch` and `light-switch-no-groupcast`, which the shared files answer `0`; without them the test-level gate
skips the cases silently. The OnOff command keys and `MCORE.DT_SW_COMP` are stated too, although the shared files
answer them the same way. `GRPKEY.C`, which TC-BIND-2.3 gates on, comes from the shared file only: the switch has no
GroupKeyManagement client, because TH1 provisions it.

**"TH3 does not receive Off" is `expectNoCommandInvoke`.** It waits out a window before it counts, because a command
still on its way arrives after the check. For a unicast command the DUT's trigger returns only after it was answered,
so the window (5 s) covers log delivery; for a group command nobody answers, so the window is all that bounds its
arrival. It counts the lines `expectCommandInvoke` waits for, the group dispatch line (`groupCommandDispatch`) and the group
receipt line (on matter.js always, of the named group or any; on chip only with a group named, since chip's receipt
line names no command), so a group Off that arrives but is not dispatched still fails it, and so
the absence is measured with the instruments that see the command in the positive steps. Keeping TH3's entry in step
9 fails TC-BIND-2.1 step 10 on exactly this check; keeping the group entry in step 15 fails TC-BIND-2.3 step 16a.

**Step 1 is a real factory reset.** The matter.js DUT erases itself (`factoryReset`), and the step records its own
announcement that it holds no fabric.

**TC-BIND-2.3 runs twice, once per branch of the plan.** The plan branches on whether the Groupcast cluster is
enabled on the RootNode endpoint. `TC-BIND-2.3-Groupcast` runs `light-switch` and `all-clusters`, whose roots have it;
`TC-BIND-2.3-NoGroupcast` runs `light-switch-no-groupcast` and `all-clusters-no-groupcast`, whose roots do not. Both
are one `certTest` each from the same step definitions (`tcBind23`), so each has its own evidence bundle and name.
Which branch a run takes is read, not declared: step 5 reads the root Descriptor ServerList of the DUT and TH2 and
decides. It fails when the two disagree, and when the branch is not the one the run's devices were chosen for, so a
device that lost its Groupcast cluster cannot turn the Groupcast run into a second legacy run. The steps of the other branch throw `CertStepNotApplicableError`, which the engine
records as skipped with the plan's own reason and counts in `RunRecord.planConditionSkips`; a step that throws it after
recording a check or making a controller call that may change the device fails the run instead.
The Groupcast branch needs only the Groupcast cluster (`GroupcastServer` implements the FeatureMap, JoinGroup and, with
the Sender feature, an empty endpoint list); the provisional GroupKeyManagement Groupcast feature plays no part.

- **Legacy branch:** steps 6–8 give TH2 the key set, the GroupKeyMap entry and the group on endpoint 1. Step 11 gives
  the DUT the same key set and GroupKeyMap entry and no membership: a sender needs the key, and membership is for
  receiving (Core § 4.16.2 asks only for the key set when sending). The DUT then sends to the fabric's per-group
  address, `ff35:…`.
- **Groupcast branch:** step 9a checks the DUT's Sender feature, step 9b has TH2 join group 1 on endpoint 1 with Key1,
  and step 12 has the DUT join with no endpoints. JoinGroup is sent without `UseAuxiliaryACL`, so it adds no access
  entry, and TH2 still needs the Group ACL entry of step 4a. With no multicast policy named, a group uses the IANA
  address, so the DUT sends to `ff05::fa`.
- Step 5 generates Key1 in both branches, for each run, although the plan says so only in the legacy one: steps 9b and
  12 send it.
- Step 3 is not applicable in both: a group command is admitted by TH2's Group ACL entry, which step 4a writes once
  TH2 is on the fabric, not by an entry naming the DUT.

**Group bindings needed two matter.js fixes.** `BindingManager` required the binding's source endpoint to be a member
of the group, which no step of the plan makes it, so the entry never resolved; it now resolves a group entry once the
fabric holds a key for the group, and resolves it again when the key is provisioned later — the plan writes the binding
(step 10) before the DUT gets its key (step 11 or 12). Commands on a group endpoint failed with
`InvalidGroupOperationError`, because their paths named the endpoint; a command method on a group endpoint now builds
its request without one, and `ClientGroupInteraction` still refuses a group invoke that names an endpoint. Writing state on a group endpoint is
not supported: an attribute write to a group goes through the group's `interaction.write` with a group path. The
BIND cases write nothing to a group.

**TH2 is the primary device in TC-BIND-2.3**, so it runs on port 5540. A group message goes to that port (Core
§ 4.16.2), and a matter.js device joins the group's multicast address on its own operational socket only, so a TH on
5541 never sees it. That receive-side gap is a matter.js defect outside this case; until it is fixed, a matter.js
device that must receive a group message in a multi-device case has to be the primary.

**What stands in for a response to the group On.** Nobody answers a group message, so step 14a checks the DUT's own
line for the send (`matterjsGroupInvokeSent`: a group session, `group: 1`, the address, port 5540 and `*.onOff.on`)
and TH2's lines receiving it (`expectGroupCommandArrival`: the inbound invoke naming group 1, then the dispatch of
that same exchange to endpoint 1). matter.js names the group on the send and receipt lines for this reason. The arrival is also what orders step 14b's read after
the command. The same helpers carry TC-SC-5.3's groupcast evidence, so the two cases cannot drift; chip's lines use
its own uppercase hex (`0x%04X` for the group, `0x%04X_%04X` for cluster and command).

## The single-command cluster-client cases (`TC-OO-3.2`, `TC-I-3.2`, `TC-MOD-2.2`, `TC-LOWPOWER-2.2`, `TC-WNCV-6.1`, `TC-WNCV-7.1`)

Each case commissions the TH in a precondition step (`commissionThStep` in `tc-dd-support.ts`); the WindowCovering
cases read the TH's FeatureMap there too. Each later step has the DUT send one command to endpoint 1 of the
all-clusters app, except `TC-MOD-2.2` step 1, which reads SupportedModes. What they add:

- **A bare field line can match a subscription report.** chip prints the fields of a report's struct with the same
  `0x0 = 1 (unsigned),` shape as a request's `CommandFields`, and the automatic node-level subscription keeps reports
  arriving, so a bare pattern for a field can pass on a report's line. `expectCommandPayload` (`tc-support.ts`)
  demands the request's whole `InvokeRequests` list as consecutive lines, from the command's own `CommandPathIB`
  through its fields to the list's closing `],`, so a missing, different or extra field fails, and so does a second
  command. `sendCommand` records it with `invokeCommand`'s response checks. `expectCommandInvoke`'s per-field
  search still has the weakness, and so does the bare `CopyScene` Mode pattern in `TC-S-3.1`.
- **What the payload check can see on a matter.js TH.** chip prints the raw TLV, so it shows every field the DUT
  sent. matter.js prints the arguments only after decoding them through the command's schema, which drops a field
  whose tag the schema does not know. On a matter.js TH the check therefore compares the decoded fields: the payload
  text must end the `ProtocolService Invoke «` line that dispatches the command on the endpoint. An extra field with
  an unknown tag is caught on the chip TH only. The "only this command" rule holds on both: `InteractionServer`
  writes one summary line per request that lists every command path (`invokes: 1.onOff.off, …`) and names the same
  exchange (`@<session>⇵<exchange>`) as the dispatch line, and the check requires that line to list this command
  alone.
- **"The command has no parameters" is a claim.** chip prints an empty `CommandFields = { },` block for it, and
  matter.js ends its `ProtocolService Invoke «` line with `(no payload)` (`MATTERJS_NO_PAYLOAD`).
- **A bitmap field is written per flavor**, as in `TC-S-3.1`: OnWithTimedOff's OnOffControl is `0x0 = 1
  (unsigned),` on chip and `onOffControl: { acceptOnlyWhenOn: true }` on matter.js. Send a set bit; a cleared one
  cannot tell a lost bitmap from a correct one.
- **`TC-LOWPOWER-2.2` runs on the chip flavors only.** matter.js's all-clusters test device has no LowPower cluster;
  `TvTestInstance` has one and is the `tv` cert subject, but the case still names `all-clusters`.
- **The WindowCovering preconditions read the TH's FeatureMap** (`tc-wncv-support.ts`). `TC-WNCV-7.1` requires both
  position-aware features, which is stricter than the plan's "and/or": for a TH with only one position-aware axis,
  the plan defines no outcome for the other axis's command. Both THs have all four features.
- **PICS:** each case's client keys are declared in all three controller overlays. Only two of them change a run:
  `matter-js-pics.properties` answers `OO.C` 0 and CHIP's file answers `WNCV.C` 0, and both gate their whole case.
  CHIP's file answers the other keys 1 already; the overlays declare them so that they state the controller's full
  client surface for these cases rather than rely on what a device file says.

## The diagnostics client cases (`TC-DGETH-3.2`, `TC-DGSW-3.2`, `TC-DGTHREAD-3.4`, `TC-DGWIFI-3.2`)

Same shape as the single-command cluster-client cases above: step 1 commissions the TH, step 2 sends one command
without fields, and `TC-DGTHREAD-3.4` step 3 reads OverrunCount. Two points:

- **All four target endpoint 0 and run on the chip flavors only.** chip's all-clusters app has all four diagnostics
  clusters on its root, and on the macOS build each accepts its reset command: SoftwareDiagnostics has the Watermarks
  feature, the three network clusters have ErrorCounts, and ThreadNetworkDiagnostics answers OverrunCount with 0
  although the host has no Thread interface. Only the macOS build was checked; chip-docker runs the Linux build, whose
  answers for Thread and Wi-Fi without such an interface are unverified. matter.js's all-clusters test device has
  none of the four, and adding them would make it claim Thread, Wi-Fi and Ethernet interfaces it does not have, with
  made-up counters. The DUT here is the controller, which the chip TH already tests, so the cases declare test-level
  `flavors` instead.
- **PICS:** CHIP's file answers `DGTHREAD.C` and `DGWIFI.C.C00.Tx` 0. Without the controller overlay the first leaves
  `TC-DGTHREAD-3.4` pending and the second skips `TC-DGWIFI-3.2`'s only command step.

## The multiple-fabrics block (`TC-CADMIN-1.1`, `1.2`, `1.17`, `1.18`)

The four DUT_Commissioner cases are two procedures, each run once with an enhanced and once with a basic
commissioning window. `tc-cadmin-support.ts` holds both as `fabricRemovalCase` (1.17 ECM, 1.18 BCM) and
`administratorBehaviorCase` (1.1 ECM, 1.2 BCM); the `TC-*.test.ts` files only call them. A BCM case declares
`basic-commissioning-window` at test level.

- **A basic window is joined with the device's own onboarding payload** (`thQrPayload`), not with its bare
  passcode and discriminator. chip-tool bounds its discovery only for a code (`pairing code`, 30 s); with
  `pairing onnetwork-long` it was still looking after 90 s, so the step that expects the join to fail (1.2 step 11)
  could not end.
- **In 1.1/1.2 the DUT is the second commissioner.** TH_CR1 commissions first; the steps read each controller's
  fabric index rather than assume one.
- **"Turn off TH_CR1" (step 8) keeps TH_CR1 usable for step 16**, where the TH must refuse it as a fabric it
  already holds (AddNOC `FabricConflict`). No adapter can stop a controller and start it again with its fabric, so
  TH_CR1 is commissioned with `withoutSubscription` and sends the TH nothing between commands. Step 8 checks that
  on the TH: no message on TH_CR1's fabric index for 10 s (`messageReceivedOnFabric`). That proves TH_CR1 idle, not
  off. Without a subscription the in-process controller cannot open a window from its empty copy of the node
  (`Unsupported behavior`), so step 2 reads the TH's root endpoint first. A controller adapter that can stop a role
  and start it again with its storage would let step 8 turn TH_CR1 off for real.
- **An absence check has a positive control earlier in the same run.** Step 6 requires `messageReceivedOnFabric` to
  match TH_CR1's own write, and step 4.a requires `PASE_ESTABLISHED` to match the DUT's commissioning, so steps 8 and
  11 look for lines this TH writes at this log level. `expectNoDeviceLog` fails when the log ended during its
  window. On matter.js the fabric pattern also takes the `Ignore «` line an existing exchange writes for a message it
  drops; a message dropped before any exchange took it is logged with its transport address only
  (`ExchangeManager`), so it cannot be attributed to a fabric.
- **Step 9's presence check is the control of step 11's mDNS half** (`checkWindowAdvertised`). With a chip TH on
  Darwin the log names no instance, so that check accepts any `_L3840` PTR, also one from another TH on the host;
  step 11's absence half then fails while that TH answers, and the PASE half decides.
- **Step 3.b is gated on `CADMIN.M.UserInterfaceDisplay`.** The CHIP PICS file answers 1. All three overlays answer
  0: none of the controllers has a display a user enters a code into. The matterjs-server's dashboard is a client of
  the WebSocket controller and hands the typed code to `commission_with_code`. Where the step runs, the DUT parses the
  code with dashes and spaces and step 4.a commissions with that code. chip's `ManualSetupPayloadParser` removes only
  `-`, matter.js's codec every non-digit.
- **Steps 3.a and 5 compare each Fabrics entry with what its controller knows**: the fabric index it reads as
  `CurrentFabricIndex`, and the operational instance name it reports, which the entry's root public key, fabric id and
  node id must produce. chip-tool derives its own name from a fabric-filtered Fabrics read, so on that leg the second
  half compares two reads of the same device. VendorID and Label are recorded, not compared.
- **Step 14 waits out the whole 180 s window**, and the case is not `longRunning`: a skipped step 14 would leave
  step 13's window open, and step 15's OpenCommissioningWindow then fails with `Busy` on a DUT that does not revoke
  a stale window first (chip-tool). The window's lifetime is the time between the follower taking in the TH's
  window-open line and its window-closed line (`LogLine.receivedAt`, monotonic), and must lie within the plan's
  clock allowance (1 %, at least 100 ms).
- **The negative steps record the controller's refusal and the TH's side together.** Step 11 (PASE after the
  revoke) accepts a give-up (`isCommissioningGiveUp`) or the matterjs-server's `MatterServerCommissioningError`, whose
  reason only the server log names, and requires the plan's either-or: no `_matterc._udp` record for the window's
  discriminator, or no accepted PASE session in the TH log (`eitherNoRecordOrNoPase`). An enhanced window's
  discriminator comes from the QR code the controller returned. On chip-tool, chip-tool's own log has to show that its
  discovery gave up or that its PASE failed (`chipToolGaveUpOrPaseFailed`). Step 16 accepts `DeviceAlreadyCommissionedToThisFabricError`
  or chip-tool's command error and requires the TH's own FabricConflict line (`ADD_NOC_FABRIC_CONFLICT`).
  `CommissioningRefusals` tracks both attempts under the role that made them, so the finalizer removes a fabric that
  a wrongly successful attempt left.
- **matterjs-server skips the BCM cases at collection**: its overlay answers `CADMIN.C.C01.Tx` 0.
- **Step 10 proves the removed fabric's record withdrawn.** Step 7 records that TH_CR2's instance answers before
  its `RemoveFabric`; step 10's `operationalRecords: 0` check for that instance uses step 7's check as its control
  and applies the absence rule in "`expectMdns`" above. Its detail names a goodbye from TH_CE only if one arrived
  inside that check's window, after the removal. A cache-based check failed here (1.17 and 1.18) on chip-local on
  macOS; it never queried a name it still held, so it waited out the record's TTL. This check has not run on
  chip-local yet; "Commission, unpair, re-commission" above has what is still not established.

## The window-handling cases (`TC-CADMIN-1.7`, `1.8`)

`windowHandlingCase` in `tc-cadmin-window-support.ts` holds both: the DUT opens windows on the TH, lets one time out
(step 4), revokes one (step 6) and revokes again with none open (step 8). TH_CR2 may join only through the last
window, and TH_CR3 not after it. 1.7 opens enhanced windows, 1.8 basic ones. The module uses the shared steps of
`tc-cadmin-support.ts`.

- **Three refused commissionings and one refused revoke.** In steps 4, 7 and 12 a TH commissioner has to give up or have its PASE refused
  (`isGiveUpOrRefusedPase`), and the TH has to show the plan's outcome: no `_matterc._udp` record for the window's
  discriminator, or no PASE session it accepted (`noRecordOrNoPase`). On chip-tool, chip-tool's own log has to show
  the discovery give-up or the failed PASE (`chipToolGaveUpOrPaseFailed`). Step 8
  requires the `WindowNotOpen` cluster status (`isWindowNotOpenRefusal`), the TH's own line for it
  (`REVOKE_WINDOW_NOT_OPEN`), and no window-open or window-closed line for 5 s after the revoke.
- **Every absence has a positive control in the same run.** Steps 1 and 11 match `PASE_ESTABLISHED`. Each
  window-opening step finds the window's commissionable record (`checkWindowAdvertised`), and the mDNS half of
  `noRecordOrNoPase` uses that check as its control and takes no instance names. Steps 5 and 6 match the two
  window patterns that step 8 looks for.
- **Step 4 waits out the whole window, and is not `longRunning`**, for the same reason as TC-CADMIN-1.1 step 14:
  skipped, it would leave step 2's window open for step 5. The window's lifetime is the time between the follower
  taking in the TH's window-open and window-closed lines (`LogLine.receivedAt`, monotonic), within the plan's clock
  allowance. TH_CR2 starts at least 190 s after the window-open line, on the same clock. Each case takes about four
  and a half minutes.
- **Steps 3.a-3.c are gated on the controller's display and audio interface.** CHIP's PICS file answers 1 for both
  `CADMIN.M.UserInterfaceDisplay` and `CADMIN.M.AudioInterface`; all three controller overlays answer 0. A controller
  that answers 1 leaves these steps `unverified`: a consent screen, a displayed code and a voice prompt need a person
  in front of the DUT.
- **Step 12 first has DUT_CR1 read WindowStatus**, which must be `WindowNotOpen` after TH_CR2's commissioning: the
  plan gives the closed window as the reason for the refusal. A log line cannot show it on chip, which writes its
  window-closed line (`WINDOW_CLOSED`) for a timeout or a revoke, not when a commissioning completes.

## The media client block (`TC-KEYPADINPUT-3.1`, `TC-TGTNAV-8.2`, `TC-CHANNEL-5.4`–`5.6`, `TC-MEDIAINPUT-3.14`–`3.17`, `TC-CONTENTLAUNCHER-10.4`, `10.6`, `TC-APPLAUNCHER-3.7.1`–`3.9.1`, `TC-AUDIOOUTPUT-7.3`, `7.4`, `TC-MEDIAPLAYBACK-6.5`, `6.7`, `6.10`, `TC-CHANNEL-5.8`, `TC-ALOGIN-12.2`)

The first cases on the `tv` app: the DUT sends one media command to the TH's video player endpoint, and the TH's log
shows its payload. Steps go through `sendsTvCommand` (`tc-tv-client-support.ts`), which builds both flavors' payload
from the command's model, the way `tc-cc-support.ts` does for ColorControl.

- **Endpoint 1 on both THs.** chip's tv-app puts every video player cluster on endpoint 1 (`tv-app.matter`) and the
  content app clusters, AccountLogin among them, on endpoint 3. `TvTestInstance` adds the clusters a case sends to on
  endpoint 1 of its own, and AccountLogin on its endpoint 3 (`TV_CONTENT_APP_ENDPOINT`). CHIP's MediaPlayback yaml
  sends to endpoint 3. in current source, chip's tv-app shares one `MediaPlaybackManager` between its endpoints 1
  and 3 (`ZCLCallbacks.cpp`), and endpoint 1 declares FeatureMap 0x1F with every track command, so the cases use endpoint 1.
- **The matter.js TH matches chip's seed data rather than the case reading it first.** chip's
  `TargetNavigatorManager` default constructor seeds two targets, identifiers 1 and 2, both named `exampleName`, and
  answers `TargetNotFound` for 0 or anything above the list size. `TvTestInstance` seeds the same list, so a fixed
  identifier is valid on both THs and the plan's single step stays a single step. CurrentTarget differs: chip starts
  at 0 (its own "no current target"), matter.js at 0xFF, which § 6.11.5.2 defines as "no target is in the foreground".
- **Channel and MediaInput are seeded like chip's tv-app too.** `ChannelManager` seeds 6.0 ABC, 9.1 PBS, 9.2 PBS
  Kids and 9.3 World Channel and starts on 6.0; `MediaInputManager` seeds two HDMI inputs, indexes 1 and 2, and starts
  on 1. Both declare the features the plan steps need (Channel CL|LI|EG|RP, MediaInput NU). chip's answers differ from the
  spec in two places, so pick arguments both THs accept rather than relying on either rule:
  - ChangeChannel compares every key at once and case-sensitively, and ignores Identifier. § 6.6.7.1 asks for a
    case-insensitive match in priority order, which `TestChannelServer` implements. A name that no other key of any
    seeded channel equals (`PBS`) gives the same channel on both.
  - ChangeChannelByNumber to the channel already current answers FAILURE (the delegate reports "not changed");
    § 6.6.7.3 does not ask for that, and `TestChannelServer` succeeds. Send a channel other than 6.0.
- **AudioOutput and MediaPlayback are seeded like chip's tv-app too.** `AudioOutputManager` seeds three HDMI outputs,
  indexes 1 to 3, and starts on 1; chip's tv-app answers FAILURE for any other index (`audio-output-server.cpp`).
  `MediaPlaybackManager` seeds the audio tracks `activeAudioTrackId_0` and `_1` and the text tracks
  `activeTextTrackId_0` and `_1`, with the first audio track active. Its active text track is an empty track, where the
  matter.js TH reports null. chip's tv-app answers INVALID_IN_STATE (`media-playback-server.cpp`) for an
  ActivateAudioTrack or ActivateTextTrack naming any other track, where § 6.10.7.13 and § 6.10.7.14 name INVALID_ARGUMENT; `TestMediaPlaybackServer`
  matches chip. chip ignores AudioOutputIndex. CHIP's worked command sends 0, an index neither TH lists, so
  `TC-MEDIAPLAYBACK-6.10` sends 1. `TestMediaPlaybackServer` declares only AudioTracks and TextTracks of chip's five
  features; no case sends Seek, Rewind or FastForward.
- **The program guide commands go to endpoint 1, AccountLogin to endpoint 3.** chip's tv-app declares only the
  ChannelList and LineupInfo features (FeatureMap 3) but handles GetProgramGuide, RecordProgram and
  CancelRecordProgram with success (`ChannelManager`). On a matter.js server, GetProgramGuide needs ElectronicGuide,
  and the two record commands need ElectronicGuide and RecordProgram, so `TestChannelServer` declares both. Its guide
  is empty. chip filters its seeded programs by the window, and the case's window matches none of them.
- **StartTime and EndTime are `epoch-s`.** The case gives Unix-epoch seconds. Every DUT sends Matter-epoch seconds,
  which chip prints, and matter.js prints the Unix-epoch value it decodes. `commandPayload` builds both lines.
- **chip's AccountLogin is on the content app endpoint 3** with one Setup PIN, `tempPin123`, for every account. A
  Login with a PIN shorter than 8 characters answers CONSTRAINT_ERROR, and any other wrong PIN UNSUPPORTED_ACCESS
  (`account-login-server.cpp`). `TestAccountLoginServer` on `ep3` uses the same PIN. All three commands are timed;
  `sendsTvCommand` takes the endpoint and the timed options. GetSetupPIN and Login need Administer, Logout needs
  Operate. The DUT commissioned the TH, so it holds Administer.
- **ShowInputStatus and HideInputStatus carry no fields**, so their payload check is the empty `CommandFields` block
  on chip and `(no payload)` on matter.js, as for `TC-DGETH-3.2`. Logout is sent without its optional Node field. chip
  prints the same empty block, but matter.js decodes an empty struct and prints it as nothing, so its line ends after
  the message id (`MATTERJS_EMPTY_PAYLOAD`).
- **The response status is a claim.** SendKey, NavigateTarget, ChangeChannel, LaunchContent, LaunchURL, LaunchApp,
  StopApp, HideApp and every MediaPlayback command that answers with a PlaybackResponse carry a status in their
  payload, which `sendCommand` checks.
  GetProgramGuide and GetSetupPIN answer with a response that carries no status. chip's `KeypadInputManager`
  accepts the navigation and number keys and answers `UnsupportedKey` for the rest; matter.js's
  `TestKeypadInputServer` accepts every key. Send a key both accept.
- **ContentLauncher and ApplicationLauncher answer success for the arguments the cases send.** chip's
  `ContentLauncherManager` answers Success for any LaunchContent and for any LaunchURL but `https://badurl` and
  `https://csa-iot.org/badauth`. It makes no check for `https`, which § 6.7.7.2 requires without naming a status for a
  failed check; `TestContentLauncherServer` makes it and answers URLNotAvailable. chip's ApplicationLauncher on
  endpoint 1 has the ApplicationPlatform feature, so LaunchApp, StopApp and HideApp go to the content app platform: an
  application not installed answers `AppNotAvailable`, and HideApp finds only an app that is already loaded. chip
  never checks CatalogList. For any catalog but its platform catalog 0xFFF1, which it matches without mapping, it maps
  `exampleid` to the content app installed and loaded at startup for vendor 1 (`AppTv.cpp`, `main.cpp`). Only the
  matter.js TH needs the catalog in its CatalogList, so `TV_KNOWN_APPLICATION` uses 123, which both list. chip checks
  a LaunchURL `ContentType` (not in the 1.6.1 model) against AcceptHeader.
- **`commandPayload` (`tc-command-payload.ts`) renders integer, enum, string, boolean, octet string, bitmap and null
  fields, and structs and lists of them** (the door lock case below covers the last three). chip prints
  a struct as its `0x<id> = ` line, `{`, its members and `},`; a list as `0x<id> = [`, a line without text, its
  entries and `],`, each struct entry without an id (`CheckIMPayload` in `MessageDefHelper.cpp`). A boolean has no
  type name. matter.js prints a top-level string unquoted but a nested one JSON-quoted, and a struct as
  `{ a: 1, b: "x" }` (`serialize`). Refused with `InternalError` inside the step:
  - a top-level list, which matter.js prints as its bare entries, and list entries that are not structs, which chip
    prints on one line;
  - an empty top-level string, which matter.js prints as nothing (a nested one prints as `""` and `"" (0 chars)`), a
    top-level string that ends in whitespace, which matter.js trims from the end of the line (a nested one is
    JSON-quoted), and a line break at any depth;
  - a field id of 10 or more: chip-tool's `command-by-id` writes members in the text order of their ids (`10` before
    `2`), so its wire order would differ from model order;
  - any other field type, and an argument no field takes.

  A uint64 field (SkipForward, SkipBackward) and a nullable integer field (AudioOutputIndex) need nothing extra while
  the value is a non-null number: matter.js decodes a uint64 that fits in 32 bits as a number and a larger one as a bigint.
- **PICS:** CHIP's file answers `TGTNAV.C` 0, so without the controller overlay `TC-TGTNAV-8.2` is pending. CHIP's
  file has no `MEDIAPLAYBACK.C.C0c.Tx`, `C0d.Tx` or `C0e.Tx`, and a key the file does not have evaluates false, so
  without the overlay every step of `TC-MEDIAPLAYBACK-6.10` is skipped. All three overlays declare the client keys of
  `TC-KEYPADINPUT-3.1`, `TC-TGTNAV-8.2`, the AudioOutput and MediaPlayback cases and `TC-CHANNEL-5.8`
  (`CHANNEL.C.C04.Tx`, `C06.Tx`, `C07.Tx`, which CHIP's file lacks). CHIP's file answers every other `CHANNEL.C`, and
  every `MEDIAINPUT.C`, `CONTENTLAUNCHER.C` and `APPLAUNCHER.C` key these cases use, with 1, so those need no overlay.
  `TC-ALOGIN-12.2` names no step PICS, and CHIP's file answers `ALOGIN.C` 1.

## The Operational Credentials client case (`TC-OPCREDS-3.3`)

- **Step 1 resets the TH on both flavors.** `factoryReset` on a matter.js TH is `Node.erase()`, after which it logs
  `Commissioning <id> is uncommissioned`. chip logs no such line; it opens its commissioning window at start only with
  an empty fabric table, so `mDNS service published: _matterc._udp` after the reset stands for it. Step 8 confirms
  the claim: the Fabrics read (not fabric-filtered) lists the DUT's fabric alone.
- **Where the CSRResponse and AddNOC values come from.** matter.js prints them on its `ProtocolService Invoke »`
  (response) and `Invoke «` (request) lines as `<name>: <hex>`, with `caseAdminSubject` and `adminVendorId` in
  decimal. chip's interaction model dump never covers an outgoing InvokeResponse, and it prints an octet-string field
  as `0x.., ` per byte on one line, so a field longer than about 280 bytes is cut at the 1708-character log line
  limit, which a NOC can come close to. Its trace decoder does write each message's whole payload, in both
  directions, as lowercase hex on a `data = <hex>` line after the `>> to` / `<< from` header, the
  `Decrypted Payload (N bytes) =` line and a `{` line, and a payload of this cluster stays well under that limit. The case decodes that line with `TlvInvokeRequest` / `TlvInvokeResponse`, takes the command whose path is
  the one it expects, and checks the hex length against `N`. The AddNOC and UpdateNOC request is the last inbound
  `InvokeCommandRequest` header before chip's `Received an AddNOC command` line; the CSRResponse is the first outbound
  `InvokeCommandResponse` after `CSRRequest successful.`.
- **CertificateChainRequest on chip** is `OpCreds: Certificate Chain request received for DAC` (or `PAI`); there is
  no `Received a ...` line for it. Steps 3 and 4 both search from the start of the commissioning, because every
  commissioner here asks for the certificates before the attestation, the reverse of the plan's step order.
- **Step 10 is a real comparison on every flavor**: the CSR is decoded out of NOCSRElements (its signature checked by
  `Certificate.getPublicKeyFromCsr`) and its key compared with the AddNOC NOC's `ellipticCurvePublicKey`.
- **Step 11 needs `noc-update`.** matter.js uses `ClientNode.updateOperationalCertificate()`. chip-tool runs it as
  separate commands in its interactive process: ArmFailSafe, CSRRequest with IsForUpdateNOC, `pairing issue-noc-chain
  hex:<NOCSRElements> <node-id>` (its result entry carries `NOC`/`ICAC` as `base64:` TLV certificates), UpdateNOC,
  `sessionmanagement expire-case-sessions <node-id>`, CommissioningComplete. matterjs-server has no WebSocket command
  for it and keeps its certificate authority to itself, so a `device_command` UpdateNOC has no NOC to send.
  matterjs-server gets a NOC update command later, with the node-management rollout; until then step 11 settles as
  the `noc-update` controller gap there. Besides the TH's received and OK lines, the step checks that the UpdateNOC
  NOC names the same node and fabric as the AddNOC one with a different public key.
- **chip logs no outcome for UpdateFabricLabel**, so step 12's success is the NOCResponse the DUT got.
- **Step 17 uses the DUT's `decommission()`, not a raw RemoveFabric invoke.** Removing the accessing fabric ends the
  session, and § 11.18.6.12.2 says the invoker "SHOULD NOT expect a response". A raw invoke on the in-process
  controller failed with `ClosedError: Channel is closed`: the TH's flushed `leave` event made the controller drop
  the peer and its session before the NOCResponse came. `decommission()` holds the node against the leave handler and
  accepts the lost response. The FabricIndex check stays on the TH side: the log line that names the removed index
  (chip: `Received a RemoveFabric Command for FabricIndex 0x<n>`) must match the index step 8 read.
- **PICS:** the base PICS file is CHIP's `ci-pics-values`, which answers every `OPCREDS.C` key of the case 1, and
  `matter-js-pics.properties` does not override them. The three controller overlays declare them anyway, as for the
  other client cases, to state each controller's own client surface (matterjs-server's from its certification
  declaration). matterjs-server's step 11 settles as the `noc-update` gap until the server has a NOC update command.

## The door lock client case (`TC-DRLK-3.2`)

The DUT sends every DoorLock command of the plan to endpoint 1 of the `lock` TH, and the TH's log shows each payload.
Each step goes through `sendCommand` with `commandPayload`, and a command with the timed quality is sent timed.

- **The THs.** chip's all-clusters app has had no DoorLock since 2023, so the chip legs use `chip-lock-app`: cert-bins
  ships it, and this project's image builds it too. The own-built chip legs copy it out of the published image
  (`chip-cert-tests.yml`), so they need an image that carries it.
  `LockTestInstance` copies the lock-app's DoorLock: its features except Aliro, 10 users and 10 schedules of each
  kind, PINs of 6 to 8 digits, and RequirePINforRemoteOperation off. matter.js's all-clusters lock requires a PIN for a
  remote lock or unlock, and chip's lock-app refuses a PIN that no credential holds (`LockEndpoint::setLockState`), so
  no PIN value works on both.
- **A user exists before step 4.** The plan's precondition is "Steps 4–12 need a User added to the lock"; step `0b`
  has the DUT add user 1, as CHIP's worked step 4 does. Steps 13 to 15 add, read and clear user 2. Step 16 adds a PIN
  credential to user 1, which § 5.2.10.20 requires with a null UserStatus and UserType.
- **`commandPayload` also renders an octet string** (chip's three-line byte list, matter.js's hex), **a bitmap** given
  as its set bits (chip's number, matter.js's object with every bit) **and a null** (chip prints `0x<id> = NULL` with
  no comma, matter.js `null`).
- **The year-day steps are gated on `DRLK.C.F0a` (YDSCH), the holiday steps on `DRLK.C.F0b` (HDSCH).** The plan and
  CHIP's yaml gate both on `F04` (WDSCH), which the commands do not belong to. CHIP's PICS file answers `F0a` and
  `F0b` with 0 for a client, so the matter.js and chip-tool overlays declare them; the server's declaration has both.
- **PICS:** CHIP's file answers every other key the case uses 1; all three overlays declare them anyway, as the
  controller's client surface.
