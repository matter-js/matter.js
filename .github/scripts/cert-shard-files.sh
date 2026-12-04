#!/usr/bin/env bash
# @license
# Copyright 2022-2026 Matter.js Authors
# SPDX-License-Identifier: Apache-2.0

# Prints the cert spec files that belong to one shard of one test-cert leg, one path per line,
# relative to support/chip-testing.
#
# Usage: cert-shard-files.sh <shard index, 1-based> <shard count> <controller> <device> [long]
#
# "long" selects the weights of a run with MATTER_CERT_LONG_RUNNING, whose real-time steps make some
# files take minutes longer.
#
# Shards are balanced by expected run time. cert-shard-weights.tsv holds the seconds a slow spec file
# takes, with one column per <controller>/<device> leg and run kind; every file it does not list, or
# lists as "-" for this column, counts FALLBACK_SECONDS. Files are placed slowest first, each into the shard with the
# least time so far. Adding, removing or reweighting a file can move other files to another shard.
# Every file belongs to exactly one shard.

set -euo pipefail

FALLBACK_SECONDS=10

index=${1:?shard index missing}
count=${2:?shard count missing}
controller=${3:?controller missing}
device=${4:?device missing}
case "${5:-}" in
  "") leg="$controller/$device" ;;
  long) leg="$controller/$device/long" ;;
  *) echo "The fifth argument is \"long\" or absent, got '$5'" >&2; exit 2 ;;
esac

case "$index$count" in
  *[!0-9]*) echo "Shard index and count must be positive integers, got '$index' and '$count'" >&2; exit 2 ;;
esac
if [ "$index" -lt 1 ] || [ "$index" -gt "$count" ]; then
  echo "Shard index $index is outside 1..$count" >&2
  exit 2
fi

weights="$(cd "$(dirname "$0")" && pwd)/cert-shard-weights.tsv"
cd "$(dirname "$0")/../../support/chip-testing"

find test/cert -name '*.test.ts' | LC_ALL=C sort | awk \
  -v leg="$leg" -v fallback="$FALLBACK_SECONDS" -v weights="$weights" '
  BEGIN {
    while ((getline line < weights) > 0) {
      if (line ~ /^#/ || line == "") continue
      n = split(line, cell, "\t")
      if (column == "") {
        for (i = 2; i <= n; i++) if (cell[i] == leg) column = i
        if (column == "") { print "No column for leg " leg " in " weights > "/dev/stderr"; failed = 1; exit 2 }
        continue
      }
      if (cell[column] != "-" && cell[column] !~ /^[0-9]+$/) {
        print "Weight \"" cell[column] "\" of " cell[1] " for " leg " is not whole seconds or -" > "/dev/stderr"
        failed = 1
        exit 2
      }
      if (cell[column] != "-") seconds[cell[1]] = cell[column]
      listed[cell[1]] = 1
    }
    if (column == "") { print "No header row in " weights > "/dev/stderr"; failed = 1; exit 2 }
  }
  { found[$0] = 1; print ($0 in seconds ? seconds[$0] : fallback) "\t" $0 }
  END {
    if (failed) exit 2
    for (file in listed) if (!(file in found)) {
      print file " is in " weights " but is not a spec file" > "/dev/stderr"
      exit 2
    }
  }
' | LC_ALL=C sort -t$'\t' -k1,1nr -k2,2 | awk -F'\t' -v index_="$index" -v count="$count" '
  BEGIN { for (i = 1; i <= count; i++) load[i] = 0 }
  {
    lightest = 1
    for (i = 2; i <= count; i++) if (load[i] < load[lightest]) lightest = i
    load[lightest] += $1
    if (lightest == index_) print $2
  }
' | LC_ALL=C sort
