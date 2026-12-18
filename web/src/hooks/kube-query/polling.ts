// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** How often queries refresh, and when they try again. */
import { ApiError, retryWontHelp } from "@/lib/api";
import { POLL_INTERVALS } from "@/lib/constants";
import { useAppStore } from "@/stores/appStore";

/**
 * Returns a polling interval that respects active WebSocket watches
 * and the user's configurable poll speed preference.
 *
 * When a WebSocket watch is streaming real-time updates for the given
 * resource, we dramatically reduce polling (to WATCH_FALLBACK) since
 * the cache is already being kept fresh via the watch, so a list with a
 * live watch isn't also fetched every 10-30 seconds.
 *
 * The user's pollSpeedMultiplier (0.5=fast, 1=normal, 2=relaxed, 4=slow)
 * is applied to the base interval, allowing users to trade bandwidth for
 * freshness or vice versa.
 */
export function useWatchAwareInterval(
  resource: string,
  namespace: string,
  baseInterval: number,
): number | false {
  const hasWatch = useAppStore((s) =>
    s.activeWatchResources.has(`${resource}/${namespace}`) || s.activeWatchResources.has(`${resource}/`)
  );
  const interval = usePollInterval(baseInterval);
  if (interval === false) return false;
  if (hasWatch) return POLL_INTERVALS.WATCH_FALLBACK;
  return interval;
}

/**
 * baseInterval at the user's refresh speed (Settings, pollSpeedMultiplier),
 * or false while refreshing is paused.
 */
export function usePollInterval(baseInterval: number): number | false {
  const multiplier = useAppStore((s) => s.pollSpeedMultiplier);
  const paused = useAppStore((s) => s.isRefreshPaused);
  if (paused) return false;
  return Math.round(baseInterval * (multiplier || 1));
}

/**
 * Retry strategy for Kubernetes resource queries.
 *
 * Retries once on server errors (5xx) and network failures, but not what a
 * retry can't change (lib/api: retryWontHelp), such as a request that timed
 * out. Client errors (4xx) are never retried since they indicate a
 * request-level problem (e.g. 404 Not Found, 403 Forbidden), except a 429,
 * which asks to wait a moment (queryRetryDelay).
 */
export function kubeRetry(failureCount: number, error: Error): boolean {
  // The API client already retries a network error once; one more try here
  // keeps a failure from taking long to show.
  if (failureCount >= 1) return false;
  if (refused(error)) return false;
  return !retryWontHelp(error);
}

/**
 * A 4xx: the server refused the request or hasn't what it names, which a
 * retry won't change. Not a 429: KubeGlass's rate limiter (and the API
 * server's throttling) asks to wait a moment, and the next try passes.
 */
function refused(error: Error): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 429;
}

const tooMany = (error: Error) => error instanceof ApiError && error.status === 429;

/** The longest a retry waits for a 429's Retry-After. */
const MAX_RETRY_AFTER_MS = 10_000;

/**
 * How long a query waits before its retry: what a 429's Retry-After asks
 * for, up to 10 s, or TanStack Query's default, 1 s doubling up to 30 s.
 */
export function queryRetryDelay(failureCount: number, error: Error): number {
  if (error instanceof ApiError && error.status === 429 && error.retryAfterMs !== undefined) return Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS);
  return Math.min(1000 * 2 ** failureCount, 30_000);
}

/**
 * A query's retry that tries up to times more, except where a retry can't
 * change the answer: a 4xx but a 429, the server's own refusal, and what
 * lib/api's retryWontHelp names.
 */
export function retryUpTo(times: number): (failureCount: number, error: Error) => boolean {
  // A 429 once, after its Retry-After (queryRetryDelay).
  return (failureCount, error) => failureCount < (tooMany(error) ? Math.min(times, 1) : times) && !refused(error) && !retryWontHelp(error);
}

/**
 * The retry of queries that set none: once, as kubeRetry. The API client
 * already retries a failed GET, so two more sent a failing request six
 * times, and the page waited about 4.5 s to show the error.
 */
export const QUERY_RETRY = retryUpTo(1);

/**
 * A query's refetchInterval that refreshes every ms, also after a refresh
 * fails, so what is on screen catches up once the server answers again.
 * It stops only for a 4xx when there is nothing to show, such as a refusal
 * (403): asking again on a timer won't change that, and something else,
 * such as Try again, asks.
 */
export function refreshEvery(ms: number): (query: { state: { data: unknown; error: unknown } }) => number | false {
  return ({ state }) =>
    state.data === undefined && state.error instanceof ApiError && state.error.status >= 400 && state.error.status < 500 ? false : ms;
}

/**
 * Whether a query's last answer is the API server's refusal (403) and it
 * has nothing to show. A list asked on many pages, such as the
 * namespaces, keeps that answer for the cluster and identity (a switch or
 * Act As resets the cache) instead of asking again as each page mounts:
 * its retryOnMount is false then. Try again and its refresh interval
 * still ask.
 */
export function refusedOutright(state: { data: unknown; error: unknown } | undefined): boolean {
  return !!state && state.data === undefined && state.error instanceof ApiError && state.error.status === 403;
}
