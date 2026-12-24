# matter.js CHIP container

This is the source for **ghcr.io/matter-js/chip** published here: https://github.com/matter-js/matter.js-chip

## Usage

The matter.js test harness pulls this image automatically when running CHIP tests.

Besides `chip-tool`, the image ships app binaries used as TH_SERVER/DUT for cert tests:
`chip-all-clusters-app` and `chip-all-clusters-app-nlfaultinject` (built with CHIP's
`chip_with_nlfaultinjection=true` GN arg so its FaultInjection cluster is present, as required by
tests such as TC-SC-3.5), `chip-bridge-app` (TC-ACT-3.2's TH), `chip-camera-app` (the WEBRTCR
cases' TH, whose own build arguments already enable fault injection), the
`chip-ota-provider-app`/`chip-ota-requestor-app` pair for the BDX and software-update cases,
`matter-network-manager-app` (TC-TBRM-3.1's TH, under CHIP's own name) and
`lit-icd-app-nopersist` (TC-ICDB-1.3's TH, built without subscription persistence so it sends Check-In
messages once a client's subscription ends).

The [bin](./bin) directory contains additional helper scripts you can use on the host:

* [build](./bin/build) builds the image
* [rebuild](./bin/rebuild) builds the image from scratch
* [shell](./bin/shell) starts an interactive bash shell inside a local container
* [tool](./bin/tool) runs chip-tool inside a local container
* [publish](./bin/publish) pushes the current build to GHCR with the "latest" tag; for local,
  single-architecture use
* [publish-arch](./bin/publish-arch), [publish-manifest](./bin/publish-manifest) and
  [publish-latest](./bin/publish-latest) push a per-architecture build under an arch-suffixed tag,
  combine these tags into one multi-arch image, and point "latest" and the CHIP-commit tag to it; used
  by CI, see "Building" below
* [pull](./bin/pull) pulls the image from GHCR

The container currently requires host networking and access to a local Avahi for MDNS.  In the future we will run Avahi
in a utility container and convert to a bridge network.

## Building

The [Dockerfile](./Dockerfile) implements a multistage buildx that produces a relatively lightweight final image with
chip-tool and [connectedhomeip](https://github.com/project-chip/connectedhomeip) certification tests.

Run [build](./bin/build) to build.

CHIP's build under QEMU emulation is prohibitively slow, so `ghcr.io/matter-js/chip` is published
as a multi-arch (amd64+arm64) manifest assembled from two natively-built, single-architecture
images rather than from one cross-compiling `buildx` invocation: CI builds each architecture on a
runner native to it (`ubuntu-latest` for amd64, `ubuntu-24.04-arm` for arm64), tests the images and
keeps them as workflow artifacts. A run on main whose image is not in the registry yet loads the
artifact of an earlier run with the same content or builds both images, tests them, pushes each
under an arch-suffixed tag with [publish-arch](./bin/publish-arch), combines those tags with
[publish-manifest](./bin/publish-manifest) and points the "latest" and CHIP-commit tags to the result
with [publish-latest](./bin/publish-latest) — see
[build-test.chip.yml](../../.github/workflows/build-test.chip.yml).

[update-chip-sha.yml](../../.github/workflows/update-chip-sha.yml) opens a PR each night that moves
[sha.txt](./sha.txt) to the current CHIP master commit. Mergify merges the PR when all its checks pass
(see [.mergify.yml](../../.mergify.yml)), so a new CHIP commit reaches "latest" only after that.

True cross-compilation (building an arm64 image on an amd64 host or vice versa) remains
unsupported; running the image itself under emulation (e.g. on an Arm Mac pulling the amd64
variant) works fine.
