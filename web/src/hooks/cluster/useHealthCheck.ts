// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { anySignal } from "@/lib/abort";
import { apiClient, ApiError, isDemoMode } from "@/lib/api";
import { useClusterSetup } from "@/lib/cluster-setup";
import { HEALTH_CHECK_INTERVAL_MS } from "@/lib/constants";
import { useAppStore } from "@/stores/appStore";
import type { Unreached } from "@/types/cluster";

export interface HealthStatus {
  healthy: boolean;
  /** Classified reason when unhealthy. */
  reason?: "network" | "server" | "timeout" | "cluster" | "unknown";
  /**
   * With reason "cluster": why the server couldn't reach it, when it said;
   * when healthy, why a cluster that answered refused (expired credentials).
   */
  why?: Unreached;
  /** HTTP status code (if the server responded). */
  statusCode?: number;
  /**
   * The last check failed after earlier ones passed: still counted as
   * healthy, and checked again at once (see RECHECK_MS).
   */
  rechecking?: boolean;
  /** How many checks in a row found the cluster not answering, for the back-off (downInterval). */
  failures?: number;
}

/** How long the cluster probe waits before calling the cluster unreachable. */
const CLUSTER_PROBE_TIMEOUT_MS = 8_000;

/**
 * A connection that answered is not called lost on one failed check: a
 * slow answer or one dropped request would cover a page that works. The
 * check is made again this soon, and only a second failure in a row counts.
 */
const RECHECK_MS = 2_000;

/** How often the check runs while the connection is down, so it comes back soon after it answers. */
const DOWN_INTERVAL_MS = 3_000;

/** The longest wait between checks of a cluster that keeps not answering. */
const MAX_DOWN_INTERVAL_MS = 60_000;

/**
 * How long to wait before checking again while the connection is down. The
 * KubeGlass server is checked every few seconds; a cluster that doesn't
 * answer is checked less often each time (3, 6, 12 … up to 60 s), since
 * each check waits for it, and the server answers each with a request of
 * its own to the cluster.
 */
export function downInterval(health: Pick<HealthStatus, "reason" | "failures">): number {
  if (health.reason !== "cluster") return DOWN_INTERVAL_MS;
  return Math.min(MAX_DOWN_INTERVAL_MS, DOWN_INTERVAL_MS * 2 ** Math.max(0, (health.failures ?? 1) - 1));
}

/**
 * KubeGlass's /healthz always answers 200, so a 5xx there comes from a
 * proxy in front (Vite, an ingress) that can't reach KubeGlass.
 */
const fromProxy = (status: number) => status >= 500;

/** Asks the KubeGlass server, then the cluster behind it, once. */
async function probe(signal: AbortSignal): Promise<HealthStatus> {
  try {
    await apiClient.get<{ status: string }>("/healthz", { signal, retries: 0 });
    // KubeGlass answered; from now on a failure is a lost connection, not a first run.
    if (!isDemoMode()) useClusterSetup.setState({ serverAnswered: true });
    // Backend is alive - now verify the K8s cluster is reachable. The
    // server asks the API server's /version, which every user may read,
    // and answers 200 either way, so the check is never refused and logs
    // no error. A 502 is the server's older answer for a cluster that
    // doesn't. An API server that doesn't answer at all is given up on
    // sooner than the server's request timeout.
    let clusterSignal: AbortSignal | undefined;
    try {
      // Inside this try: nothing here may read as the server being down.
      clusterSignal = anySignal([signal, AbortSignal.timeout(CLUSTER_PROBE_TIMEOUT_MS)]);
      const res = await apiClient.get<{ data?: { reachable?: boolean; why?: Unreached } }>("/api/v1/cluster/reach", { signal: clusterSignal, retries: 0 });
      if (res?.data?.reachable === false) return { healthy: false, reason: "cluster", ...(res.data.why && { why: res.data.why }) };
      // It answered, refusing the credentials or the user: connected, with why.
      if (res?.data?.why) return { healthy: true, why: res.data.why };
    } catch (clusterErr) {
      if (clusterErr instanceof ApiError && clusterErr.status === 502) {
        return { healthy: false, reason: "cluster", statusCode: 502 };
      }
      if (!signal.aborted && clusterSignal?.aborted) {
        return { healthy: false, reason: "cluster" };
      }
      // Any other answer still means the cluster is reachable.
    }
    return { healthy: true };
  } catch (err) {
    if (err instanceof ApiError) {
      return { healthy: false, reason: fromProxy(err.status) ? "network" : "unknown", statusCode: err.status };
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      return { healthy: false, reason: "timeout" };
    }
    if (err instanceof TypeError) {
      // TypeError is thrown by fetch for network-level failures (DNS, CORS, etc.)
      return { healthy: false, reason: "network" };
    }
    if (import.meta.env.DEV) console.warn("[healthz] Unexpected health check error:", err);
    return { healthy: false, reason: "unknown" };
  }
}

/**
 * Checks the connection: whether the KubeGlass server answers, and the
 * cluster behind it. Every caller shares one check (one query); what
 * follows from its answer happens once, in useConnectionMonitor.
 */
export function useHealthCheck() {
  const queryClient = useQueryClient();
  const checked = useClusterSetup((s) => s.checked);
  return useQuery<HealthStatus>({
    queryKey: ["healthz"],
    queryFn: async ({ signal }) => {
      const status = await probe(signal);
      if (status.healthy) return status;
      // Healthy until now: check again before saying anything.
      const last = queryClient.getQueryData<HealthStatus>(["healthz"]);
      if (last?.healthy && !last.rechecking) return { healthy: true, rechecking: true };
      // Counted for the back-off while the cluster stays down.
      if (status.reason === "cluster") return { ...status, failures: (last?.reason === "cluster" ? last.failures ?? 1 : 0) + 1 };
      return status;
    },
    refetchInterval: (query) => {
      if (isDemoMode()) return false;
      const data = query.state.data;
      if (data?.rechecking) return RECHECK_MS;
      return data?.healthy === false ? downInterval(data) : HEALTH_CHECK_INTERVAL_MS;
    },
    // Not before main.tsx knows whether this is the demo or setup server.
    enabled: checked,
    retry: false,
    staleTime: HEALTH_CHECK_INTERVAL_MS,
    // Must always fire - even when onlineManager reports "offline" (backend
    // unreachable) - otherwise the health probe would pause and we'd never
    // detect recovery.
    networkMode: "always",
  });
}

/** The event a socket that closed unexpectedly sends, so the connection is checked at once. */
const CHECK_EVENT = "kubeglass:check-connection";

/**
 * Asks for a connection check now, as a WebSocket that closed unexpectedly
 * does: the server may have stopped, and the next timed check could be up
 * to 15 s away.
 */
export function checkConnectionSoon(): void {
  window.dispatchEvent(new Event(CHECK_EVENT));
}

/** Whether the browser says it is online. */
export function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
}

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/** A check soon, but at most one every RECHECK_MS however many sockets ask. */
function throttledCheck(queryClient: QueryClient) {
  let last = 0;
  return () => {
    const now = Date.now();
    if (now - last < RECHECK_MS) return;
    last = now;
    void queryClient.refetchQueries({ queryKey: ["healthz"] });
  };
}

/**
 * What follows from the connection check, run once for the whole app (in
 * Root): it pauses every other query while the connection is down (the
 * onlineManager in main.tsx reads backendHealthy), notes that the current
 * cluster answered, and when the connection comes back refreshes the data
 * once and plays the chime. It also checks at once when a socket asks
 * (checkConnectionSoon) or the browser goes on or off line.
 */
export function useConnectionMonitor(): void {
  const { data } = useHealthCheck();
  const healthy = data?.healthy;
  const setBackendHealthy = useAppStore((s) => s.setBackendHealthy);
  const currentContext = useAppStore((s) => s.currentContext);
  const queryClient = useQueryClient();
  const prevHealthy = useRef<boolean | undefined>(undefined);
  const prevContext = useRef(currentContext);

  useEffect(() => {
    // Intentionally no fallback (`?? true`): the store changes only once the
    // check has answered, keeping queries paused until then.
    if (healthy === undefined) return;
    // Moving from an unreachable cluster to one that answers is a switch,
    // not a recovery.
    const switched = prevContext.current !== currentContext;
    prevContext.current = currentContext;
    if (healthy && !isDemoMode()) useClusterSetup.setState({ clusterAnswered: currentContext });
    if (!switched && prevHealthy.current === false && healthy) {
      // Mark every other query stale, so the pages show fresh data.
      void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "healthz" });
      playRecoveryChime();
    }
    prevHealthy.current = healthy;
    setBackendHealthy(healthy);
  }, [healthy, currentContext, setBackendHealthy, queryClient]);

  useEffect(() => {
    if (isDemoMode()) return;
    const check = throttledCheck(queryClient);
    window.addEventListener(CHECK_EVENT, check);
    window.addEventListener("online", check);
    window.addEventListener("offline", check);
    return () => {
      window.removeEventListener(CHECK_EVENT, check);
      window.removeEventListener("online", check);
      window.removeEventListener("offline", check);
    };
  }, [queryClient]);
}

/** Whether the current cluster has answered since this page loaded: what it shows is real, if old. */
export function useClusterAnswered(): boolean {
  const currentContext = useAppStore((s) => s.currentContext);
  const answered = useClusterSetup((s) => s.clusterAnswered);
  return !!currentContext && answered === currentContext;
}

/**
 * Says the page in view shows the current cluster's objects (a list's rows,
 * an object), once loaded: while the first check is on its way, the page
 * then shows instead of the Connecting cover. It doesn't count as the
 * cluster answering: the server's cache can still serve a cluster that
 * went down.
 */
export function usePageShowsData(loaded: boolean): void {
  const currentContext = useAppStore((s) => s.currentContext);
  // When the data arrives: what a page still shows as the cluster switches is the last one's.
  const was = useRef(false);
  useEffect(() => {
    if (loaded && !was.current && currentContext && !isDemoMode()) useClusterSetup.setState({ dataShown: currentContext });
    was.current = loaded;
  }, [loaded, currentContext]);
}

/** Whether a page showed the current cluster's objects in this page load (usePageShowsData). */
export function useClusterDataShown(): boolean {
  const currentContext = useAppStore((s) => s.currentContext);
  const shown = useClusterSetup((s) => s.dataShown);
  return !!currentContext && shown === currentContext;
}

/** Settings and Clusters › Add cluster are where people fix the connection: they show even without one. */
export function pageHandlesConnection(pathname: string, search: string): boolean {
  return pathname === "/settings" || (pathname === "/clusters" && new URLSearchParams(search).get("tab") === "add");
}

/** How long the first check may take before the UI says it can't reach the server. */
export const CONNECT_WAIT_MS = 10_000;

/**
 * Where the connection stands, for what the page says:
 * - connecting: the first check is on its way (for up to 10 s),
 * - ok: the server and the cluster answer,
 * - cluster: the server answers but the cluster's API server doesn't,
 * - noServer: the server never answered (a first run, or KubeGlass isn't running),
 * - lost: the server answered before and doesn't now,
 * - offline: a check failed while the browser says it is offline.
 */
export type Reach = "connecting" | "ok" | "cluster" | "noServer" | "lost" | "offline";

export function reachOf(health: HealthStatus | undefined, serverAnswered: boolean, late: boolean, online = true): Reach {
  if (!health) return late && !serverAnswered ? "noServer" : "connecting";
  if (health.healthy) return "ok";
  if (!online && serverAnswered) return "offline";
  if (health.reason === "cluster") return "cluster";
  if (health.reason === "network" || health.reason === "timeout") return serverAnswered ? "lost" : "noServer";
  return "lost";
}

/**
 * Whether the page is covered by the connection's state instead of
 * showing: while connecting, unless the page has the cluster's objects
 * already (dataShown), and when the cluster (or server) stopped answering
 * before the current cluster ever did, so there is nothing to show. A
 * cluster that answered keeps its page, with the banner over it saying the
 * data may be out of date.
 */
export function coversPage(reach: Reach, clusterAnswered: boolean, dataShown = false): boolean {
  if (reach === "ok") return false;
  if (reach === "connecting") return !dataShown;
  return !clusterAnswered;
}

export function useServerReach(): { reach: Reach; health: HealthStatus | undefined; retry: () => void; retrying: boolean } {
  const query = useHealthCheck();
  const serverAnswered = useClusterSetup((s) => s.serverAnswered);
  const [late, setLate] = useState(() => performance.now() >= CONNECT_WAIT_MS);
  const waiting = !query.data && !late;
  useEffect(() => {
    if (!waiting) return;
    const id = setTimeout(() => setLate(true), Math.max(0, CONNECT_WAIT_MS - performance.now()));
    return () => clearTimeout(id);
  }, [waiting]);
  const { refetch } = query;
  const online = useBrowserOnline();
  // Sample data has no server to connect to: the pages show their own loading until it answers.
  const reach = isDemoMode() && !query.data ? "ok" : reachOf(query.data, serverAnswered, late, online);
  return { reach, health: query.data, retry: () => void refetch(), retrying: query.isFetching };
}

/**
 * Rising three-tone chime (C5 -> E5 -> G5 major triad) for connection recovery.
 * Only plays when {@link useAppStore.soundEnabled} is true and the user has not
 * opted into `prefers-reduced-motion`. Matches the notification chime pattern
 * in NotificationsPanel.
 */
function playRecoveryChime() {
  if (!useAppStore.getState().soundEnabled) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;

    const playTone = (freq: number, start: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.05, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur);
    };

    playTone(523.25, now, 0.10);        // C5
    playTone(659.25, now + 0.08, 0.12); // E5
    playTone(783.99, now + 0.16, 0.16); // G5

    setTimeout(() => void ctx.close(), 500);
  } catch {
    // AudioContext unavailable (no prior user gesture or hardware issue)
  }
}
