# Contributing to KubeGlass

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](.github/CODE_OF_CONDUCT.md). Report unacceptable behavior to [conduct@kubeglass.com](mailto:conduct@kubeglass.com).

## Sign off your commits

Contributions are accepted under the [Developer Certificate of Origin](https://developercertificate.org/). Add a `Signed-off-by` line to each commit with `git commit -s`. CI checks every commit in a pull request for it.

## Finding something to work on

Issues labeled [`good first issue`](https://github.com/kubeglass/kubeglass/labels/good%20first%20issue) or [`help wanted`](https://github.com/kubeglass/kubeglass/labels/help%20wanted) are a good start. Comment on the issue before you begin so two people don't do the same work. A draft pull request is a fine way to ask for early feedback, and [Discussions](https://github.com/kubeglass/kubeglass/discussions) are open for questions.

## Setting up

You need Go 1.27.5 or later, Node.js 22.22.2 or a later 22.x, 24.15 or a later 24.x, or 26 and later, and a cluster to test against (kind, k3d or minikube work). `make lint` also needs [golangci-lint](https://golangci-lint.run/welcome/install/).

```bash
git clone https://github.com/kubeglass/kubeglass.git
cd kubeglass
cd web && npm ci && cd ..

make dev      # backend on :8090
make dev-ui   # UI on :3000, proxying the API to :8090
```

`make demo` runs the built binary with sample data if you don't want to touch a cluster.

## Checks

```bash
make test     # Go tests with the race detector
make test-ui  # UI unit tests (Vitest)
make e2e      # Playwright tests against the UI dev server
make fuzz     # each Go fuzz target for 30s (FUZZTIME=2m make fuzz for longer)
make lint     # golangci-lint and ESLint (no warnings allowed)
make vuln     # govulncheck
make check    # everything CI runs, except e2e, fuzzing and the image build
```

CI fuzzes each target for 30 seconds on every pull request and push to main. A failing input lands in the package's `testdata/fuzz` directory (CI keeps it as the `fuzz-failures` artifact); commit it with the fix, and plain `go test` runs it from then on.

Run `make check` before you push.

## Pull requests

- Keep each pull request to one change.
- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `ci:`, `chore:`).
- Say what changed and why in the description, and link the issue (`Fixes #123`).
- Add or update tests for behavior you change.
- A pull request merges once a maintainer has approved it, its branch is up to date with main, and the checks [.github/rulesets/main.json](.github/rulesets/main.json) requires have passed: each job of CI, CodeQL and dependency review. The macOS Homebrew build runs too but isn't required, because GitHub sometimes has no macOS runner for it.

## Go

- Follow [Effective Go](https://go.dev/doc/effective_go) and the [Go code review comments](https://go.dev/wiki/CodeReviewComments).
- Pass `context.Context` through anything that talks to the API server.
- Handlers get Kubernetes clients from the request (`km.Request(ctx)`), so calls run as the signed-in user on their selected cluster. Don't use a shared client for user requests.
- Log with zerolog, not `fmt.Print` or `log`.
- Exported identifiers need doc comments.
- Validate input at the API boundary, and use `crypto/rand` for anything security-related.

## TypeScript and React

- Function components and hooks. Clean up timers, subscriptions and listeners in the effect's return.
- No `any`; use `unknown` and narrow it.
- No `console.log` in committed code.
- Interactive elements must work with the keyboard and have accessible names.
- Treat everything from the cluster as untrusted when you render it.

### UI text

All user-facing text lives in `web/src/i18n/locales/en.json`. Use `t("namespace.key", { params })` from `@/i18n`, or `<Trans>` when the message contains elements such as `<code>` or a link. Keep each sentence in one message so translators can reorder it, and use `_one` / `_other` keys for counts instead of adding an "s".

`node scripts/i18n.mjs scan` (from `web/`) lists hard-coded strings, and `node scripts/i18n.mjs keys` reports keys missing from `en.json` or out of sync in the other locales. New keys can ship in English only; other locales fall back to English until someone translates them.

### How the UI is put together

There are no pages per kind. Every kind, built-in or custom, is an entry in the kind registry (`web/src/kinds`), and one list page and one detail page serve them all at `/resources/<kind>`. Built-in kinds are listed in `web/src/kinds/builtin.ts`, with hand-written columns and actions in `web/src/kinds/columns/`; kinds found through discovery, and any kind without hand-written columns, show the API server's printer columns. Status, tone and problem text come from the server's summaries (`internal/status`), so the UI translates codes instead of working out status itself. To make KubeGlass understand an operator's custom resources, add a rule to `internal/status`; kinds whose `Ready`, `Available`, `Healthy` or `Synced` condition goes False are already covered.

The sidebar, hub tabs and command palette all read `web/src/lib/navigation.ts`. People bookmark and share addresses, so a page that moves after a release needs a redirect route from its old address in `web/src/AppRoutes.tsx`; an address no route matches shows the not-found page.

[web/README.md](web/README.md) covers the UI's layout and conventions, and [web/ARCHITECTURE.md](web/ARCHITECTURE.md) the kind registry, the list and detail pages and navigation in more detail.

## MCP tools

The MCP server's tools are a table in `internal/mcp/tools.go`. Each tool maps to a read-only KubeGlass API route. The tests check that every tool's path is a real route and that no tool changes anything.

## Security

- Never commit secrets or tokens, including in test fixtures.
- Run `make vuln` when you add or update Go dependencies.
- Report vulnerabilities privately; see [SECURITY.md](.github/SECURITY.md).

## Releases

A release starts with a commit on `main` that names its version, 1.2.3 here: `version` and `appVersion` in `deploy/helm/kubeglass/Chart.yaml`, a `## [1.2.3] - YYYY-MM-DD` section in `CHANGELOG.md` with the date the tag gets (in UTC) and a `[1.2.3]:` link to its release page, the major version that `deploy/argocd/application.yaml` tracks, and `HIGHLIGHTS_VERSION` in `web/src/components/layout/WhatsNewBanner.tsx` when its highlights are this release's. `make release-check` checks that they agree. Then tag that commit with an annotated tag, `git tag -a v1.2.3 -m "KubeGlass 1.2.3"`, and push the tag; the website takes the release's date from it.

Pushing a `v*` tag on `main` runs the release workflow. CI runs first, and `scripts/check-release.sh` stops the release when the tag isn't the version the commit names. It builds binaries and Linux packages (deb, rpm, apk) with GoReleaser, pushes a signed multi-arch image to `ghcr.io/kubeglass/kubeglass` with build provenance, publishes the Helm chart to `oci://ghcr.io/kubeglass/charts`, signed and with build provenance as the image is, and writes the Homebrew cask to kubeglass/homebrew-tap. The archives and the image carry the licenses and notices of the Go modules and npm packages in the binary: `scripts/third-party-licenses.sh` collects the Go ones, and the UI build writes `third-party-licenses.txt`.

`packaging/homebrew/kubeglass.rb` is the formula for homebrew/core, which builds KubeGlass from the release's source tarball so that `brew install kubeglass` works without the tap. Once a release is out, set its `url` and `sha256` to that release's tarball (`curl -fsSL https://github.com/kubeglass/kubeglass/archive/refs/tags/v1.2.3.tar.gz | shasum -a 256`). `scripts/brew-formula-check.sh` builds, tests and audits it from each checkout: CI's Homebrew formula job runs it on Linux, and the Homebrew formula on macOS workflow on macOS.

The cask goes to the tap over SSH with a deploy key that can write to that repository and nothing else. Its private key is the `HOMEBREW_TAP_KEY` Actions secret; to replace it, run `ssh-keygen -t ed25519 -N '' -f tapkey`, add the public half with `gh repo deploy-key add tapkey.pub -R kubeglass/homebrew-tap --allow-write` (the organization has to allow deploy keys), run `gh secret set HOMEBREW_TAP_KEY -R kubeglass/kubeglass < tapkey`, and delete both files.

The macOS binaries are signed with a Developer ID Application certificate of Apple team 3RR6Z399V4 and notarized, so macOS opens them from the Homebrew cask and from the archives as they are. The release needs these Actions secrets and stops before building anything when one is missing.

- `MACOS_SIGN_P12` and `MACOS_SIGN_PASSWORD`: the certificate and its private key exported as a `.p12` file, base64-encoded (`base64 -i cert.p12 | pbcopy`), and the export password. The team's Account Holder creates the certificate in Xcode (Settings › Accounts › Manage Certificates › Developer ID Application) or at developer.apple.com.

  The `.p12` must hold the whole chain: the certificate, Apple's Developer ID Certification Authority (G2) and Apple Root CA. A Keychain export usually leaves the root out, and GoReleaser's signer (quill) then writes a designated requirement the binary can't meet: Gatekeeper still accepts it, but `codesign --verify --strict` fails and so do tools that identify the binary by it. The release stops before signing when the root is missing. To build the `.p12` from the key and certificate, with the two CA certificates from [Apple's certificate authority page](https://www.apple.com/certificateauthority/) or, for the root, `security find-certificate -c "Apple Root CA" -p /System/Library/Keychains/SystemRootCertificates.keychain`:

  ```sh
  cat DeveloperIDG2CA.pem AppleRootCA.pem > chain.pem
  openssl pkcs12 -export -inkey developerid.key -in developerid.pem -certfile chain.pem \
    -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 -out developerid.p12
  ```
- `MACOS_NOTARY_ISSUER_ID`, `MACOS_NOTARY_KEY_ID` and `MACOS_NOTARY_KEY`: an App Store Connect API team key (Users and Access › Integrations › App Store Connect API) with the Developer role, its issuer ID and key ID, and the downloaded `.p8` file, base64-encoded.

After a signed release, `codesign -dv --verbose=2 kubeglass` names the team, `codesign --verify --strict kubeglass` says it satisfies its designated requirement, and `spctl --assess --type install -v kubeglass` says it is accepted as a notarized Developer ID binary.

To try a release without publishing anything, build the UI (`npm --prefix web run build`) and run `goreleaser release --snapshot --clean --skip=sign,sbom` with the same environment variables (paths to the `.p12` and `.p8` work as well as their base64 contents). It builds every archive and Linux package, signs and notarizes the macOS binaries and writes the cask to `dist/homebrew`. Its hooks compress the UI in place, so build the UI again before another run. `docker build .` and `helm package deploy/helm/kubeglass` cover the image and the chart.

## License headers

New source files start with:

```go
// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.
```

TypeScript and JavaScript files use the same two lines, CSS files put each line in `/* */` and shell scripts start each with `#`, after the `#!` line. A test (`cmd/kubeglass/license_header_test.go`) fails for a file without them.

## License

By contributing, you agree that your contribution is licensed under the project's [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-or-later). You also grant the copyright holders a perpetual, worldwide, non-exclusive, royalty-free license to relicense the project, including your contribution, under any OSI-approved open-source license (such as Apache 2.0) in the future.

The copyright holders reserve the right to relicense KubeGlass under a different OSI-approved open-source license (such as Apache 2.0) at any time. This keeps the project able to join an open-source foundation that requires a particular license.
