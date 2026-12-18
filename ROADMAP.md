# Roadmap

This is what the maintainers plan to work on next. It is not a schedule:
items move as priorities change, and any of them is open for discussion in
[GitHub Discussions](https://github.com/kubeglass/kubeglass/discussions) or an
issue. Released work is listed in [CHANGELOG.md](CHANGELOG.md).

## Features

- MCP over HTTP for a KubeGlass deployed in a cluster: today `/mcp` answers
  only in `local` mode, on this computer. In `oidc` mode it would take OAuth
  sign-in from the AI client, so each person's agent acts with their own
  RBAC.

Proposals are welcome in
[GitHub Discussions](https://github.com/kubeglass/kubeglass/discussions). A
feature request that says which problem it solves, and for whom, is the
easiest to plan.

## Quality

- Test the first-run experience (install, open the browser, find the
  clusters) on Linux and Windows as well as macOS.

## Project

- List the Helm chart on [Artifact Hub](https://artifacthub.io/).
- Earn the [OpenSSF Best Practices](https://www.bestpractices.dev/) passing
  badge.
- Add a second maintainer, preferably from another organization.
