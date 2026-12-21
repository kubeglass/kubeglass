<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/logo-banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="web/public/logo-banner-light.svg">
    <img alt="KubeGlass" src="web/public/logo-banner-light.svg" width="480">
  </picture>
</p>

<p align="center">
  An open-source Kubernetes dashboard and web UI for every cluster in your kubeconfig, in one binary.
</p>

<p align="center">
  <a href="https://kubeglass.com/">kubeglass.com</a> ·
  <a href="https://kubeglass.com/docs/">Docs</a> ·
  <a href="https://kubeglass.com/demo/">Demo</a> ·
  <a href="https://github.com/kubeglass/kubeglass/releases">Releases</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href=".github/SECURITY.md">Security</a>
</p>

<p align="center">
  <a href="https://github.com/kubeglass/kubeglass/actions/workflows/ci.yml"><img src="https://github.com/kubeglass/kubeglass/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/kubeglass/kubeglass/releases"><img src="https://github.com/kubeglass/kubeglass/actions/workflows/release.yml/badge.svg" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL%20v3-blue.svg" alt="License"></a>
  <a href="https://www.bestpractices.dev/projects/18490"><img src="https://www.bestpractices.dev/projects/18490/badge" alt="OpenSSF Best Practices"></a>
</p>

<p align="center">
  <img alt="The KubeGlass Overview in demo mode: what needs attention in the cluster, worst first, with a crash-looping Deployment, a pod that can't pull its image and firing Alertmanager alerts, next to node and pod counts and recent changes" src=".github/images/dashboard.webp" width="960">
</p>

KubeGlass is an open-source Kubernetes dashboard that you run on your computer or in a cluster. It reads your kubeconfig and gives you a web UI for the clusters in it: what needs attention, every kind of resource, logs, a terminal, change history, access, Helm, GitOps and drift. The Go server embeds the frontend and a bbolt database, so there is nothing else to install. Run it on your laptop against your own credentials, or deploy it in a cluster and let each person sign in with their own identity.

How it compares, with sources: [Headlamp](https://kubeglass.com/docs/compare/headlamp/), [k9s](https://kubeglass.com/docs/compare/k9s/), [Lens, OpenLens and Freelens](https://kubeglass.com/docs/compare/lens/), [Radar](https://kubeglass.com/docs/compare/radar/), [Kubernetes Dashboard](https://kubeglass.com/docs/compare/kubernetes-dashboard/), [Octant](https://kubeglass.com/docs/compare/octant/), [Portainer](https://kubeglass.com/docs/compare/portainer/) and [Rancher](https://kubeglass.com/docs/compare/rancher/). Kubernetes Dashboard was archived on 21 January 2026; [moving from it](https://kubeglass.com/docs/compare/moving-from-kubernetes-dashboard/) takes a Helm install and the same tokens.

## Features

- An Overview that leads with what needs attention: every object with a problem, errors first and then the newest, with the reason in plain words and the cluster's own message. Crash-looping pods are rolled up to their workload, the change made just before a problem is on it, and the other clusters in your kubeconfig show their problem counts. On a quiet day it shows rollouts under way and what is getting worse.
- Fixes where problems show: revert the change before a problem, raise a memory limit, change requests or an image, roll back, run a CronJob now or sync an Argo CD application, after a dry run or a confirmation.
- One list for every kind, built-in or custom, under Resources: status and problems worked out by the server, live updates over watches, text and label filters, sorting, column choices saved per kind, bulk actions and k9s keys (`j`/`k`, `Enter`, `l` for logs, `s` for a shell, `y` for YAML, `d` to describe, Shift and a letter to sort). On a wide screen an object opens beside its list.
- The same detail page for every kind: what is wrong and why, checks for the likely cause, YAML editing with find and replace, a dry run and a diff (and a diff with what `kubectl apply` last sent), a Secret's or ConfigMap's values edited decoded, one key at a time, scaling, restarts, rollbacks, node cordon and drain, and a day of CPU and memory charts, with or without Prometheus.
- A log viewer that follows one pod or a workload's pods merged in time order, with text, regex and level filters, JSON expansion and the run before a restart.
- A map of a namespace, application or project, from Ingresses to the claims pods use, that marks the chain leading to a broken object.
- A command palette for objects, kinds and pages, by name, label, image, state or IP address (an address from a log line finds the pod, Service, node or Ingress that has it, and a node's name or IP finds the pods on it), with `:po kube-system`-style commands for every kind the cluster serves, `@` to switch cluster and `#` to switch namespace.
- Applications: workloads grouped by Helm release, Argo CD application or labels, each with a page for its problems, pods, logs, addresses and changes. Projects: a team's namespaces under one label, Headlamp's projects included. Helm releases with history, install, upgrade and rollback, a chart catalog, Argo CD and Flux applications, and Argo Rollouts.
- Timeline: what changed in workloads, Services, Ingresses, config and autoscalers, field by field, with the KubeGlass user who made the change, the cluster's events and an audit log. From the first launch it also lists the rollouts, Helm release revisions and config writes that the cluster's own records hold from before KubeGlass ran. A recorded change can be reverted after a dry run.
- Monitoring: pods that keep restarting, Alertmanager alerts and silences, rightsizing suggestions and PromQL. CPU and memory are columns of the Pods and Nodes lists.
- Security: best-practice checks, access for any user, group or ServiceAccount and who may do what, certificates, Trivy vulnerability reports, container images, and OPA Gatekeeper or Kyverno violations. Each namespace's Pod Security level is a column of the Namespaces list.
- Several clusters at once, from your kubeconfig (installed in a cluster, it shows that cluster): one list with each cluster's problems and the reason one doesn't answer, lists and search that cover several clusters, a color per cluster, production and read-only marks, a cross-cluster diff, drift detection against a reference cluster, and an upgrade check for the next Kubernetes version.
- A terminal for pod exec and node shells, with split panes, broadcast, session recording and command history, and a shell on your own computer with `--local-shell`. Beside it, the Files view browses a container's folders, downloads files and folders, and uploads files of up to 256 MiB, also into images without tar.
- Debug containers for pods whose image has no shell and pods that crash before you can look inside: from a pod's page or its problem, pick an image and the container to target, see the matching `kubectl debug` command, and get a shell and the Files view through it.
- A bell that lists the problems that started since you last looked, with optional toasts, a chime and desktop notifications.
- An extensions file for your own actions, keys, sidebar links, Grafana panels, list columns and palette names, with an import of your k9s plugins, hotkeys and aliases.
- An MCP server with 43 read-only tools, so AI clients can query your clusters through KubeGlass and preview an apply or a Helm upgrade as a dry run. On an object's page, Copy for AI puts its status, problems, events, the last log lines of failing containers and its YAML (without Secret values) on the clipboard as Markdown, and Ask your agent starts Claude Code, Codex or Gemini CLI on it in a terminal tab (with `--local-shell`).
- The UI is available in English, German, Spanish, French, Japanese, Korean, Portuguese and Chinese.

## Quick start

### Homebrew

```bash
brew install kubeglass/tap/kubeglass
kubeglass
```

KubeGlass opens <http://localhost:8090> in your browser with the clusters from your kubeconfig. If you don't have a cluster, `kubeglass --demo` runs with sample data.

### Docker

```bash
docker run --rm -p 127.0.0.1:8090:8090 \
  -v ~/.kube/config:/home/nonroot/.kube/config:ro \
  -v kubeglass-data:/home/nonroot/.kubeglass/data \
  ghcr.io/kubeglass/kubeglass:latest
```

`127.0.0.1:` keeps the port on your computer: with a bare `-p 8090:8090`, Docker publishes it on every network the computer is on, and anyone there would get your cluster access, since KubeGlass has no sign-in in its default `local` mode.

If your kubeconfig points at `127.0.0.1` (kind, minikube, k3d), use `--network host -e KUBEGLASS_BIND_ADDRESS=127.0.0.1` on Linux in place of `-p` (with the host's network, `-p` does nothing). On macOS and Windows, replace the address with `host.docker.internal`, and because kind's and minikube's certificates name `localhost` but not `host.docker.internal`, add `tls-server-name: localhost` to that cluster's entry in the kubeconfig.

### Helm

```bash
helm install kubeglass oci://ghcr.io/kubeglass/charts/kubeglass \
  --namespace kubeglass --create-namespace \
  --set config.authMode=local
kubectl -n kubeglass port-forward svc/kubeglass 8090:8090
```

That is for trying it: in `local` mode anyone who reaches KubeGlass gets its own access (read access, Secrets included, and a shell in any pod), so the chart's NetworkPolicy lets in no other pod but the one `helm test` runs, unless the chart exposes it with an Ingress or a `LoadBalancer` or `NodePort` Service. For a team, see [Running in a cluster](#running-in-a-cluster).

### From source

```bash
git clone https://github.com/kubeglass/kubeglass.git
cd kubeglass
make build
./bin/kubeglass
```

Building needs Go 1.27.5 or later and Node.js 22.22.2 or a later 22.x, 24.15 or a later 24.x, or 26 and later. `make build` compiles the UI first, gzips it and embeds it in the binary.

### Without a kubeconfig

If KubeGlass finds no usable kubeconfig, it starts in setup mode instead of exiting. The page shows commands to start a local cluster, a box to paste a kubeconfig, and a link to the demo. When a kubeconfig appears, KubeGlass picks it up and opens the Overview.

### A quick tour

The sidebar, from top to bottom:

| Item | What you find there |
|---|---|
| Overview | What needs attention, errors first and then the newest, the other clusters' problem counts and recent changes |
| Applications | Applications, Map, Helm releases, Chart catalog, GitOps and Rollouts |
| Projects | Namespaces grouped by team or product, with their applications, problems, changes and access |
| Resources | Every kind the cluster serves, in categories (Workloads, Network, Storage, Config, Access, Cluster, and custom resources by API group), at `/resources/<kind>` |
| Timeline | Changes, events and containers that stopped, in one list, and the Audit log |
| Monitoring | Restarts, Alerts, Rightsizing and PromQL |
| Security | Checks, Access, Certificates, Vulnerabilities, Images and Policies |
| Clusters | All clusters, Compare, Drift policies, Upgrade check, Port forwards (when KubeGlass runs on your computer) and Add cluster |
| Settings | Preferences for this browser and the server's settings, at the bottom |

Press `⌘K` (`Ctrl+K`) to search everything, or `:` to jump to a kind as in k9s (`:po`, `:deploy kube-system`, `:certificates`). In a list, `j` and `k` move, `Enter` opens, `l` shows logs and `s` opens a shell. The [quick start guide](https://kubeglass.com/docs/getting-started/quickstart/) goes further.

## Running in a cluster

The Helm chart creates a Deployment with one replica, a ServiceAccount with read access, permission to impersonate (outside `local` and `token` modes) and, in `local` mode only, `pods/exec`, and a NetworkPolicy.

Pick an authentication mode with `config.authMode`:

| Mode | Who the user is | Use it when |
|---|---|---|
| `impersonation` (chart default) | Read from headers set by a reverse proxy such as OAuth2 Proxy or Pomerium | You already have an auth proxy |
| `oidc` | Signed in on KubeGlass's sign-in page with your identity provider (Dex, Keycloak, Okta, Entra ID, Google...) | KubeGlass should handle sign-in itself |
| `token` | Whoever owns the Kubernetes token pasted on the sign-in page | People already sign in with tokens, as in Kubernetes Dashboard |
| `local` (binary default) | Nobody signs in; every visitor gets KubeGlass's own permissions | One person, on their own machine |

In `impersonation` and `oidc` modes every Kubernetes request runs as the signed-in user through impersonation, and in `token` mode with the person's own token, so people see and change only what their RBAC allows.

For `oidc`, register KubeGlass at your provider with the redirect URI `https://<your host>/auth/callback` and set the `oidc` values:

```bash
kubectl -n kubeglass create secret generic kubeglass-oidc --from-literal=client-secret=<secret>
helm install kubeglass oci://ghcr.io/kubeglass/charts/kubeglass \
  --namespace kubeglass \
  --set config.authMode=oidc \
  --set oidc.issuerURL=https://dex.example.com \
  --set oidc.clientID=kubeglass \
  --set oidc.clientSecretRef.name=kubeglass-oidc \
  --set oidc.redirectURL=https://kubeglass.example.com/auth/callback
```

The browser gets only an httpOnly session cookie; tokens stay on the server, encrypted in the data directory. The [sign-in guide](https://kubeglass.com/docs/guides/sign-in/) has the steps for each provider, the claims and prefixes, and token mode.

Adding or removing clusters and changing server settings from the UI is limited to admins. List them with `config.adminUsers` and `config.adminGroups` (or `KUBEGLASS_ADMIN_USERS` and `KUBEGLASS_ADMIN_GROUPS`). When both are empty, nobody can make those changes from the UI, and you manage them with Helm. In `local` mode the one user is the admin.

Before other people use it:

- With `impersonation`, set `config.trustedProxies` (`KUBEGLASS_TRUSTED_PROXIES`) to the addresses your proxy's requests come from, and `networkPolicy.ingressFrom` to its namespace, so nobody else can send the identity headers: a proxy in the cluster gets its address from the pod range, which every pod has an address in. The proxy must replace those headers when a client sends them. KubeGlass won't start in that mode without trusted proxies, and a new install fails without `ingressFrom`.
- List the users and groups KubeGlass may impersonate in `rbac.impersonation.resourceNames`.
- Terminate TLS at your ingress or proxy.
- Leave `KUBEGLASS_ENABLE_NODE_SHELL` off unless you need node shells. They start privileged pods.
- Give the data directory a PersistentVolumeClaim (`persistence.existingClaim`) if you want drift policies and results, the change history and sign-ins to survive restarts. In `oidc` and `token` modes, also keep the session key in a Secret (`session.keySecretRef`).

KubeGlass serves Prometheus metrics at `/metrics`. The chart can create a ServiceMonitor and a PrometheusRule.

## Configuration

Settings come from `KUBEGLASS_*` environment variables or a config file: the one `--config` names, else `kubeglass.yaml` in `~/.kubeglass/`, else in `/etc/kubeglass/` (not the working directory). Everything has a default. The command line has a few flags of its own: `--context`, `--namespace` (`-n`), `--kubeconfig`, `--config`, `--port`, `--base-path`, `--no-browser`, `--read-only`, `--local-shell`, `--verbose`, `--demo`, `--version` and `--healthcheck`, and a kind or object to open, as in `kubeglass deploy -n shop`.

| Variable | Default | What it does |
|---|---|---|
| `KUBEGLASS_PORT` | `8090` | HTTP port |
| `KUBEGLASS_BIND_ADDRESS` | `127.0.0.1` with `local` auth, otherwise all interfaces | Address to listen on. The container image sets `0.0.0.0` |
| `KUBEGLASS_AUTH_MODE` | `local` | `local`, `oidc`, `token` or `impersonation` |
| `KUBEGLASS_ADMIN_USERS`, `KUBEGLASS_ADMIN_GROUPS` | empty | Users and groups who may add clusters and change settings from the UI |
| `KUBEGLASS_TRUSTED_PROXIES` | empty | CIDRs or addresses allowed to send identity headers in `impersonation` mode. An entry that is neither stops KubeGlass at startup |
| `KUBEGLASS_OIDC_ISSUER_URL`, `KUBEGLASS_OIDC_CLIENT_ID`, `KUBEGLASS_OIDC_REDIRECT_URL` | empty | For `oidc` mode: the provider, KubeGlass's client ID, and the registered redirect URI ending in `/auth/callback`. Without the redirect URI, browser sign-in is off and only bearer tokens work |
| `KUBEGLASS_OIDC_CLIENT_SECRET` | empty | The client secret; leave it empty for a public client |
| `KUBEGLASS_OIDC_SCOPES` | `openid profile email` | Scopes asked for at sign-in |
| `KUBEGLASS_OIDC_USER_CLAIM`, `KUBEGLASS_OIDC_GROUPS_CLAIM` | `sub`, `groups` | ID token claims for the user and groups; `KUBEGLASS_OIDC_USERNAME_PREFIX` and `KUBEGLASS_OIDC_GROUPS_PREFIX` go in front |
| `KUBEGLASS_SESSION_KEY` | generated | Key that encrypts sign-in sessions in the data directory |
| `KUBEGLASS_LOGOUT_URL` | empty | Where "Sign out" sends the browser behind a sign-in proxy |
| `KUBEGLASS_PROMETHEUS_URL` | found in the cluster | Prometheus for metric history. Falls back to metrics-server |
| `KUBEGLASS_ALERTMANAGER_URL` | found in the cluster | Alertmanager for firing alerts and silences |
| `KUBEGLASS_DATA_DIR` | `~/.kubeglass/data` | Where the bbolt database lives |
| `KUBEGLASS_READ_ONLY` | `false` | Refuse every change, shell and port forward, whatever RBAC allows. Same as `--read-only` |
| `KUBEGLASS_ENABLE_NODE_SHELL` | `false` | Allow node shells |
| `KUBEGLASS_ENABLE_LOCAL_SHELL` | `false` | Offer a shell on this computer, in `local` auth mode outside a cluster. Same as `--local-shell` |
| `KUBEGLASS_EXTENSIONS_FILE` | `~/.kubeglass/extensions.yaml` | Actions, list columns and palette names for the UI |
| `KUBEGLASS_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `KUBEGLASS_UPDATE_CHECK` | `true` | Once a day, ask GitHub whether a newer release is out and show admins how to update. Only release builds check, and the request carries nothing about your clusters |

The [configuration reference](https://kubeglass.com/docs/reference/configuration/) lists every setting. A few of them (log level, Prometheus and Alertmanager URLs, alert delivery and the update check) can also be changed in Settings while the server runs.

## MCP server

`kubeglass mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io/) server over stdio. It talks to a running KubeGlass and offers 43 read-only tools: what needs attention, listing and describing resources, logs, events, recent changes, RBAC checks, health scans, Helm releases, GitOps status and more, and dry-run previews of applying a manifest or upgrading a Helm release, which save nothing.

For VS Code, add `.vscode/mcp.json`:

```json
{
  "servers": {
    "kubeglass": { "type": "stdio", "command": "kubeglass", "args": ["mcp"] }
  }
}
```

For Claude Desktop, add the same command under `mcpServers`. It finds a KubeGlass running on the same computer by itself; for one on another machine, add `--url` (or `KUBEGLASS_URL`), and `--token` (or `KUBEGLASS_TOKEN`) when it uses `oidc` or `token` sign-in. The tools run with the same permissions as that KubeGlass session.

In local mode, listening on this computer only (the default), KubeGlass also serves the same tools over HTTP at `http://localhost:8090/mcp`, for clients that connect to a URL: `claude mcp add --transport http kubeglass http://localhost:8090/mcp`. See [MCP server](https://kubeglass.com/docs/guides/mcp/#over-http) for the other clients and when it is off.

## Development

```bash
make dev      # backend on :8090, rebuilds on change when air is installed
make dev-ui   # UI dev server on :3000, proxying the API to :8090
```

Other targets:

```
make build    # UI and binary into bin/
make run      # build and run against the current kubeconfig context
make demo     # build and run with sample data
make test     # Go tests with the race detector
make test-ui  # UI unit tests
make e2e      # Playwright tests
make lint     # Go and TypeScript linters
make check    # everything CI runs, except e2e and the image build
make image    # container image
make help     # all targets
```

### Layout

```
cmd/kubeglass/     entry point, demo and setup mode
internal/
  api/             REST handlers
  ws/              WebSocket hub, watches, logs, terminals
  k8s/             clients per user and cluster, discovery, provider detection
  auth/, session/, middleware/
  status/          each object's status and problem, for lists, watches and the Overview
  problems/        what needs attention in a cluster, rolled up to workloads
  changes/         the change recorder behind the Timeline and History, and undoing a change
  extensions/      the extensions file: actions, list columns and palette aliases
  rbac/, drift/, healthscan/, inventory/, gitops/, metrics/, alert/, audit/, podstatus/
  mcp/             MCP server
  store/           bbolt persistence
  frontend/        embedded UI build
web/               React, TypeScript and Vite (see web/README.md)
  src/kinds/       the kind registry: every kind's address, columns and actions
  src/pages/       ResourceListPage and ResourceDetailPage serve every kind
deploy/helm/       Helm chart
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Run `make check` before opening a pull request. The project follows the [Contributor Covenant Code of Conduct](.github/CODE_OF_CONDUCT.md).

The website and the docs at kubeglass.com are in a separate repository. To report a problem with a docs page, open an issue here.

[GOVERNANCE.md](GOVERNANCE.md) explains how decisions are made, [MAINTAINERS.md](MAINTAINERS.md) lists the maintainers, [ROADMAP.md](ROADMAP.md) has the plans, and [ADOPTERS.md](ADOPTERS.md) lists who uses KubeGlass. [ARCHITECTURE.md](ARCHITECTURE.md) describes how the server works and the [operations guide](https://kubeglass.com/docs/guides/operations/) how to run it in a cluster.

## Releases

Tagged releases build binaries for Linux, macOS and Windows, a multi-arch image at `ghcr.io/kubeglass/kubeglass`, the Helm chart at `oci://ghcr.io/kubeglass/charts/kubeglass` and a Homebrew cask. The image, the chart and the binaries' checksums are signed with cosign, and all of them have build provenance:

```bash
gh attestation verify oci://ghcr.io/kubeglass/kubeglass:latest --repo kubeglass/kubeglass
```

[Verifying a release](https://kubeglass.com/docs/architecture/security/#verifying-a-release) has the cosign commands.

The image is distroless and runs as a non-root user.

## Security

Report vulnerabilities to security@kubeglass.com, not in a public issue. See [SECURITY.md](.github/SECURITY.md).

## License

Copyright 2026 The KubeGlass Authors. Licensed under the [GNU Affero General Public License v3.0 or later](LICENSE).
