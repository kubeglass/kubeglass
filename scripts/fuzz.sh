#!/usr/bin/env bash
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.
#
# Fuzzes every Go fuzz target for a while each: FUZZTIME, 30s unless given.
# go test -fuzz takes one target in one package at a time, so this finds
# them and runs each in turn. A failing input is saved under the package's
# testdata/fuzz, where plain go test runs it from then on. Run from the
# repository root: make fuzz.
set -euo pipefail

fuzztime="${FUZZTIME:-30s}"
count=0
# Packages with a fuzz target, found from the source to skip compiling the rest.
for dir in $(grep -rl --include='*_test.go' '^func Fuzz' internal cmd 2>/dev/null | xargs -n1 dirname | sort -u); do
  for target in $(go test -list '^Fuzz' "./$dir" | grep '^Fuzz'); do
    echo "--- ./$dir $target ($fuzztime)"
    go test -run '^$' -fuzz "^${target}\$" -fuzztime "$fuzztime" "./$dir"
    count=$((count + 1))
  done
done

if [ "$count" -eq 0 ]; then
  echo "No fuzz targets found" >&2
  exit 1
fi
echo "Fuzzed $count targets for $fuzztime each"
