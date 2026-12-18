# KubeGlass architecture

KubeGlass is a Kubernetes web console: one Go binary that embeds the React UI and keeps its own state in a bbolt database.

The [architecture pages](https://kubeglass.com/docs/architecture/overview/) of the docs have diagrams of the whole system, the data flow and the security model.

## Overview

```
┌─────────────────────────────────────────────────────────────┐
│  Browser (React 19 SPA)                                     │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌───────────────┐  │
│  │ Zustand   │ │ TanStack │ │ xterm.js │ │ WebSocket     │  │
│  │ Stores    │ │ Query    │ │ Terminal │ │ Client        │  │
│  └──────────┘ └──────────┘ └──────────┘ └───────────────┘  │
└────────────────────────┬────────────────────────────────────┘
                         │ HTTPS / WSS
┌────────────────────────▼────────────────────────────────────┐
│  Go Binary (single process)                                 │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Middleware Stack                                     │   │
│  │  RequestID → Tracing → Logger → Recovery → HostGuard │   │
│  │  → Security → CORS → RateLimit → ETag → Compression  │   │
│  │  → Auth → Impersonation → ReadOnly → RequireAdmin    │   │
│  │  → CSRF → BodyLimit → Timeout → Session → Clients    │   │
│  │  → Audit                                             │   │
│  └──────────────────────────────────────────────────────┘   │
│  ┌──────────┐ ┌──────────┐ ┌──────────────┐                │
│  │ REST API │ │ WebSocket│ │ Static Files │                │
│  │ /api/v1  │ │ /ws      │ │ (embedded)   │                │
│  └──────────┘ └──────────┘ └──────────────┘                │
│                       │                                     │
│  ┌──────────┐ ┌───────▼──┐ ┌──────────┐ ┌──────────────┐   │
│  │ Session  │ │ K8s      │ │ bbolt    │ │ Circuit      │   │
│  │ Registry │ │ Manager  │ │ Store    │ │ Breaker      │   │
│  └──────────┘ └──────────┘ └──────────┘ └──────────────┘   │
└─────────────────────────────────────────────────────────────┘
                         │
              ┌──────────▼──────────┐
              │  Kubernetes API     │
              │  (Impersonated)     │
              └─────────────────────┘
```

## Command line

`cmd/kubeglass/main.go` has thirteen flags, an optional kind or object to open, and one subcommand:

| Invocation | What it does |
|---|---|
| `kubeglass` | Runs the server |
| `kubeglass KIND[/NAME]` | Opens that list or object instead of the Overview, as k9s does (`kubeglass deploy -n shop`, `kubeglass po/web-1`) |
| `--context NAME` | Opens that kubeconfig context; KubeGlass exits with the list of contexts when the kubeconfig doesn't have it |
| `--namespace NAME`, `-n NAME` | Opens that namespace |
| `--kubeconfig FILE` | Reads that kubeconfig instead of `$KUBECONFIG` or `~/.kube/config` |
| `--config FILE` | Reads that config file instead of `kubeglass.yaml` in `~/.kubeglass/`, else `/etc/kubeglass/` (`KUBEGLASS_CONFIG`) |
| `--base-path PATH` | Serves KubeGlass under that path, such as `/kubeglass` behind a shared ingress (`KUBEGLASS_BASE_PATH`) |
| `--port N` | Listens on port `N` (`KUBEGLASS_PORT`); without it KubeGlass takes 8090 or the next free port |
| `--no-browser` | Doesn't open a browser tab |
| `--read-only` | Refuses every change, shell and port forward (`KUBEGLASS_READ_ONLY`) |
| `--local-shell` | Offers a shell on this computer in the dock (`KUBEGLASS_ENABLE_LOCAL_SHELL`), in `local` auth mode outside a cluster only |
| `--verbose` | Prints the full log to the terminal instead of a log file |
| `--demo` | Serves the UI with built-in sample data; no cluster needed |
| `--version` | Prints version information |
| `--healthcheck` | Checks the local server's `/healthz` and exits (for container health checks) |
| `kubeglass mcp [--url URL] [--token TOKEN]` | Runs the MCP server over stdio (see [MCP server](#mcp-server)) |

Everything else is configured with `KUBEGLASS_*` environment variables or an optional `kubeglass.yaml`.

## Startup

`run()` in `cmd/kubeglass/main.go` starts the server in phases:

| Phase | What happens |
|-------|--------------|
| 1. Flags | `main()` reads the flags and turns `--demo`, `--port`, `--config`, `--base-path`, `--read-only` and `--local-shell` into their environment variables, and keeps the kind, context and namespace to open. `--version` and `--healthcheck` exit here, and `kubeglass mcp` runs the MCP server instead |
| 2. Config | Defaults, then the config file, then `KUBEGLASS_*` environment variables, via Viper (`internal/config`) |
| 3. Logging | zerolog. Started from a terminal outside a pod (and without `--verbose`), KubeGlass prints a short summary and writes the log to `{DataDir}/kubeglass.log`, keeping the previous run's as `kubeglass.log.1`; only errors reach the terminal. Otherwise it logs readable text to a terminal and JSON everywhere else (so always JSON in a pod). Settings saved from the Settings page are applied here |
| 4. Signals and listener | SIGINT and SIGTERM cancel the root context; OpenTelemetry tracing starts if `KUBEGLASS_OTEL_ENABLED=true`. The port is bound before any cluster is contacted. If it is taken by another KubeGlass, the new process prints that one's URL, opens it in the browser and exits; if it is taken by another program and `--port` wasn't given, KubeGlass tries the next ports |
| 5. Kubernetes client | `KubeManager` tries the in-cluster ServiceAccount, then the kubeconfig. With no usable kubeconfig, KubeGlass serves a setup screen until there is one |
| 6. API discovery | `ResourceDiscovery` caches the available APIs, including CRDs, and refreshes them in the background. Then the Prometheus metrics, the cluster health check (every `KUBEGLASS_HEALTH_INTERVAL`, 30s by default), an optional pprof listener on `localhost:6060` (`KUBEGLASS_ENABLE_PPROF`) and the bbolt store start |
| 7. HTTP server | Serves on the listener from phase 4 (`KUBEGLASS_PORT`, default 8090), with TLS if `KUBEGLASS_TLS_ENABLED` is set, then opens the browser. `shouldOpenBrowser` in `cmd/kubeglass/launch.go` skips that with `--no-browser`, `KUBEGLASS_NO_BROWSER` or `BROWSER=none`, and when there is no terminal, in a pod, over SSH, in CI, or on Linux without a display |
| 8. Shutdown | Waits for a signal or a fatal listener error, then shuts down |

In demo mode KubeGlass skips phases 5 and 6 and serves only the UI.

### Shutdown

`Server.Shutdown` in `internal/server/server.go` runs:

1. Close `stopCh` and cancel the server context, so background goroutines (rate-limiter cleanup, session cleanup and others) exit, and wait for them.
2. Close the API handler's subsystems: the alert manager and any port-forwards.
3. Close the OIDC validator's JWKS refresh.
4. Drain WebSocket connections with `wsHub.Drain()`, using half of the remaining time budget.
5. Save the usage history, then close the bbolt store.
6. Call `httpServer.Shutdown()` to stop accepting connections and finish in-flight requests.

`KUBEGLASS_DRAIN_TIMEOUT` (default 25s) bounds the whole shutdown. That fits inside Kubernetes' default 30-second grace period; the Helm chart sets `terminationGracePeriodSeconds: 60`.

## Authentication and sessions

### Auth modes

`KUBEGLASS_AUTH_MODE` sets how KubeGlass identifies the user. `AuthMiddleware` in `internal/middleware/middleware.go` runs on every `/api/` and `/ws/` request.

| Mode | Use case | How it works |
|------|----------|--------------|
| `local` | Your own machine | Every request is `local-user`, and KubeGlass uses the kubeconfig's credentials directly, so the kubeconfig user's RBAC applies. This is the binary's default |
| `oidc` | Sign-in with an identity provider | The browser's sign-in session (below), or a JWT bearer token in the `Authorization` header validated against the provider's JWKS. Needs `KUBEGLASS_OIDC_ISSUER_URL` and `KUBEGLASS_OIDC_CLIENT_ID` (or `KUBEGLASS_OIDC_AUDIENCE`); browser sign-in also needs `KUBEGLASS_OIDC_REDIRECT_URL`, and without it only bearer tokens work |
| `token` | People paste a Kubernetes token | The browser's sign-in session, or a bearer token, checked with a SelfSubjectReview. Requests carry that token (`k8s.WithUserToken`) instead of impersonating |
| `impersonation` | Behind an authenticating proxy | `X-Forwarded-User` and `X-Forwarded-Groups`, believed only from addresses in `KUBEGLASS_TRUSTED_PROXIES` |

Validated OIDC bearer tokens are cached by SHA-256 hash for one minute, up to 10,000 entries (`auth_cache_ttl`, `auth_cache_max`). A cleanup goroutine runs every 30 seconds. Bearer tokens longer than 16 KiB are rejected, in `oidc` and `token` modes alike (`middleware.CheckBearerToken`).

### Sign-in sessions

`internal/login` signs browsers in for `oidc` and `token` modes, under `/auth/`, outside the API middleware:

- `GET /auth/login` starts the OIDC authorization code flow: a new `state`, `nonce` and PKCE verifier are kept on the server, tied to the browser by a short-lived `kubeglass-login` cookie, and the browser goes to the provider with the configured redirect URI. `GET /auth/callback` checks the state, the cookie and RFC 9207's `iss`, exchanges the code (with the verifier and the client's credentials), and validates the ID token with `auth.OIDCValidator.ValidateIDToken`: signature, issuer, audience and `azp`, expiry, `iat` and nonce. `internal/auth/oidctest` is a provider for tests.
- `POST /auth/token` (token mode) checks a pasted token with the API server and keeps it in the session; it goes only to the cluster it was checked against.
- A session has a random 256-bit ID in the `kubeglass-auth` cookie (httpOnly, SameSite=Lax, `__Host-` and Secure over HTTPS). The ID token, refresh token or pasted token, the identity and a CSRF token are stored in the `login_sessions` bucket, sealed with AES-256-GCM under `session_key` (or `session.key` generated in the data directory), by the SHA-256 of the ID. A memory cache sits in front.
- `Manager.Authenticate` is the `SessionAuthenticator` that `AuthMiddleware` calls. It ends sessions after `session_max_age` idle or `session_lifetime`, refreshes the ID token shortly before it expires (one refresh at a time per session), and ends the session when the provider refuses. For requests that change something it requires a same-origin request (`http.CrossOriginProtection`) and the session's CSRF token in `X-CSRF-Token`; failures answer `401 sign_in_required` or `403 csrf_failed`, and WebSockets close with 4401. A session that ends tells `OnSessionEnd`, and the server closes the WebSockets opened with it (`ws.Hub.CloseSignIn`) with 4401 and the reason `signed_out` when the person signed out, `session_ended` otherwise; for a minute after, a socket of that session is refused at `Register` with the same code. Typing into a shell is use of the session as a request is: the terminal tells `ws.Hub.Used`, which at most every 30 seconds per socket calls `Manager.Touch` and marks the browser session (`session.Session.LastAccessedAt`) used, so a shell in a tab in the background isn't closed as idle while someone types in it. `Touch` never waits for the session's lock, and in `oidc` mode refreshes tokens that are due on a goroutine of its own (5 s at most), ending the session when the provider refuses. An ended entry is marked gone, and neither a request nor `Touch` that held it saves it again. Log streams and watches only receive and don't count, and neither does input that is only xterm's own replies (device attributes, cursor, focus and color reports).
- `POST /auth/logout` (a form post with the CSRF token) ends the session and, when the provider has an `end_session_endpoint`, answers with a page that posts the sign-out there, with the ID token as the hint in the form body. `GET /auth/session` tells the UI the mode, whether it is signed in, and the CSRF token.

### Browser sessions

`internal/session` gives each browser tab a session that holds its current cluster context, so two people (or two tabs) can look at different clusters at once.

- The session ID is a UUID. The UI keeps it in `sessionStorage` and sends it as `X-Session-ID`. When a request brings no ID, the server starts a session and sets the `kubeglass-session-id` cookie (HttpOnly, SameSite=Strict, Secure over HTTPS), which later requests without the header fall back to.
- Browsers can't set headers on a WebSocket, so the UI puts the session ID in the URL as `sid`, next to `ctx`, the cluster the tab shows (`web/src/lib/ws-url.ts`). Only `/ws/` routes read `sid` from the query (`session.WebSocketMiddleware`), and the request log and audit log replace its value with `redacted`.
- A request may name another cluster than its session's, with `X-KubeGlass-Cluster` or `cluster` on a WebSocket URL: lists that show several clusters load, watch and change each row on its own cluster that way, and the session stays where it is. A cluster that isn't in the kubeconfig is an error, never the session's cluster instead.
- `ws.SessionGuard` refuses a WebSocket whose `ctx` isn't its session's cluster: it closes the socket with code 4409 and the reason `context_mismatch: <session's cluster>`, and the UI moves the tab to that cluster. A socket can't show one cluster's objects, logs or shell under another cluster's name.
- A session belongs to the user who started it; groups don't count, since they change when someone signs in again. Another user who presents its ID, from a leaked URL say, gets a new session under a new ID.
- Each request names the cluster its tab shows in `X-KubeGlass-Context` (`ctx=` on a WebSocket). A session KubeGlass doesn't have (after a restart, or one it dropped) starts on that cluster when `api.SessionStartCheck` allows it: outside a cluster, a context in the kubeconfig whose clients can be built for the request's identity (a pasted token only works on its own cluster, Act As must be allowed there). When the session is on another cluster (it exists elsewhere, or a new one started on the default cluster), `api.ClientsMiddleware` answers `409 context_mismatch` with the session's cluster, and the UI moves the tab there. `PUT /api/v1/contexts/{name}/switch` passes, and the UI sends no context while a switch moves the session.
- IDs that aren't alphanumeric, `-` or `_`, or are longer than 128 characters, are replaced with a new one.
- The session middleware runs after authentication. `session.Registry` keeps up to 1,000 sessions in memory, and up to 100 for one signed-in user, who loses their own least recently used one first; otherwise the least recently used one goes when it is full. Without sign-in (`local-user`) only the 1,000 apply. Every 5 minutes it drops sessions idle for longer than `session_max_age` (default 4 hours).
- `Registry.SwitchContext()` changes the cluster for one session only.

Sessions aren't signed. The user comes from the sign-in session, bearer token or proxy headers on every request, and a session ID works only for the identity it belongs to.

## Kubernetes impersonation

Outside `local` mode, Kubernetes calls use [user impersonation](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#user-impersonation), so the API server applies the signed-in user's RBAC.

<details>
<summary>Impersonation flow (ASCII)</summary>

```
KubeGlass ServiceAccount
  → sets Impersonate-User: <userID>
  → sets Impersonate-Group: <group1>, <group2>
  → K8s API evaluates against user's RBAC rules
```

</details>

`api.ClientsMiddleware` (`internal/api/clients_middleware.go`) calls `k8s.ClientsFor()` (`internal/k8s/clients.go`) to build clients for the session's cluster, acting as the user. Impersonated clients are cached per context and identity for 10 minutes. REST handlers get them from the request context with `requestClientset()` and `requestDynamic()`; WebSocket handlers use `requestClients()` in `internal/ws/handler_common.go`.

"Act as…" works like `kubectl --as`. `ImpersonationMiddleware` reads the request, and before honoring it KubeGlass asks the API server whether the signed-in user may impersonate that user and each group (`internal/k8s/actas.go`). WebSockets pass it as the `as` and `asGroup` query parameters.

In `local` mode (and for requests with no user), `ClientsFor()` returns the shared clients built from the kubeconfig or ServiceAccount, with no impersonation headers. In `token` mode `ClientsActingAs()` builds clients from the person's token with none of KubeGlass's credentials (`rest.AnonymousClientConfig`), for the token's cluster only.

The ServiceAccount needs the `impersonate` verb on `users`, `groups` and `serviceaccounts`. The Helm chart grants it in `impersonation` and `oidc` modes; `rbac.impersonation.resourceNames` limits whom it may impersonate.

## Multi-tenancy

Several users can share one instance, each seeing what their own RBAC allows.

| Layer | Mechanism | Scope |
|-------|-----------|-------|
| Authentication | `oidc`, `token`, `impersonation` or `local` mode | User identity read on each request |
| Kubernetes reads and writes | `api.ClientsMiddleware` → `k8s.ClientsFor()` | Impersonates the user (or the "Act as…" identity); the API server enforces their RBAC |
| Data KubeGlass gathers itself | `canI()` and `clusterWide()` in `internal/api/access.go` | Search results, metrics and alerts are filtered by the user's access; caches are keyed per identity |
| Admin-only features | `RequireAdmin` middleware, `admin_users` and `admin_groups` | Drift detection, the audit log, adding clusters and changing settings use KubeGlass's own identity and are limited to admins |
| Cluster context | `session.Registry.SwitchContext()` | Per session, not server-wide |
| Runtime settings | `config.SettingsManager` | Server-wide, shared by everyone |
| WebSocket streams | Impersonated clients | Per user |
| Rate limiting | Per-IP token bucket | Users behind the same IP share a limit |

## WebSockets

`internal/ws/` handles the WebSocket endpoints:

| Path | Carries |
|---|---|
| `/ws/watch` | Watch events for one resource type, optionally in one namespace. Each watch starts with a `resource_watch_snapshot` of every object, and every object carries its status summary |
| `/ws/logs` | One container's log stream |
| `/ws/exec` | An interactive shell in a container |
| `/ws/local-shell` | A shell on the KubeGlass host, when enabled |

Each stream has a connection of its own.

### Connection model

<details>
<summary>Connection model (ASCII)</summary>

```
Hub ─── manages ──► Connection[]
                      │
                      ├── UserID                    (per-user connection cap)
                      ├── Channels map[string]bool  (RWMutex)
                      ├── lastPong int64             (atomic, heartbeat)
                      └── closed int32               (atomic, idempotent)
```

</details>

### Message envelope

Frames are JSON text:

```json
{
  "type": "resource_watch | log_stream | terminal_input | error | ping | pong",
  "sessionID": "...",
  "channel": "watch:<id> | logs:<id> | terminal:<id>",
  "payload": { },
  "timestamp": "2026-..."
}
```

### Heartbeat and limits

- The server pings every 30 seconds and closes a connection that hasn't answered within another 30.
- Each connection may send 100 messages per second, with bursts of 200.
- A message may be up to 1 MB (`SetReadLimit`).
- Terminals close after 30 minutes without input or output, with a warning at 24 minutes. Exec sessions in pods also end after 8 hours whatever their activity, with a warning 5 minutes before, and log streams after 8 hours.

### Metrics

- `kubeglass_ws_active_connections` (gauge)
- `kubeglass_ws_connections_total` (counter)
- `kubeglass_ws_messages_received_total` (counter)

## MCP server

KubeGlass has a built-in [Model Context Protocol](https://modelcontextprotocol.io/) server (`internal/mcp/`) with 43 read-only tools for AI clients such as VS Code Copilot Chat, Claude Desktop or any other MCP client.

`kubeglass mcp` runs as a separate process and speaks JSON-RPC over stdio. It calls a running KubeGlass server's REST API, at `--url` (default `KUBEGLASS_URL`, else the address a running KubeGlass wrote to `url` in its data directory or to `~/.kubeglass/url`, else `http://localhost:8090`), with `--token` (or `KUBEGLASS_TOKEN`) as the bearer token when that server uses `oidc` or `token` sign-in:

```
AI Client ←→ stdio (JSON-RPC) ←→ kubeglass mcp ←→ HTTP ←→ KubeGlass Server ←→ K8s API
```

In `local` auth mode, listening on this computer only, the server also serves the same tools at `/mcp` over Streamable HTTP, statelessly (`internal/server/mcp_http.go`). Their calls go to the server's own router in the same process (`mcp.NewInProcessClient`), through the same middleware as any API request. `/mcp` answers only requests from a loopback address, for a loopback host, with no proxy headers and no `Origin` from another site, and `404` in other auth modes or when the server listens beyond this computer:

```
AI Client ←→ HTTP POST /mcp ←→ KubeGlass Server ←→ in-process API request ←→ K8s API
```

| File | Purpose |
|------|---------|
| `internal/mcp/server.go` | MCP server lifecycle, HTTP client, health check |
| `internal/mcp/tools.go` | The tool list and the handler for each tool |
| `internal/mcp/http.go` | The Streamable HTTP handler and the in-process client `/mcp` uses |
| `cmd/kubeglass/main.go` | `runMCPServer()` entry point |

## Circuit breaker

`internal/k8s/circuit_breaker.go` tracks whether the Kubernetes API server is reachable, so subsystems back off during an outage instead of retrying in a tight loop. It follows the cluster the health check probes: the one KubeGlass started on (the kubeconfig's current context) or runs in. `KubeManager.CircuitBreakerFor` gives watches and log streams of that cluster the breaker, and those of other clusters none: they back off on their own, so an outage of the startup cluster doesn't pause them.

### States

| State | Value | Meaning |
|-------|-------|---------|
| `CircuitClosed` | 0 | The API server is reachable; calls go ahead |
| `CircuitOpen` | 1 | The API server is unreachable; callers skip calls or wait |

### Design

- The cluster health-check goroutine in `main.go` is the only writer. It calls `RecordSuccess()` and `RecordFailure()` every `KUBEGLASS_HEALTH_INTERVAL` (30 seconds). The circuit opens after 3 failed checks in a row, so one slow answer doesn't pause anything, and closes at the next check that passes.
- Everything else reads with `IsHealthy()`, an atomic load with no allocations.
- `WaitForRecovery()` returns a channel that closes when the circuit closes again.
- Log lines (component `circuit-breaker`) are throttled during long outages.

### Who checks it

| Subsystem | Behavior while the circuit is open |
|-----------|-------------------------------------|
| WebSocket resource watches and log streams of the cluster it follows | Wait for recovery before retrying; a log stream tells the browser it is waiting |
| API discovery refresh and RBAC analysis | Skip the call |

## Read-only mode and cluster marks

`--read-only` (`read_only`) makes `middleware.ReadOnly` refuse, with `403 read_only`, every API request that would change a cluster or KubeGlass's settings, and the WebSocket endpoints that run commands, which it closes with code 4423 so the UI can say why. GET, HEAD and OPTIONS pass, as do requests with `dryRun=true` and the POSTs that only read or compute (`internal/middleware/readonly.go`, `readOnlyAllowed`). The local shell is off in read-only mode.

Cluster marks are the user's (`web/src/lib/cluster-marks.ts`): production, read-only and a color per context. With sign-in and a data directory the server keeps them per user (`GET` and `PUT /api/v1/me/clusters`, the `user_cluster_settings` bucket); in `local` mode the browser keeps them. Production is guessed from the name (`prod`, `production` or `prd` as a word) until the user says otherwise; it makes confirmations name the cluster and asks for a typed name before deleting, draining or scaling to zero. For a cluster marked read-only the UI hides the actions that change it, turns off the dock's shells and sends `X-KubeGlass-Read-Only: 1` on its requests, except those that change KubeGlass itself (connect, contexts, settings, drift policies, Helm repositories). WebSocket URLs carry the mark as `ro=1` instead. The mark can only refuse more, so the server trusts it. A cluster's color comes from the user's pick or a hash of its name (`web/src/lib/cluster-colors.ts`), never red unless picked.

## Change recorder and undo

`internal/changes` records changes to Deployments, StatefulSets, DaemonSets, CronJobs, Services, Ingresses, ConfigMaps, Secrets and HorizontalPodAutoscalers with KubeGlass's own identity, through dynamic informers. `changes.Manager` starts a cluster's recorder the first time a request uses that cluster, stops it after 24 hours without use, and runs at most 16 at once, stopping the least recently used. Each cluster's `Log` keeps the latest 5,000 changes in memory and saves them to the store (`change_log`), so they survive a restart; who made a change through KubeGlass comes from the audit ring.

When a recorder starts, after its watches have synced, it adds what the cluster keeps of its past, back to the store's retention (`history.go`): a Deployment's ReplicaSets and a StatefulSet's or DaemonSet's ControllerRevisions give each revision and the pod template fields it changed, Helm's release records (read with Helm's storage driver, after a metadata-only list of its Secrets) give each revision of a release as a `HelmRelease` change (`helm.go`), and the managed fields of the ConfigMaps and Secrets pods read give when each was created and last written. These changes carry a `source` and, for revisions, a `revision`. The read picks the newest 1,000 before it works any out, reads the watched kinds from the recorder's synced stores, and reads a Helm record (which holds the whole chart) only for a revision it shows and the one before; the sync, the read and each list have time limits. While it runs, the recorder reads the revision each Helm record it sees written stands for. The log says whether the read is done and which records couldn't be read (`HistoryState`, sent as `history` with the changes). The `Log` keeps changes in time order and tells a seeded change from the same change seen by the recorder or read on an earlier start (`twins.go`): by revision (the recorder learns a rollout's from the Deployment), else by the pod template fields it set, else by the time the records say it was written, else within a minute, the closest in time. The newest seeded revision of a workload can be undone by going back to the template before it; its undo expects the whole current template, and a revert refuses an object with another UID than the change's (`409 replaced`).

For an update the recorder keeps an `Undo` (`undo.go`): a JSON merge patch from the object after the change back to the object before it, and the merge patch the other way, which says what the change set. Both cover labels, annotations and everything but status. For a delete it keeps the object as it was, without its cluster IP for a Service that had one. Secret values and ConfigMap values over 2,048 characters are kept only as hashes, so changes to them can't be undone (`noRevert` is `secret` or `large`); an undo over 64 KiB isn't kept either, and a log keeps at most 16 MiB of undos, dropping the oldest (`expired`). Changes an autoscaler made, and creations, have no undo. The API never sends `Undo` to the browser.

`POST /api/v1/namespaces/{namespace}/{resource}/{name}/revert?change=<id>` (`internal/api/changes_handlers.go`) reverts with the requesting user's clients. `changes.Revert` reads the object, checks that the fields the change set still hold those values (else `409 changed_since` with the paths), and sends the patch with the object's `resourceVersion`, so a write in between makes the API server refuse it. A deleted object is created again. `dryRun=true` runs it as a server-side dry run, which the UI shows before the real revert. The change is then marked `reverted`.

## Extensions file

`internal/extensions` serves one YAML file (`extensions_file`, default `~/.kubeglass/extensions.yaml`) at `GET /api/v1/extensions`: actions (a URL to open or a command to copy) for chosen kinds, extra list columns read from a field path, and aliases for the command palette's `:`. `Store.Get` looks at the file at most every 2 seconds and reads it again when its size or modification time changes; it parses it strictly, drops invalid entries and reports them in `problems`. The browser fills in the placeholders (`web/src/lib/extensions.ts`), URL-encoding values in URLs and quoting them as shell words in commands. The server never runs a command. The Helm chart's `extensions:` value becomes a ConfigMap mounted at `/etc/kubeglass/extensions.yaml`.

## Configuration

### AppConfig

Loaded once at startup with Viper. Environment variables override the config file, which overrides the defaults. The [configuration reference](https://kubeglass.com/docs/reference/configuration/) lists every setting.

Main groups:

- Server: `KUBEGLASS_PORT` (8090), `KUBEGLASS_BIND_ADDRESS`, `KUBEGLASS_ENV` (`development` or `production`)
- Auth: `KUBEGLASS_AUTH_MODE`, `KUBEGLASS_OIDC_*`, `KUBEGLASS_TRUSTED_PROXIES`, `KUBEGLASS_ADMIN_USERS`, `KUBEGLASS_ADMIN_GROUPS`
- TLS: `KUBEGLASS_TLS_ENABLED`, `KUBEGLASS_TLS_CERT`, `KUBEGLASS_TLS_KEY`
- Rate limiting: `KUBEGLASS_RATE_LIMIT` (100/s), `KUBEGLASS_RATE_BURST` (200), and for the namespaces of `GET /api/v1/per-namespace` a bucket of their own, `KUBEGLASS_RATE_BURST_PER_NAMESPACE` (1000)
- Shells: `KUBEGLASS_ENABLE_NODE_SHELL`, `KUBEGLASS_ENABLE_LOCAL_SHELL` (`--local-shell`), `KUBEGLASS_ENABLE_TMUX`, `KUBEGLASS_READ_ONLY` (`--read-only`)
- Extensions: `KUBEGLASS_EXTENSIONS_FILE`
- Data: `KUBEGLASS_DATA_DIR` (`~/.kubeglass/data` on your machine, `/var/lib/kubeglass/data` otherwise)

### Runtime settings

A few settings (log level, Prometheus and Alertmanager URLs and some others) can be changed on the Settings page while the server runs. They are defined in one list in `internal/config/settings.go`, and `config.SettingsManager` stores the overrides as JSON in `{DataDir}/config/settings.json`.

- With a kubeconfig on your own machine, admins can change any of them.
- In a cluster, a setting already set by an environment variable is locked, unless it is listed in `KUBEGLASS_UI_CONFIGURABLE`.
- Some settings take effect only after a restart; the API response says which.

## Persistence (bbolt)

The store in `internal/store/` is a bbolt database at `{DataDir}/kubeglass.db` (mode 0600). Startup deletes `{DataDir}/terminal-snapshots.bolt`, which KubeGlass doesn't use and which can hold local shells' scrollback.

### Buckets

| Bucket | Purpose |
|--------|---------|
| `drift_results` | Drift scan results |
| `drift_policies` | Drift policy definitions |
| `change_log` | Recorded changes, per cluster, each with what it takes to undo it |
| `change_log_started` | When recording began for each cluster |
| `login_sessions` | Sign-in sessions, sealed with AES-256-GCM, by the hash of their ID |
| `usage_history`, `usage_history_saved` | The CPU and memory KubeGlass samples from metrics-server, up to a day per cluster, and when each cluster's was saved; history not saved again for a day is deleted |
| `user_cluster_settings` | Each user's display names, default namespaces, production and read-only marks, colors and allowed namespaces by kubeconfig context; made when the first user saves |

When the store opens it deletes the buckets KubeGlass doesn't use (`retiredBuckets` in `internal/store/store.go`).

### Retention

Drift results and the change log are kept for 30 days (`drift_result_retention`) and pruned every hour (`drift_prune_interval`), in batches of 1,000.

## HTTP routes

<details>
<summary>Route groups (ASCII)</summary>

```
/                           → Embedded SPA (go:embed)
/healthz, /livez, /readyz   → Health probes (unauthenticated)
/metrics                     → Prometheus metrics (unauthenticated)
/api/v1/...                  → REST API (authenticated, 30s timeout)
/ws/...                      → WebSocket (authenticated, no write timeout)
```

</details>

`/healthz` and `/livez` return 200 while the process can answer. `/readyz` also checks that the Kubernetes API server answers within 2 seconds, inside the chart's 3-second probe timeout, and returns 503 if it doesn't. A configured Prometheus (`prometheus_url`) is checked in the background every 30 seconds; `/readyz` reports the last result in its body (`degraded`) without waiting for it or failing for it.

### Middleware

Global, applied in order to every route:

1. `RequestID`: a random ID, returned in `X-Request-ID` and logged with every line
2. `TracingMiddleware`: an OpenTelemetry span, if tracing is on
3. `RequestLogger`: method, path, status, `duration_ms`, bytes, request ID
4. `RecoveryMiddleware`: turns a panic into a 500 and logs the stack
5. `HostGuard`: in `local` auth mode, which has no login, answers only to `localhost`, names under `.localhost`, IP addresses and `allowed_hosts`, which keeps DNS rebinding pages out
6. `SecurityHeaders`: a fixed Content-Security-Policy (`internal/frontend/csp.go`: scripts and workers only from KubeGlass, no inline script, no `eval`), frame and content-type rules, HSTS when the connection is TLS
7. `CORSMiddleware`: only origins in `cors_allowed_origins`; `*` stops KubeGlass at startup, since requests carry credentials
8. `RateLimiter`: per-IP token bucket (100 req/s, burst 200, at most 100,000 tracked IPs)
9. `ETagMiddleware`: 304 responses, computed on the uncompressed body
10. `CompressionMiddleware`: gzip

Added for `/api/`:

11. `APISecurityHeaders`: `default-src 'none'; frame-ancestors 'none'` on API responses
12. `RouteMetrics`: request counts and durations per route pattern
13. `AuthMiddleware`: identifies the user for the auth mode, with the token cache
14. `ImpersonationMiddleware`: reads an "Act as…" request
15. `ReadOnly`: with `read_only`, or on requests that carry `X-KubeGlass-Read-Only: 1`, refuses changes with `403 read_only`; dry runs and read-only POSTs (search, can-i, scans, compare) pass
16. `RequireAdmin`: admin-only routes return `admin_required` for everyone else
17. `CSRFProtection`: mutations need a header a plain form can't send
18. `MaxBodySize`: 1 MiB by default (`KUBEGLASS_MAX_REQUEST_BODY_SIZE`); `max_dynamic_body_size` (5 MiB) for the YAML apply routes (`api.YAMLApplyPatterns`); none for a file upload, which its handler limits to 256 MiB
19. API timeout: 30 seconds, or the route's own deadline in `api.RouteTimeouts`, for every request but file uploads and downloads (`withAPITimeouts`). Their handlers give them `api.FileTransferTimeout` (15 minutes) once they have checked the request, and downloads stream as the container writes
20. `session.Middleware`: the browser session and its cluster context
21. `api.ClientsMiddleware`: Kubernetes clients for that cluster, or for the one the request names with `X-KubeGlass-Cluster` (`cluster` on a WebSocket URL), acting as the user
22. A stricter limit of 2 requests per second per IP on `/api/v1/connect/token`, `/connect/kubeconfig`, `/connect/serviceaccount` and `/connect/sso`
23. `audit.Middleware`: mutating requests go to the audit log; dry runs and read-only POSTs don't

`/ws/` gets `AuthMiddleware`, `ImpersonationMiddleware`, `ReadOnly` (which refuses `/ws/exec` and `/ws/local-shell`), `session.WebSocketMiddleware` (the session from `sid`), `api.ClientsMiddleware` and `ws.SessionGuard` (which refuses a socket for another cluster than its session's). Refusals after the upgrade close the socket with a code the page can read: 4409 for another cluster, 4423 for read-only, 4401 without a sign-in (and for an open socket whose sign-in ended, with the reason `signed_out` or `session_ended`), and otherwise 4000 plus the HTTP status (4403, 4404) with a reason that starts with the error code.

### HTTP server timeouts

| Timeout | Value | Reason |
|---------|-------|--------|
| `ReadTimeout` | 15s | Deadline for reading the whole request |
| `ReadHeaderTimeout` | 5s | Slowloris defense |
| `WriteTimeout` | 0 (off) | WebSocket connections stay open indefinitely |
| `IdleTimeout` | 120s | Keep-alive idle time; matches common load balancer timeouts |
| `MaxHeaderBytes` | 1 MB | Header size limit |

The REST API gets its deadline from the per-route API timeout instead of the server-level `WriteTimeout`.

## Frontend

### State

- Zustand v5 for client state (UI preferences, terminal state, fleet selection). Stores use `persist` where they need to survive a reload, and the `devtoolsInDev` wrapper in `web/src/lib/store-middleware.ts`. Components read through narrow selectors to avoid re-rendering.
- TanStack Query v5 for server state (Kubernetes resources and other API responses). Query functions pass the abort `signal`, lists keep the previous data while refetching, and watch events update the cache.

### Kinds, lists and detail pages

There are no pages per kind. `web/src/kinds` is a registry of every kind the cluster serves: the built-in kinds in `builtin.ts`, with hand-written columns and actions in `columns/`, plus every kind API discovery reports. One list page (`web/src/pages/ResourceListPage.tsx`, built from `web/src/components/resource-list/`) and one detail page (`ResourceDetailPage.tsx`) serve all of them at `/resources/<kind>` and `/resources/<kind>/<namespace>/<name>`. Kinds without hand-written columns show the API server's printer columns (`table=1`).

Status comes from the server. Lists, the Overview and detail pages show the summaries from `internal/status` and translate their codes; the UI keeps no status rules of its own. `web/src/lib/navigation.ts` holds the sidebar, the hub tabs, the command palette's pages and the redirects from old addresses. [web/ARCHITECTURE.md](web/ARCHITECTURE.md) has the details.

### Live updates

`useObjects` (`web/src/kinds/useObjects.ts`) loads a kind's list from `/api/v1/objects` and opens `/ws/watch` for the same scope. The watch's snapshot and events update the TanStack Query entry in place, so a live list never polls; when the watch is down, or the user works from a list of allowed namespaces, it refreshes every 30 seconds. `useResourceWatch` (`web/src/hooks/resources/useResourceWatch.ts`) keeps the cluster-wide pod and Deployment queries that other pages read current in the same way.

### Code splitting

Every page is a chunk of its own. `web/src/pages/routes.ts` loads each one on demand with `lazyPage` (`web/src/lib/lazy-page.ts`: like `React.lazy()`, except that a page whose code has loaded renders at once), `web/src/AppRoutes.tsx` routes to them, and `web/src/pages/hubs/panels.ts` does the same for the page in each hub tab. `preloadRoute` starts a page's download while the app starts and when the pointer rests on a link. Components with named exports use:

```tsx
lazyPage<object>(() => import("./components/Foo").then((m) => ({ default: m.Foo })))
```

### Styling

Tailwind CSS v4 with CSS-first configuration:

- design tokens in `web/src/tokens.css`
- the theme set with `@theme` and `@theme reference` directives
- semantic utilities such as `text-content`, `bg-surface` and `border-border`
- dark mode with `@variant dark (&:where(.dark, .dark *));` in `web/src/index.css`
- the `cn()` helper (clsx and tailwind-merge) for conditional classes

## Security model

The [security model](https://kubeglass.com/docs/architecture/security/) page of the docs covers this in more detail.

| Layer | Protection |
|-------|-----------|
| Network | The chart's NetworkPolicy (on by default) allows ingress on the service port and egress to DNS and the Kubernetes API; TLS is optional |
| Transport | HSTS behind TLS, secure cookies, compression after ETag |
| Auth | `oidc`, `token`, `impersonation` or `local` mode |
| Authorization | Kubernetes RBAC through impersonation; users see only what they may see |
| Input | Kubernetes name validation, PromQL label validation and query limits (64 KB body, 4,096-character query, 30-day range), body size limits |
| CSRF | Mutations need a non-simple header |
| Rate limiting | Per-IP token bucket, with a stricter limit on endpoints that take credentials |
| XSS | A fixed CSP with no inline script and no `eval`, security headers |
| Secrets | Never logged; random values come from `crypto/rand` |
| Session | Session IDs validated and kept per tab; cookie is HttpOnly and SameSite=Strict |
| Terminal | 8-hour absolute lifetime with a 5-minute warning |

### Threat model

| Threat | Impact | Mitigation | Residual risk |
|--------|--------|------------|---------------|
| Compromised kubeconfig | Full cluster access | Credentials left out of the configs the API hands out (`ClusterRegistryCopy`); tokens never logged | The server keeps each cluster's credentials in memory to build its clients, as kubectl does |
| XSS or DOM injection | Token theft, session hijack | CSP without inline scripts or `eval`; HttpOnly, SameSite=Strict cookies; sign-in tokens stay on the server, and the browser stores none | Third-party code (Monaco, xterm.js) adds attack surface, and script running in the page can make requests as the user while it runs |
| WebSocket hijack | Kubernetes calls as another user | `Origin` check; name validation before watch and exec; per-user impersonation on every stream | If the impersonation rule is too broad, lateral movement is possible |
| PromQL injection | Data exfiltration through crafted queries | Label values validated against an allowlist pattern; query size and range limits | New bypass patterns the allowlist doesn't cover |
| Session fixation | An attacker reuses a victim's session | Session ID kept per tab in `sessionStorage` and valid only for the user who started it; malformed IDs replaced; sessions are created after authentication | Shared devices where a tab is left open |
| RBAC case confusion | A user inherits bindings meant for a principal with different casing | The RBAC analyzer matches subjects case-insensitively and logs a warning on a mismatch | Identity providers that treat "Admin" and "admin" as different principals |
| Helm or exec privilege bypass | Helm or exec actions beyond the user's RBAC | Impersonation applied to Helm action configs and exec REST configs | Relies on the ClusterRole's `impersonate` rule being scoped correctly |
| Denial of service | API server overload, memory exhaustion | Per-IP rate limits; paginated lists; batched bbolt pruning (1,000 per batch); bounded alert queue that drops overflow and counts it in `kubeglass_alert_queue_full_total` | Sustained attacks from many IPs; very large clusters (100k+ resources) |
| Supply chain | Malicious dependency | `go.sum` and `package-lock.json` committed; `govulncheck` and `npm audit` in CI; Actions pinned by commit; images signed with cosign, with an SBOM and build provenance attestation | A zero-day in a transitive dependency before an advisory is published |

## Observability

### Logging

zerolog with structured fields. Request log lines carry `request_id` (and `trace_id` and `span_id` when tracing is on); most subsystems add a `component` field such as `circuit-breaker`, `oidc-validator` or `ws-hub`. Tokens and secrets are never logged. Health probe requests are logged at trace level.

### Metrics

Prometheus metrics at `/metrics`:

- WebSocket connection and message counters and gauges
- application metrics from `internal/metrics/`

### Tracing

`internal/telemetry/` sets up OpenTelemetry with OTLP gRPC export when `KUBEGLASS_OTEL_ENABLED=true` and an endpoint is configured. When it is off, the tracer and middleware are no-ops. `TracingMiddleware` starts a span for each request and returns its trace and span IDs in the `X-Trace-ID` and `X-Span-ID` headers.

## Directory reference

| Path | Purpose |
|------|---------|
| `cmd/kubeglass/` | Binary entry point, startup, demo and setup modes, `mcp` subcommand |
| `internal/api/` | REST handlers (one file per domain), `ClientsMiddleware`, access checks |
| `internal/alert/` | Alert dispatch (async queue, webhook and Slack channels) |
| `internal/audit/` | Audit middleware and the in-memory ring behind the audit log |
| `internal/auth/` | OIDC token validation and discovery; `oidctest` is a fake provider for tests |
| `internal/login/` | Browser sign-in (OIDC code flow with PKCE, token mode), sign-out and sealed sessions |
| `internal/changes/` | The change recorder behind the Timeline and the History tab, and undoing a recorded change (`undo.go`) |
| `internal/extensions/` | The extensions file: actions, list columns and palette aliases, read again when it changes |
| `internal/config/` | `AppConfig` (Viper) and runtime settings |
| `internal/drift/` | Configuration drift detection |
| `internal/frontend/` | `go:embed` for the built UI |
| `internal/gitops/` | Argo CD and Flux discovery |
| `internal/graph/` | The map of a namespace or cluster: how its objects connect, and what is wrong along the way |
| `internal/healthscan/` | Health scan checks |
| `internal/inventory/` | The inventory scanner drift detection reads each cluster through |
| `internal/k8s/` | `KubeManager`, per-user clients, "Act as…" checks, API discovery, circuit breaker |
| `internal/mcp/` | MCP server and tools |
| `internal/metrics/` | Prometheus and Kubernetes Metrics API clients, caching, PromQL validation |
| `internal/middleware/` | Auth, rate limiting, compression, CORS, CSRF, ETag, admin checks, recovery |
| `internal/nodeshell/` | The privileged pods KubeGlass starts for node shells, and deleting the ones it left behind |
| `internal/podstatus/` | A pod's status and problem, as `kubectl get pods` shows it; the UI shares its test cases |
| `internal/problems/` | What needs attention in a cluster, rolled up to workloads, for `/problems` and `/contexts/problems` |
| `internal/rbac/` | RBAC permission analysis |
| `internal/server/` | HTTP lifecycle, TLS, route wiring |
| `internal/session/` | Browser sessions and their cluster context |
| `internal/status/` | The status summary of any object, sent with lists, single GETs and watch events |
| `internal/store/` | bbolt persistence (drift results and policies, the change log, usage history, sign-in sessions and each user's cluster settings) |
| `internal/telemetry/` | OpenTelemetry setup and helpers |
| `internal/util/` | Shared helpers (caches, backoff, safe goroutines, validation) |
| `internal/version/` | Build version information |
| `internal/ws/` | WebSocket hub, watch, log, terminal and exec handlers |
| `web/src/` | React UI source |
| `deploy/helm/kubeglass/` | Helm chart |
