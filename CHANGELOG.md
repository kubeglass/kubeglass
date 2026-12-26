# Changelog

All notable changes to KubeGlass are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each release's notes, with every change it includes, are on the
[Releases page](https://github.com/kubeglass/kubeglass/releases).

## [Unreleased]

## [1.1.2] - 2026-12-26

### Fixed

- In the demo, a Deployment says how long it has been available or down, as
  on a cluster, so Needs attention lists the newest problem first:
  search-indexer, down since it was made 5 minutes ago, was last, with no
  time.

## [1.1.1] - 2026-12-25

### Added

- A copy installed from Homebrew's formula, built from source (the formula for
  homebrew/core is in `packaging/homebrew`), is told to update with
  `brew upgrade kubeglass`. A copy from the tap's cask still gets
  `brew upgrade kubeglass/tap/kubeglass`.

### Changed

- The release binaries and the container image build the UI with Node.js 26,
  the active LTS line, instead of 24. CI tests the UI on Node 22, 24 and 26,
  each line `web/package.json` allows.

### Security

- es-toolkit, which the UI's charts use, is 1.54.0, with the fix for
  [GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877) in
  its `template` function. KubeGlass doesn't call `template`, and the built UI
  doesn't contain it.

## [1.1.0] - 2026-12-21

### Added

- Admins see when a newer KubeGlass is out: a banner, an item in the user menu
  and a row in Settings › About, which has a Check now button. Its dialog gives
  the commands that update this copy the way it was installed (Homebrew, the
  Helm chart, Docker, a Kubernetes Deployment, a .deb, .rpm or .apk package, or
  a binary), each with a copy button. KubeGlass asks GitHub's releases API once
  a day; the request carries KubeGlass's version and commit in its User-Agent
  and nothing about your clusters. Turn it off with `KUBEGLASS_UPDATE_CHECK=false`,
  the Helm value `config.updateCheck: false`, or Settings › Server.

### Fixed

- The 500 response to a request that made KubeGlass panic no longer names a
  function inside KubeGlass. Its `requestId` finds the stack in the server's log.

### Security

- In `oidc` mode, ID tokens signed with an RSA key under 2048 bits are refused,
  as NIST's minimum for RSA through 2030 requires. Go itself accepts keys from
  1024 bits. An identity provider that signs with a smaller key has to move to a
  larger one; KubeGlass logs each key it skips.

## [1.0.1] - 2026-12-21

### Fixed

- The Helm chart in `oci://ghcr.io/kubeglass/charts` is signed with cosign and
  has build provenance, as the image has. The 1.0.0 chart was published without
  either.

## [1.0.0] - 2026-12-21

The first release. [README.md](README.md) lists what KubeGlass does, and the
[documentation](https://kubeglass.com/docs/) covers installing, configuring and
using it.

[Unreleased]: https://github.com/kubeglass/kubeglass/compare/v1.1.2...HEAD
[1.1.2]: https://github.com/kubeglass/kubeglass/releases/tag/v1.1.2
[1.1.1]: https://github.com/kubeglass/kubeglass/releases/tag/v1.1.1
[1.1.0]: https://github.com/kubeglass/kubeglass/releases/tag/v1.1.0
[1.0.1]: https://github.com/kubeglass/kubeglass/releases/tag/v1.0.1
[1.0.0]: https://github.com/kubeglass/kubeglass/releases/tag/v1.0.0
