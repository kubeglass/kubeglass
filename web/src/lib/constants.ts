// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Application-wide constants. */

/** Maximum number of notifications stored in the app store. */
export const MAX_NOTIFICATIONS = 200;

/** Default stale time for React Query cache entries (ms). */
export const QUERY_STALE_TIME = 10_000;

/**
 * Every mutation's defaults. Queries wait while KubeGlass doesn't answer
 * (main.tsx ties onlineManager to the health check); a change doesn't: it
 * is sent at once and fails with the error a direct request gets, rather
 * than wait and go out when KubeGlass answers again, minutes later perhaps.
 */
export const MUTATION_DEFAULTS = { networkMode: "always" } as const;

/** Maximum retry attempts for API calls. */
export const API_MAX_RETRIES = 1;

/** Base delay for exponential backoff in API retries (ms). */
export const API_BASE_DELAY = 500;

/** Default per-request timeout for API calls (ms). Prevents indefinite hangs when the backend is unresponsive. */
export const API_REQUEST_TIMEOUT_MS = 30_000;

/** Interval between backend health-check pings (ms). */
export const HEALTH_CHECK_INTERVAL_MS = 15_000;

/** Fast polling for actively watched resources (ms). */
const POLL_FAST = 5_000;

/** Normal polling interval (ms). */
const POLL_NORMAL = 15_000;

/** Slow polling for less-critical resources (ms). */
export const POLL_SLOW = 30_000;

/** Very slow polling for rarely-changing resources (ms). */
const POLL_VERY_SLOW = 60_000;

/** Glacial polling for near-static resources (ms). */
const POLL_GLACIAL = 120_000;

/** Discovery/API-group polling interval (ms). */
const POLL_DISCOVERY = 300_000;

/** Fallback polling when a WebSocket watch is active (ms). */
const POLL_WATCH_FALLBACK = 300_000;

/** Grouped poll intervals for convenient destructuring. */
export const POLL_INTERVALS = {
  FAST: POLL_FAST,
  NORMAL: POLL_NORMAL,
  SLOW: POLL_SLOW,
  VERY_SLOW: POLL_VERY_SLOW,
  GLACIAL: POLL_GLACIAL,
  DISCOVERY: POLL_DISCOVERY,
  WATCH_FALLBACK: POLL_WATCH_FALLBACK,
} as const;

/** Metrics data polling interval (ms). */
export const METRICS_POLL_INTERVAL = 30_000;

/** Heatmap data polling interval (ms). */
export const HEATMAP_POLL_INTERVAL = 30_000;

/** Detail-page resource polling interval (ms). */
export const DETAIL_POLL_INTERVAL = 30_000;

/** Detail-page fallback polling when watch is active (ms). */
export const DETAIL_WATCH_FALLBACK = 300_000;

/** Maximum entries in the API ETag cache before LRU eviction. */
export const MAX_ETAG_CACHE_SIZE = 80;

/** KubeGlass GitHub repository URL. */
export const GITHUB_URL = "https://github.com/kubeglass/kubeglass";

