#!/usr/bin/env bash

# @license
# Copyright 2022-2026 Matter.js Authors
# SPDX-License-Identifier: Apache-2.0

# Identifies CHIP images by the inputs they are built from.
#
# Usage:
#
#   chip-image.sh content        Prints a hash of the staged files of support/chip, without the documentation. It covers
#                                sha.txt and the build files. Runs with the same hash can use each other's image.
#
#   chip-image.sh find <name>    Prints the ID of the newest run that holds the named artifact, or nothing. Considers
#                                only runs on main, on the branch of the automated CHIP SHA PR and on the PR branch of
#                                the current run. Never considers runs of forks, because a fork can upload any content
#                                under any name. Runs on main publish what they load, so someone with write access
#                                can get an image published through the branch of the CHIP SHA PR. Needs GH_TOKEN with
#                                "actions: read".

set -euo pipefail

case "${1:-}" in
    content)
        git ls-files --stage --full-name -- ':(top)support/chip' ':(top,exclude)support/chip/*.md' | git hash-object --stdin
        ;;

    find)
        gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=${2:?artifact name required}&per_page=100" --jq '
            [
                .artifacts[]
                | select(.expired | not)
                | select(.workflow_run.head_repository_id == .workflow_run.repository_id)
                | select(.workflow_run.head_branch | IN("main", "chip-image", env.GITHUB_HEAD_REF))
            ]
            | max_by(.created_at) | .workflow_run.id // empty'
        ;;

    *)
        echo "Usage: $0 content | find <name>" >&2
        exit 1
        ;;
esac
