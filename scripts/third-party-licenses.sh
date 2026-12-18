#!/bin/sh
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.

# Copies the license and NOTICE files of every Go module in the kubeglass
# binary into a directory (default third_party), for each OS the release
# builds, so release archives and the image carry them. Modules under the
# MPL also get their source, as that license asks.
#
#   scripts/third-party-licenses.sh [DIR]
set -eu

out=${1:-third_party}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

GOBIN="$work/bin" go install github.com/google/go-licenses/v2@v2.0.1

rm -rf "$out"
mkdir -p "$out"
for os in linux darwin windows; do
  # Its warnings about assembly files are about the modules' source, not their licenses.
  GOOS=$os "$work/bin/go-licenses" save ./cmd/kubeglass --save_path="$work/$os" \
    --ignore github.com/kubeglass/kubeglass 2>"$work/$os.log" || { cat "$work/$os.log" >&2; exit 1; }
  # go-licenses saves files read-only; the next OS's copy overwrites them.
  chmod -R u+w "$work/$os"
  cp -R "$work/$os/." "$out/"
done
echo "third-party licenses: $(find "$out" -type f | wc -l | tr -d ' ') files in $out"
