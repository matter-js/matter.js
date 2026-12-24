Non-obvious details for agents working on this directory or on `.github/workflows/build-test.chip.yml`,
`update-chip-sha.yml` and `.github/scripts/chip-image.sh`.

## Native-per-architecture builds, not cross-compilation

`Dockerfile`'s `build`/`source`/`bins` stages are pinned `FROM --platform=$BUILDPLATFORM ...`, so the
actual CHIP compile always runs on the builder's own native arch, regardless of what `--platform`
the overall `docker buildx` invocation targets. `build-one`'s `TARGETPLATFORM` switch only picks a
`$CPU` string for a `$TARGET` variable that is never actually passed to `gn`/`ninja` — it doesn't
select a cross-compile toolchain. This means a build only produces correct binaries when
BUILDPLATFORM == TARGETPLATFORM, i.e. when the invoking host's native arch matches. There is no true
cross-compilation here (README says as much). The multi-arch pipeline therefore runs the *same*
unmodified `./bin/build chip-artifact` on two runners native to each arch (`ubuntu-latest` for
amd64, `ubuntu-24.04-arm` for arm64) rather than doing one `--platform linux/amd64,linux/arm64`
bake call, which would need QEMU for whichever arch didn't match the runner.

## CHIP_COMMIT must be computed once, not per architecture job

`sha.txt`'s value (or a fresh `bin/update-version` bump for `[rebuild-chip]`) is computed once in `workflow-conditions`
and passed to both `chip-image-amd64` and `chip-image-arm64` via a `CHIP_COMMIT` env var on the
build step. Do NOT let each arch job call `./bin/update-version` independently — `update-version`
does a live `git ls-remote` against connectedhomeip's master branch, which can return a different
SHA in a job running even a few seconds later, and would then combine into a "multi-arch manifest"
whose two platforms silently point at different upstream CHIP source.

## Multi-arch publish tag scheme

`bin/publish` (pushes `:latest` only) is for local, single-arch manual use — kept for that purpose,
not used by CI's publish path. CI (`publish-image` in `build-test.chip.yml`) uses three scripts:

- `bin/publish-arch <arch>` pushes `ghcr.io/matter-js/chip:<CHIP_COMMIT>-<arch>`, a single-platform image
- `bin/publish-manifest content-<hash> <arch>...` combines these into one multi-arch image
- `bin/publish-latest content-<hash>` points `:latest` and `:<CHIP_COMMIT>` to that image

The arch-suffixed tags are a deliberate, permanent side effect (not cleaned up) — useful on their own for
pulling a specific platform's image directly, at the cost of extra tags accumulating in the registry over
time.

## An image is identified by the content of support/chip

`.github/scripts/chip-image.sh content` hashes `sha.txt` and all other files here except `*.md`. The hash
is part of the artifact name and of the `content-<hash>` registry tag. `workflow-conditions` uses it to
find an image that is already published or that an earlier run built, so the SHA PR, its update from main
and the run on main after the merge build only once.

Runs on main publish what they load, and a run on the `chip-image` branch can upload any content under any
artifact name. Someone with write access can therefore get an image published through that branch. This
is accepted: the repository secrets `PR_TOKEN` and `APPROVE_TOKEN` already let them open and approve a
SHA PR, and building again on main would cost about two hours per SHA update.

Each run on main checks whether the image for the current content is published, not whether the push
changed it. A cancelled push run therefore needs no repair: the next push or the nightly run publishes.

Reuse also applies to a defective image: "Re-run all jobs" loads the same artifact again. Run
the workflow manually on the branch to force a new build.

## The bake `app` target matrix was dead code, now removed

`docker-bake.hcl` used to define a per-app image matrix (`chip-all-clusters`, `chip-lock`,
`chip-tv`, ...) built via a Dockerfile `app-bins`/`chip-app` stage pair. Both were broken (nonexistent
`install` stage, wrong GN roots) *and* orphaned: nothing in `.github/workflows/` ever referenced
`ghcr.io/matter-js/chip-<app>`. The per-app binaries that name-checked those apps
(`chip-lock-app`, `chip-tv-app`, etc.) are actually built by
`.github/actions/prepare-chip-testing/action.yml` (the image builds `chip-tv-app` and `chip-lock-app` too, for the cert legs) via connectedhomeip's own
`build_examples.py --target linux-x64-<name>-<variant>` convention, entirely independent of this
Dockerfile/bake file. If per-app matter-js/chip-* images are wanted again, they need a fresh design,
not a resurrection of the removed stages.

## arm64 coverage is the core groups plus a binary smoke check

`test-core-arm64` runs the core CHIP test groups (`core`, `core-security`) against the arm64 image on a native arm64 runner,
and the merge of a SHA update requires it (`.mergify.yml`). Every other group (`test-app-*`, `test-icd`, and the matterjs
controller variant of the core groups) runs against the amd64 image only, so an arch-specific defect confined
to those paths would still ship. The app binaries the core groups never start get an execution check
in `chip-image-arm64`'s smoke step instead. Running the full matrix twice was judged not worth the
CI minutes.

## bin/shell and bin/app reference binaries this image does not have

Pre-existing, untouched by the multi-arch work: `bin/shell` names `ghcr.io/matter-js/chip-apps`,
which has never existed in `docker-bake.hcl`, and `bin/app`'s case statement resolves names such as
`lock`, `tv`, `microwave`, `rvc`, `evse` to binaries the image never contained. Only its
`all-clusters` and `bridge` cases match what `Dockerfile` actually bakes (`chip-tool`,
`chip-all-clusters-app`, `chip-all-clusters-app-nlfaultinject`, `chip-bridge-app`).
