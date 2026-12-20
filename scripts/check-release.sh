#!/usr/bin/env bash
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.
#
# Checks that the files naming the latest release agree: Chart.yaml's
# version and appVersion, the newest release in CHANGELOG.md and its link,
# and the major version the Argo CD example tracks; and that What's new's
# highlights are a release's. Given a tag (v1.2.3), also checks that they
# name that tag's release. CI runs it on every push, and on the tag before
# the release publishes anything. Run from the repository root:
# make release-check, or scripts/check-release.sh v1.2.3.
set -euo pipefail

chart=deploy/helm/kubeglass/Chart.yaml
argocd=deploy/argocd/application.yaml
fail() {
  echo "check-release: $*" >&2
  exit 1
}

version=$(sed -n 's/^version: *//p' "$chart")
app=$(sed -n 's/^appVersion: *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1/p' "$chart")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || fail "$chart: version '$version' isn't a version"
[[ $app == "$version" ]] || fail "$chart: appVersion '$app' isn't its version $version"

newest=$(sed -n 's/^## \[\([0-9][^]]*\)\].*/\1/p' CHANGELOG.md | head -n 1)
[[ $newest == "$version" ]] || fail "CHANGELOG.md: the newest release is '${newest:-none}', not $chart's $version"
grep -qxF "[$version]: https://github.com/kubeglass/kubeglass/releases/tag/v$version" CHANGELOG.md ||
  fail "CHANGELOG.md: no link [$version]: https://github.com/kubeglass/kubeglass/releases/tag/v$version"

highlights=$(sed -n 's/^export const HIGHLIGHTS_VERSION = "\(.*\)";$/\1/p' web/src/components/layout/WhatsNewBanner.tsx)
[[ -n $highlights ]] || fail "web/src/components/layout/WhatsNewBanner.tsx: no HIGHLIGHTS_VERSION"
grep -qx "## \[${highlights//./\\.}\] - .*" CHANGELOG.md ||
  fail "web/src/components/layout/WhatsNewBanner.tsx: HIGHLIGHTS_VERSION '$highlights' isn't a release in CHANGELOG.md"

tracks=$(sed -n 's/^ *targetRevision: *"\(.*\)" *$/\1/p' "$argocd")
[[ $tracks == "${version%%.*}.*" ]] || fail "$argocd: targetRevision '$tracks' isn't \"${version%%.*}.*\", the major version of $version"

if (($# > 0)); then
  [[ $1 == "v$version" ]] || fail "the tag $1 isn't v$version, the release $chart and CHANGELOG.md name"
fi
echo "check-release: $version${1:+, tag $1}"
