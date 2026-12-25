#!/usr/bin/env bash
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.
#
# Audits packaging/homebrew/kubeglass.rb, then builds it from this checkout
# the way homebrew/core builds it from a release's tarball, installs it and
# runs its test. CI runs it on Linux and macOS; it changes the local
# Homebrew (a tap named kubeglass-ci/local, and the formula installed), so
# run it there.
set -euo pipefail

# GitHub's Ubuntu runners have Homebrew in /home/linuxbrew, off the PATH.
if ! command -v brew > /dev/null && [[ -x /home/linuxbrew/.linuxbrew/bin/brew ]]; then
  eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"
fi

export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1
formula=packaging/homebrew/kubeglass.rb
tap=kubeglass-ci/local

brew tap-new --no-git "$tap" > /dev/null
# Homebrew 7 loads formulae from a tap it doesn't trust only to install
# them; audit and test need the tap trusted. This one is made here.
brew trust --tap "$tap"
dir=$(brew --repository "$tap")/Formula
cp "$formula" "$dir/kubeglass.rb"
# In a tap, brew style checks the file as a formula; given the path alone it
# holds it to the rules for Homebrew's own code, such as Sorbet sigils.
brew style "$tap/kubeglass"
brew audit --strict --formula "$tap/kubeglass"

# This checkout as a tarball named for the chart's version, which Homebrew
# reads the formula's version from, as it does from a release's tarball.
version=$(sed -n 's/^version: //p' deploy/helm/kubeglass/Chart.yaml)
work=$(mktemp -d)
tarball=$work/kubeglass-$version.tar.gz
git archive --format=tar.gz --prefix="kubeglass-$version/" HEAD > "$tarball"
sha=$(shasum -a 256 "$tarball" | cut -d ' ' -f 1)
sed -e "s|^  url .*|  url \"file://$tarball\"|" -e "s|^  sha256 .*|  sha256 \"$sha\"|" "$formula" > "$dir/kubeglass.rb"

brew install --build-from-source --formula "$tap/kubeglass"
brew test "$tap/kubeglass"
"$(brew --prefix)/bin/kubeglass" --version
