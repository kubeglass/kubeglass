// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** KubeGlass API HTTP client. */

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { anySignal } from "@/lib/abort";
import { clearDemoStorage, reloadPersistedStores, stopSaving } from "@/lib/app-storage";
import { authSession, csrfHeaders, handleSignInFailure } from "@/lib/auth";
import { BASE_PATH, withBase } from "@/lib/base-path";
import { CLUSTER_HEADER, CONTEXT_HEADER, READ_ONLY_HEADER, sendsReadOnly, switchingTo, tabContext } from "@/lib/cluster-marks";
import { type DemoConfig, setupInfoFrom, useClusterSetup } from "@/lib/cluster-setup";
import { API_BASE_DELAY, API_MAX_RETRIES, API_REQUEST_TIMEOUT_MS, MAX_ETAG_CACHE_SIZE } from "@/lib/constants";
import { DEMO_SESSION_KEY, isDemoMode as isDemoModeEnabled, servedByLiveServer, setDemoMode } from "@/lib/demoMode";
import { headerName, headerNames, listParamName } from "@/lib/header-names";
import {
  captureSessionFromResponse,
  followSessionContext,
  injectSessionHeader,
} from "@/lib/sessionInterceptor";
import { standDownUnloadGuards } from "@/lib/unload-guard";
import { noteUserChange } from "@/lib/user-changes";
import { useAppStore } from "@/stores/appStore";
/** Where the API, /auth and the setup endpoints are: under the base path. */
export const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? BASE_PATH;
export const DEMO_RESET_EVENT = "kubeglass:demo-reset";

/**
 * Encode a single URL path segment so that reserved characters (/, ?, #, etc.)
 * in user-supplied values (namespace, name, node, …) cannot break or alter
 * the intended API path.
 *
 * @example
 * ```ts
 * `/api/v1/namespaces/${P(ns)}/${P(resource)}/${P(name)}/scale`
 * ```
 */
export function P(segment: string | undefined | null): string {
  return encodeURIComponent(segment ?? "");
}

/** Maximum age of cached ETag entries before they are considered stale (ms). */
const MAX_ETAG_AGE_MS = 5 * 60 * 1000;

/**
 * When the last toast about a cluster refusing its credentials went up, so
 * a page of requests that all get 401 says it once.
 */
let _lastRefusedToast = 0;
const REFUSED_TOAST_THROTTLE_MS = 3_000;

/**
 * ETag cache for conditional GET requests (RFC 7232).
 *
 * Stores the last ETag, parsed response body, and insertion timestamp for
 * each URL so that subsequent requests can send `If-None-Match` and avoid
 * re-transferring unchanged data. Entries older than {@link MAX_ETAG_AGE_MS}
 * are treated as stale. Bounded to {@link MAX_ETAG_CACHE_SIZE} entries to
 * prevent unbounded memory growth.
 */
const etagCache = new Map<string, { etag: string; data: unknown; timestamp: number }>();

// Proactive 60s pruning of stale entries (supplements lazy eviction on read).
setInterval(() => {
  const cutoff = Date.now() - MAX_ETAG_AGE_MS;
  for (const [url, entry] of etagCache) {
    if (entry.timestamp < cutoff) etagCache.delete(url);
  }
}, 60_000);

/**
 * Returns `true` when demo mode is active - either via the `VITE_DEMO_MODE`
 * build-time env var or enabled at runtime by the backend (`kubeglass --demo`).
 *
 * @returns Whether the application is running in demo mode.
 */
export function isDemoMode(): boolean {
  return isDemoModeEnabled();
}

/**
 * Probe the backend for the runtime demo-mode flag.
 *
 * Called once from main.tsx during startup. If the backend was started with
 * `--demo` (or `KUBEGLASS_DEMO_MODE=true`), the endpoint
 * returns `{"demoMode": true}` and we activate the client-side demo-data
 * layer. If the fetch fails or returns anything else, we silently ignore
 * it - the normal mode continues.
 *
 * This allows a single compiled binary to serve both normal and demo modes
 * without rebuild.
 */
export async function initDemoMode(): Promise<void> {
  // Demo mode by build or session, or the main server's own page: nothing to ask.
  if (isDemoModeEnabled() || servedByLiveServer()) {
    useClusterSetup.setState({ checked: true });
    return;
  }
  try {
    const res = await fetch(`${BASE_URL}/api/v1/demo-config`, {
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      const data = await res.json() as DemoConfig;
      useClusterSetup.setState({ serverAnswered: true });
      if (data?.waitingForCluster) {
        useClusterSetup.setState({ info: setupInfoFrom(data) });
      }
      if (data?.demoMode === true) {
        setDemoMode(true);
        // The stores loaded the user's own state; load the demo's.
        reloadPersistedStores("keep");
        const appState = useAppStore.getState();
        appState.setDemoActive(true);
        appState.setBackendHealthy(true);
      }
    }
  } catch {
    // Backend is not in demo mode, or unreachable - continue normally.
  } finally {
    useClusterSetup.setState({ checked: true });
  }
}

/**
 * Activate demo mode at runtime from a user interaction.
 *
 * Flips the module-level flag so all subsequent `request()` calls return
 * mock data from `demo-data.ts`, persists to sessionStorage, and syncs
 * the Zustand store so reactive UI (banners, badges) appears immediately.
 * From here on the stores save to the demo's own keys (see app-storage):
 * the demo starts from the user's settings, and what it changes stays in
 * the demo.
 */
export function activateDemoMode(): void {
  setDemoMode(true);
  try { sessionStorage.setItem(DEMO_SESSION_KEY, "1"); } catch { /* SSR / quota */ }
  reloadPersistedStores("keep");
  // Sync the reactive store so header banner + status bar badge appear.
  useAppStore.getState().setDemoActive(true);
  useAppStore.getState().setBackendHealthy(true);
}

/**
 * Deactivate demo mode, returning to live-backend mode.
 *
 * Clears the module flag and sessionStorage, deletes what the demo saved
 * and loads the user's own state back into the stores, which the demo
 * never wrote to, so pinned and recent clusters, density, terminal
 * settings, tabs and favorites are as they were before the demo.
 *
 * This is the single source of truth for demo exit cleanup. All call sites
 * should call this function and then handle their own navigation/UI needs.
 */
export function deactivateDemoMode(): void {
  setDemoMode(false);
  try { sessionStorage.removeItem(DEMO_SESSION_KEY); } catch { /* SSR / quota */ }
  clearDemoStorage();
  reloadPersistedStores("reset");
  // Clear demo data cache so stale responses don't leak into live mode.
  void import("./demo-data").then(({ clearDemoCache }) => clearDemoCache());
  // Clear ETag cache so stale ETags from demo don't cause 304 cache hits.
  etagCache.clear();
  // Reset the runtime state (demoActive, backendHealthy, watch counts,
  // impersonation, open panels).
  useAppStore.getState().resetTransientState();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(DEMO_RESET_EVENT));
  }
}

/**
 * Exit demo mode and force a clean reload into the live shell, at path (an
 * app path).
 *
 * React Query can continue rendering previous demo results while the backend is
 * offline and query observers are paused. A hard navigation guarantees those
 * in-memory placeholders are discarded.
 */
export function exitDemoMode(path = "/"): void {
  deactivateDemoMode();
  if (typeof window !== "undefined") {
    stopSaving();
    // The demo's shells and edits are nothing to keep.
    standDownUnloadGuards();
    window.location.replace(withBase(path));
  }
}

/**
 * Adds the "Act As" identity to WebSocket query parameters. Browsers can't
 * set headers on a WebSocket, so the backend also reads `as` and `asGroup`.
 */
export function addActAsParams(params: URLSearchParams): URLSearchParams {
  const impersonation = useAppStore.getState().impersonation;
  if (impersonation) {
    params.set("as", impersonation.user);
    for (const group of impersonation.groups) params.append("asGroup", listParamName(group));
  }
  return params;
}

/**
 * Lazy-load demo-data module only when demo mode is active.
 * Keeps the main bundle free of large mock data.
 */
async function getDemoResponseLazy<T>(path: string, options: RequestOptions): Promise<T> {
  const demo = await import("./demo-data");
  return options.cluster ? demo.getDemoResponseOf<T>(options.cluster, path, options) : demo.getDemoResponse<T>(path, options);
}

/**
 * Shape of the structured error JSON the backend returns in all error responses.
 */
interface ApiErrorBody {
  /** Machine-readable error code (e.g. "not_found", "forbidden"). */
  error: string;
  /** Human-readable error description. */
  message: string;
  /** Request correlation ID for log tracing. */
  requestId?: string;
  /** Code location that emitted the error (e.g. "api/helm_handlers.go:142"). */
  source?: string;
  /** Additional technical context for debugging. */
  detail?: string;
}

/** A Retry-After header, seconds or an HTTP date, in milliseconds from now. */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * How many times a change is sent while a rate limit refuses it, and the
 * longest it waits for one Retry-After. Only KubeGlass's limiter
 * (rate_limited) and a 429 that names a wait (Retry-After, as the API
 * server's throttling does) are sent again: they turned the request away
 * before it ran, and it goes through once the wait is over. Other 429s are
 * answers a few seconds won't change, such as an eviction a disruption
 * budget refuses (eviction_blocked), the limits on port forwards, file
 * transfers and Helm operations, and fail at once. Reads are left to their
 * queries, which wait out Retry-After themselves (hooks/kube-query/polling).
 */
const CHANGE_TRIES_ON_429 = 5;
const MAX_429_WAIT_MS = 10_000;

/** A 429 a rate limit gave: KubeGlass's limiter's, or one that names how long to wait. */
const rateLimited = (error: ApiError) => error.status === 429 && (error.errorCode === "rate_limited" || error.retryAfterMs !== undefined);

/** Typed HTTP error for non-2xx responses, exposing status, parsed body, and optional error `cause`. */
export class ApiError extends Error {
  override readonly name = "ApiError" as const;

  /** Machine-readable error code (e.g. "not_found"). */
  readonly errorCode: string;
  /** Request correlation ID for tracing. */
  readonly requestId: string;
  /** Code location that emitted the error (e.g. "api/helm_handlers.go:142"). */
  readonly source: string;
  /** Additional technical context for debugging. */
  readonly detail: string;
  /** Human-readable server-side message. */
  readonly serverMessage: string;
  /** Round-trip request duration in milliseconds (0 if unavailable). */
  readonly durationMs: number;
  /** How long the answer's Retry-After asks to wait, in milliseconds (a 429 from the rate limiter); undefined without one. */
  readonly retryAfterMs: number | undefined;

  constructor(
    public readonly status: number,
    public readonly statusText: string,
    public readonly body: unknown,
    options?: ErrorOptions & { durationMs?: number; retryAfterMs?: number },
  ) {
    // If the body is a structured error, use the server's message.
    const parsed = isApiErrorBody(body) ? body : null;
    super(parsed?.message ?? `API Error ${status}: ${statusText}`, options);
    this.errorCode = parsed?.error ?? "";
    this.requestId = parsed?.requestId ?? "";
    this.source = parsed?.source ?? "";
    this.detail = parsed?.detail ?? "";
    this.serverMessage = parsed?.message ?? "";
    this.durationMs = options?.durationMs ?? 0;
    this.retryAfterMs = options?.retryAfterMs;
  }

  /**
   * Format error details as a Markdown-friendly string suitable for pasting
   * into a GitHub issue. Includes all traceable fields: status, error code,
   * request ID, source location, and detail.
   */
  toIssueReport(): string {
    const lines = [
      "### Error Report",
      "",
      `**Status:** ${this.status} ${this.statusText}`,
      `**Error:** ${this.errorCode || "unknown"}`,
      `**Message:** ${this.serverMessage || this.message}`,
    ];
    if (this.requestId) lines.push(`**Request ID:** \`${this.requestId}\``);
    if (this.source) lines.push(`**Source:** \`${this.source}\``);
    if (this.detail) lines.push(`**Detail:** ${this.detail}`);
    if (this.durationMs > 0) lines.push(`**Duration:** ${this.durationMs}ms`);
    lines.push("", `**Time:** ${new Date().toISOString()}`);
    return lines.join("\n");
  }
}

/**
 * KubeGlass's 503s for a state that lasts longer than a retry waits, so a
 * request sent again gets the same answer: a request it stopped waiting
 * for after 30 s (it would wait as long again), no clients for the
 * cluster (its kubeconfig entry or connection needs fixing first), no
 * metrics source and no Prometheus (something to set up).
 */
const LASTING_503 = new Set(["request_timeout", "NO_CLIENT", "metrics_unavailable", "prometheus_required", "prometheus_other_cluster"]);

/**
 * Whether sending a failed request again within seconds can't change its
 * answer, so neither request() nor a query's retry should: one that timed
 * out (KubeGlass's request_timeout, its 504 timeout for what the API
 * server or a container took too long to answer, or a deadline of the
 * page's own) and KubeGlass's 503s in LASTING_503. What may pass in
 * seconds is retried: no answer at all (the network, KubeGlass
 * restarting), a 503 or 504 without KubeGlass's error code (a proxy or
 * load balancer in front of it) and other 5xx. The API server's own 503
 * comes as a 502 (api_unavailable), which request() leaves to the query's
 * retry.
 */
export function retryWontHelp(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  if (!(error instanceof ApiError)) return false;
  return (error.status === 503 && LASTING_503.has(error.errorCode)) || (error.status === 504 && error.errorCode === "timeout");
}

/** Type guard for structured API error bodies. */
function isApiErrorBody(body: unknown): body is ApiErrorBody {
  return (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    "message" in body &&
    typeof (body as ApiErrorBody).error === "string" &&
    typeof (body as ApiErrorBody).message === "string"
  );
}

/**
 * Options bag for every {@link apiClient} method.
 *
 * Extends the standard `RequestInit` interface (minus `body`, which is
 * typed separately) with KubeGlass-specific options like query `params`
 * and automatic `retries` with exponential back-off.
 */
interface RequestOptions extends Omit<RequestInit, "body"> {
  /** Request body - will be JSON-serialized automatically. */
  body?: unknown;
  /** Query-string parameters appended to the URL. */
  params?: Record<string, string>;
  /**
   * Number of retry attempts for transient (5xx / network) errors. Reads
   * (GET, HEAD) default to {@link API_MAX_RETRIES}; changes default to none,
   * because a change that timed out may still have been applied, and doing
   * it twice would scale, restart or create twice.
   */
  retries?: number;
  /** Abort signal to cancel the request. */
  signal?: AbortSignal;
  /** "text" reads the body as text, for endpoints that answer text/plain (pod logs). */
  responseType?: "json" | "text";
  /**
   * How long to wait for the answer, for requests that take longer than
   * {@link API_REQUEST_TIMEOUT_MS}, such as a Helm upgrade that waits for
   * its pods.
   */
  timeoutMs?: number;
  /**
   * The cluster (kubeconfig context) the request is for, when it is a row's
   * of a list that shows several: the server acts on that cluster and the
   * tab's session stays where it is (X-KubeGlass-Cluster).
   */
  cluster?: string;
}

/**
 * headers with what every request to path carries: the CSRF token on
 * changes, the Act As identity, the read-only mark, the cluster and the
 * session. For requests made without apiClient, such as an upload that
 * reports its progress.
 */
export function requestHeaders(path: string, method: string, cluster?: string, headers: Record<string, string> = {}): Record<string, string> {
  // Signed in with oidc or token mode, the browser sends an httpOnly session
  // cookie; changes also carry the session's CSRF token.
  if (method !== "GET" && method !== "HEAD") Object.assign(headers, csrfHeaders());

  // Inject impersonation headers when "Act As" is active.
  // A name a header can't carry as it is (山田, 本番) goes encoded (headerName).
  const impersonation = useAppStore.getState().impersonation;
  if (impersonation) {
    headers["X-Impersonate-User"] = headerName(impersonation.user);
    if (impersonation.groups.length > 0) {
      // Multiple groups: the last value wins per HTTP spec for single-value
      // headers, so we join with comma which the backend splits.
      headers["X-Impersonate-Group"] = headerNames(impersonation.groups);
    }
  }

  // The server refuses changes to a cluster the user marked read-only.
  if (sendsReadOnly(path, cluster)) headers[READ_ONLY_HEADER] = "1";
  if (cluster) headers[CLUSTER_HEADER] = headerName(cluster);
  // The cluster the tab shows, as sockets send it (lib/ws-url.ts): the server
  // refuses a request whose session is on another one.
  const shown = tabContext();
  if (shown) headers[CONTEXT_HEADER] = headerName(shown);

  // Inject the per-session ID header so the backend can scope cluster
  // context to this browser tab / session.
  return injectSessionHeader(headers);
}

async function request<T>(
  path: string,
  options: RequestOptions = {}
): Promise<T | undefined> {
  // If already in demo mode, return mock data immediately.
  // Append query params to the path so demo handlers can filter by
  // fieldSelector, labelSelector, etc.
  if (isDemoModeEnabled()) {
    let demoPath = path;
    if (options.params) {
      const qs = new URLSearchParams(options.params).toString();
      demoPath += (demoPath.includes("?") ? "&" : "?") + qs;
    }
    return getDemoResponseLazy<T>(demoPath, options);
  }

  const { body, params, signal, responseType = "json", cluster: named, ...init } = options;

  let url = `${BASE_URL}${path}`;
  if (params) {
    const searchParams = new URLSearchParams(params);
    url += `?${searchParams.toString()}`;
  }

  const method = (init.method ?? "GET").toUpperCase();
  // During a switch, a read goes to the cluster switched to.
  const cluster = named ?? switchingTo(path, method);
  // Each cluster's answers are cached apart: the same path lists other objects there.
  const etagKey = cluster ? `${url}\n${cluster}` : url;
  const retries = options.retries ?? (method === "GET" || method === "HEAD" ? API_MAX_RETRIES : 0);

  // Invalidate ETag cache for this URL after mutating requests so that
  // a subsequent GET won't serve stale cached data via If-None-Match.
  if (method !== "GET" && method !== "HEAD") {
    etagCache.delete(etagKey);
  }

  const headers: Record<string, string> = {
    // Only set Content-Type on mutating requests
    ...(method !== "GET" && method !== "HEAD" ? { "Content-Type": "application/json" } : {}),
    // Safely extract headers from init - handles Record, Headers, and array forms.
    ...Object.fromEntries(
      init.headers instanceof Headers
        ? init.headers.entries()
        : Array.isArray(init.headers)
          ? init.headers
          : Object.entries(init.headers ?? {})
    ),
  };

  // Send If-None-Match for conditional GET requests (ETag support / RFC 7232).
  if (method === "GET" || method === "HEAD") {
    const cached = etagCache.get(etagKey);
    if (cached && Date.now() - cached.timestamp < MAX_ETAG_AGE_MS) {
      headers["If-None-Match"] = cached.etag;
    } else if (cached) {
      // Stale entry - remove it so we don't send an outdated ETag.
      etagCache.delete(etagKey);
    }
  }

  const finalHeaders = requestHeaders(path, method, cluster, headers);

  const config: RequestInit = {
    ...init,
    headers: finalHeaders,
    body: body ? JSON.stringify(body) : undefined,
    // Combine the caller's signal with a per-request timeout to prevent
    // indefinite hangs when the backend is unresponsive.
    signal: (() => {
      const timeoutSig = AbortSignal.timeout(options.timeoutMs ?? API_REQUEST_TIMEOUT_MS);
      return signal ? anySignal([signal, timeoutSig]) : timeoutSig;
    })(),
  };

  let lastError: Error | null = null;
  const change = method !== "GET" && method !== "HEAD";
  let refused429 = 0;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const t0 = performance.now();
      const response = await fetch(url, config);
      const elapsed = Math.round(performance.now() - t0);

      // Capture any server-issued session ID from the response headers.
      captureSessionFromResponse(response);

      // 304 Not Modified - the ETag matched; return previously cached data.
      if (response.status === 304) {
        const cached = etagCache.get(etagKey);
        if (cached) {
          // Promote to most-recently-used and refresh timestamp.
          etagCache.delete(etagKey);
          etagCache.set(etagKey, { ...cached, timestamp: Date.now() });
          return cached.data as T;
        }
      }

      if (!response.ok) {
        const errorBody = await response.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(errorBody);
        } catch {
          /* Response body is not valid JSON - use raw text as error detail */
          parsed = errorBody;
        }
        const apiError = new ApiError(response.status, response.statusText, parsed, { durationMs: elapsed, retryAfterMs: retryAfterMs(response.headers.get("Retry-After")) });

        // The tab's session is on another cluster (it was replaced): show
        // that one, as when a socket is closed with 4409.
        if (response.status === 409 && isContextMismatch(parsed)) followSessionContext(parsed.context);

        // The sign-in session ended: sign in again and come back here; or
        // the browser sent two session cookies, which signing in won't fix.
        if (handleSignInFailure(response.status, parsed)) throw apiError;

        // Another 401 is the cluster refusing the credentials KubeGlass uses
        // for it (an expired kubeconfig token, a cloud login that ran out).
        // There is nothing to sign in to, and the tab's state stays: say
        // which cluster refused, and how to fix it.
        if (response.status === 401) {
          const now = Date.now();
          if (now - _lastRefusedToast > REFUSED_TOAST_THROTTLE_MS) {
            _lastRefusedToast = now;
            kubeToast.error(refusedText(cluster ?? useAppStore.getState().currentContext));
          }
        }

        throw apiError;
      }

      // What the user changed: a workload isn't called broken at once while it does what was asked.
      if (method !== "GET" && method !== "HEAD" && !(body as { dryRun?: unknown } | undefined)?.dryRun) {
        noteUserChange(params ? `${path}?${new URLSearchParams(params).toString()}` : path, cluster ?? useAppStore.getState().currentContext);
      }

      // Handle 204 No Content - no response body to parse.
      if (response.status === 204) {
        return undefined;
      }

      let result: T;
      if (responseType === "text") {
        result = (await response.text()) as T;
      } else {
        try {
          result = (await response.json()) as T;
        } catch {
          // Non-JSON 2xx response - return undefined rather than crashing.
          return undefined;
        }
      }

      // Cache the ETag for conditional requests on subsequent polls.
      const responseEtag = response.headers.get("ETag");
      // An answer the server says not to keep, such as a Secret's values, isn't.
      const keep = !response.headers.get("Cache-Control")?.includes("no-store");
      if (responseEtag && keep && (method === "GET" || method === "HEAD")) {
        if (etagCache.size >= MAX_ETAG_CACHE_SIZE) {
          // Evict oldest entry (first key in insertion-ordered Map).
          const firstKey = etagCache.keys().next().value;
          if (firstKey !== undefined) etagCache.delete(firstKey);
        }
        etagCache.set(etagKey, { etag: responseEtag, data: result, timestamp: Date.now() });
      }

      return result;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      // Never retry requests that were intentionally aborted.
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      if (error instanceof Error && error.name === "AbortError") throw error;

      // A change a rate limit refused waits as it asks and goes again;
      // that try doesn't count against retries.
      if (change && error instanceof ApiError && rateLimited(error) && ++refused429 < CHANGE_TRIES_ON_429) {
        const wait = Math.min(error.retryAfterMs ?? API_BASE_DELAY * 2 ** refused429, MAX_429_WAIT_MS);
        await new Promise<void>((resolve, reject) => {
          const aborted = () => {
            clearTimeout(timer);
            reject(new DOMException("The operation was aborted.", "AbortError"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", aborted);
            resolve();
          }, wait);
          signal?.addEventListener("abort", aborted, { once: true });
        });
        attempt--;
        continue;
      }

      // Don't retry on client errors (4xx)
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        throw error;
      }

      // Nor what a retry within seconds can't change: a timeout, KubeGlass's 503s for what lasts.
      if (retryWontHelp(error)) throw error;

      // Don't retry 502 Bad Gateway - the upstream (K8s API) is unreachable
      // and retrying will just produce more noise.
      if (error instanceof ApiError && error.status === 502) {
        throw error;
      }

      // Wait before retrying
      if (attempt < retries) {
        // Bail early if the caller already aborted - no point sleeping.
        if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
        await new Promise((resolve) =>
          setTimeout(resolve, API_BASE_DELAY * Math.pow(2, attempt))
        );
      }
    }
  }

  throw lastError ?? new Error("Request failed");
}

/**
 * What a cluster's 401 says: in local mode the kubeconfig's credentials
 * are the user's to refresh; otherwise they are KubeGlass's own.
 */
function refusedText(context: string): string {
  const own = (authSession()?.mode ?? "local") === "local";
  if (!context) return t(own ? "plainError.credentialsRefused" : "plainError.serverCredentialsRefused");
  return t(own ? "plainError.credentialsRefusedBy" : "plainError.serverCredentialsRefusedBy", { context });
}

/** The server's answer to a request whose tab shows another cluster than its session is on. */
function isContextMismatch(body: unknown): body is { error: "context_mismatch"; context: string } {
  const b = body as { error?: unknown; context?: unknown } | null;
  return typeof b === "object" && b !== null && b.error === "context_mismatch" && typeof b.context === "string";
}

/**
 * Pre-configured HTTP client exposing typed REST verbs.
 *
 * All mutating methods return `Promise<T | undefined>` because the server
 * may respond with 204 No Content (returning `undefined`).
 */
export const apiClient = {
  get: <T>(path: string, options?: RequestOptions): Promise<T | undefined> =>
    request<T>(path, { method: "GET", ...options }),

  /** GET a text/plain body as it is, such as a pod's log: never parsed as JSON. */
  getText: async (path: string, options?: Omit<RequestOptions, "responseType">): Promise<string> => {
    const res = await request<unknown>(path, { method: "GET", ...options, responseType: "text" });
    return typeof res === "string" ? res : "";
  },

  post: <T, B = unknown>(path: string, body?: B, options?: RequestOptions): Promise<T | undefined> =>
    request<T>(path, { method: "POST", body, ...options }),

  put: <T, B = unknown>(path: string, body?: B, options?: RequestOptions): Promise<T | undefined> =>
    request<T>(path, { method: "PUT", body, ...options }),

  patch: <T, B = unknown>(path: string, body?: B, options?: RequestOptions): Promise<T | undefined> =>
    request<T>(path, { method: "PATCH", body, ...options }),

  delete: <T>(path: string, options?: RequestOptions): Promise<T | undefined> =>
    request<T>(path, { method: "DELETE", ...options }),
};
