#!/usr/bin/env bash
#
# Runs a command that starts CHIP's scripts/tests/run_test_suite.py with --log-level debug, and turns its output into
# per-test evidence under $MATTER_TEST_EVIDENCE_DIR/<group> (see support/chip-testing/src/evidence).
#
#   chip-suite-evidence.sh <group> <console level: debug|info> <command> [args...]
#
# The console shows the output at <console level>, so a step that ran at info keeps its console output.  The full
# output is kept as run_test_suite.log next to the per-test folders.  Requires MATTER_TEST_EVIDENCE_DIR.  Exits with the
# status of <command>; a failure to split the output into evidence only warns.

set -uo pipefail

if [ $# -lt 3 ]; then
    echo "Usage: $0 <group> <debug|info> <command> [args...]" >&2
    exit 2
fi

group=$1
console_level=$2
shift 2

root=${MATTER_TEST_EVIDENCE_DIR:?MATTER_TEST_EVIDENCE_DIR is not set}
workspace=${GITHUB_WORKSPACE:-$(git rev-parse --show-toplevel)}
mkdir -p "$root/$group"
raw="$root/$group/run_test_suite.log"

if [ "$console_level" = "debug" ]; then
    "$@" 2>&1 | tee "$raw"
    status=${PIPESTATUS[0]}
else
    # Drops the runner's DEBUG lines: "<date> <time> DEBUG ...", the level possibly wrapped in color codes
    esc=$'\e'
    "$@" 2>&1 | tee "$raw" | grep --line-buffered -vE "^[^ ]+ [^ ]+ (${esc}\[[0-9;]*m)*DEBUG"
    status=${PIPESTATUS[0]}
fi

if ! node "$workspace/support/chip-testing/dist/esm/evidence/split-chip-suite-log-cli.js" "$raw" \
    --root "$root" --group "$group" --chip-ref "$(cat "$workspace/support/chip/sha.txt" 2>/dev/null)"; then
    echo "::warning::Could not split the CHIP test output of $group into per-test evidence"
fi

exit "$status"
