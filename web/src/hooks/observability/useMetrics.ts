// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { keepPreviousData, useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import type { ListData, NodeUsage } from "@/kinds/types";
import { usedAllowedNamespaces } from "@/lib/allowed-namespaces";
import { apiClient, ApiError, P, retryWontHelp } from "@/lib/api";
import { HEATMAP_POLL_INTERVAL, METRICS_POLL_INTERVAL } from "@/lib/constants";
import { useAppStore } from "@/stores/appStore";
import type {
  APIEnvelope,
  ClusterMetrics,
  PodMetrics,
} from "@/types/kubernetes";

/** Interval (ms) to re-check metrics availability after they've been flagged down. */
const METRICS_RECHECK_INTERVAL = 60_000;

const NO_NAMESPACES: readonly string[] = [];

/**
 * Returns true when the error indicates no metrics source is available (503).
 */
function isMetricsUnavailableError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 503;
}

/**
 * Wraps a metrics queryFn so that 503 (metrics unavailable) errors are
 * caught silently instead of propagating to React Query (which logs them
 * to the console). On a 503 the metrics-unavailable flag is set and
 * {@link fallback} is returned.
 */
async function quietMetricsFetch<T>(
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    const result = await fn();
    // If we got a successful response, Prometheus is back - clear the flag.
    if (useAppStore.getState().prometheusUnavailable) {
      useAppStore.getState().setPrometheusUnavailable(false);
    }
    return result;
  } catch (error) {
    if (isMetricsUnavailableError(error)) {
      useAppStore.getState().setPrometheusUnavailable(true);
      return fallback;
    }
    throw error;
  }
}

/**
 * Retry strategy for metrics queries: never retry 503 (Prometheus not
 * configured - it won't succeed on a second attempt), nor a request that
 * timed out. Retry other 5xx errors at most once. Never retry 4xx (client
 * errors).
 */
function metricsRetry(failureCount: number, error: Error): boolean {
  if (failureCount >= 1) return false;
  if (isMetricsUnavailableError(error) || retryWontHelp(error)) return false;
  if (error instanceof ApiError) {
    return error.status >= 500;
  }
  // Unknown error type (e.g. network failure) - allow one retry.
  return true;
}

export function useClusterMetrics() {
  const promUnavailable = useAppStore((s) => s.prometheusUnavailable);
  // This hook doubles as the Prometheus recheck query: when unavailable it
  // polls at PROMETHEUS_RECHECK_INTERVAL so we detect recovery automatically.
  const result = useQuery<ClusterMetrics | null>({
    queryKey: ["metrics", "cluster"],
    queryFn: ({ signal }) =>
      quietMetricsFetch(async () => {
        const res = await apiClient.get<APIEnvelope<ClusterMetrics>>("/api/v1/metrics/cluster", { signal });
        if (!res?.data) return null;
        return res.data;
      }, null),
    enabled: true,
    staleTime: 10_000,
    refetchInterval: promUnavailable ? METRICS_RECHECK_INTERVAL : METRICS_POLL_INTERVAL,
    retry: metricsRetry,
    placeholderData: keepPreviousData,
    meta: { metricsHook: true },
  });
  return result;
}

/**
 * How often a list's CPU and memory columns refresh: every 10 s while they
 * are on screen in a visible tab, every 30 s otherwise, at the user's
 * refresh speed.
 */
export const USAGE_ON_SCREEN_MS = 10_000;

/** Pod usage by "namespace/name", with the allowed namespaces whose usage couldn't be read for another reason than permission. */
export type PodUsage = Map<string, PodMetrics> & { failed?: readonly string[] };

/** Forgets the usage refusals once the tab is on another cluster or Act As identity, even for a moment. */
function useForgetRefusalsOnIdentity(): void {
  const who = useAppStore((s) => identityOf(s));
  useEffect(() => {
    refusals(who);
  }, [who]);
}

/**
 * CPU and memory of every pod in a namespace ("all" for every namespace),
 * keyed by "namespace/name". interval overrides the 30 s refresh.
 */
export function useNamespacePodMetrics(namespace: string, enabled = true, interval: number | false = HEATMAP_POLL_INTERVAL) {
  const promUnavailable = useAppStore((s) => s.prometheusUnavailable);
  // Every namespace is the allowed ones, when the cluster has them, as the lists list them.
  const allowedAll = useAllowedNamespaces();
  const allowed = namespace === "all" ? allowedAll : NO_NAMESPACES;
  useForgetRefusalsOnIdentity();
  return useQuery<PodUsage>({
    queryKey: ["metrics", "pods", namespace, allowed.join(",")],
    queryFn: ({ signal }) => quietMetricsFetch(() => fetchPodMetrics(namespace, signal, undefined, allowed), new Map()),
    enabled: enabled && !!namespace && !promUnavailable,
    staleTime: 5_000,
    refetchInterval: interval,
    retry: metricsRetry,
    placeholderData: keepPreviousData,
    meta: { metricsHook: true },
  });
}

/** CPU and memory use of every node, in percent, keyed by node name. interval overrides the 30 s refresh. */
export function useNodeMetrics(enabled = true, interval: number | false = HEATMAP_POLL_INTERVAL) {
  const promUnavailable = useAppStore((s) => s.prometheusUnavailable);
  return useQuery<Map<string, NodeUsage>>({
    queryKey: ["metrics", "nodes"],
    queryFn: ({ signal }) => quietMetricsFetch(() => fetchNodeUsage(signal), new Map()),
    enabled: enabled && !promUnavailable,
    staleTime: 5_000,
    refetchInterval: interval,
    retry: metricsRetry,
    placeholderData: keepPreviousData,
    meta: { metricsHook: true },
  });
}

/**
 * How long a namespace that refused its pod usage isn't asked again: RBAC
 * rarely changes. Sooner when the list starts reading the namespace, after
 * a pull to refresh, and on another cluster or Act As identity.
 */
const REFUSED_FOR_MS = 5 * 60_000;

/** Namespaces whose pod usage was refused lately, by cluster and namespace, until when. */
const refusedUntil = new Map<string, number>();
/** The cluster and Act As identity those refusals were for. */
let refusalsOf = "";

/** The tab's cluster and Act As identity. */
function identityOf(s: { currentContext: string; impersonation: { user: string; groups: string[] } | null }): string {
  return s.impersonation ? `${s.currentContext}\n${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : s.currentContext;
}

/** The refusals, forgotten when they were another cluster's or identity's. */
function refusals(who: string): Map<string, number> {
  if (who !== refusalsOf) {
    refusedUntil.clear();
    refusalsOf = who;
  }
  return refusedUntil;
}

const refusalKey = (cluster: string | undefined, namespace: string) => `${cluster ?? useAppStore.getState().currentContext}\n${namespace}`;

/**
 * Forgets the usage refusals of these namespaces on the cluster (the
 * current one by default), or every refusal. Says whether there were any.
 */
export function forgetRefusedMetrics(namespaces?: readonly string[], cluster?: string): boolean {
  const map = refusals(identityOf(useAppStore.getState()));
  if (!namespaces) {
    const had = map.size > 0;
    map.clear();
    return had;
  }
  let had = false;
  for (const ns of namespaces) had = map.delete(refusalKey(cluster, ns)) || had;
  return had;
}

/**
 * For a list of pods: once it reads pods in a namespace that refused it
 * before (listRefused, the allowed namespaces it may not list), asks that
 * namespace's usage again. The user was let in, and its usage refusal is
 * as old as the list's.
 */
export function useUsageAgainWhereListed(scope: string, listRefused: readonly string[] | undefined): void {
  const queryClient = useQueryClient();
  const before = useRef<{ scope: string; refused: readonly string[] } | undefined>(undefined);
  const refusedKey = listRefused?.join(",");
  useEffect(() => {
    if (refusedKey === undefined) return; // not listed yet
    const refused = refusedKey === "" ? NO_NAMESPACES : refusedKey.split(",");
    const was = before.current;
    before.current = { scope, refused };
    if (!was || was.scope !== scope) return;
    const listed = was.refused.filter((ns) => !refused.includes(ns));
    if (listed.length > 0 && forgetRefusedMetrics(listed)) void queryClient.invalidateQueries({ queryKey: ["metrics", "pods"] });
  }, [scope, refusedKey, queryClient]);
}

/**
 * Pod usage by "namespace/name" ("all" for every namespace), on the current
 * cluster or the one named. With allowed namespaces, every namespace is
 * those, read in one request that asks each as the user (GET
 * /api/v1/top/pods?namespaces=), as a user limited to them may not ask
 * across the cluster. Those that refused aren't asked again for a while.
 */
async function fetchPodMetrics(namespace: string, signal?: AbortSignal, cluster?: string, allowed: readonly string[] = NO_NAMESPACES): Promise<PodUsage> {
  const get = (url: string) => apiClient.get<APIEnvelope<PodMetrics[]> & { meta?: { refused?: string[]; failed?: string[] } }>(url, { signal, cluster });
  let pods: PodMetrics[];
  let failed: string[] | undefined;
  if (namespace !== "all") {
    pods = (await get(`/api/v1/metrics/namespaces/${P(namespace)}/pods`))?.data ?? [];
  } else if (allowed.length === 0) {
    // The top endpoint lists every namespace when given none.
    pods = (await get("/api/v1/top/pods?limit=5000"))?.data ?? [];
  } else {
    const now = Date.now();
    const who = identityOf(useAppStore.getState());
    const asked = allowed.filter((ns) => (refusals(who).get(refusalKey(cluster, ns)) ?? 0) <= now);
    if (asked.length === 0) return new Map();
    const res = await get(`/api/v1/top/pods?${new URLSearchParams({ limit: "5000", namespaces: asked.join(",") })}`);
    // Not kept when the tab moved to another cluster or identity meanwhile.
    for (const ns of res?.meta?.refused ?? []) refusals(who).set(refusalKey(cluster, ns), now + REFUSED_FOR_MS);
    pods = res?.data ?? [];
    if (res?.meta?.failed?.length) failed = res.meta.failed;
  }
  const map: PodUsage = new Map<string, PodMetrics>();
  for (const pod of pods) {
    map.set(`${pod.namespace}/${pod.podName}`, pod);
  }
  if (failed) map.failed = failed;
  return map;
}

/** Node usage in percent by node name, on the current cluster or the one named. */
async function fetchNodeUsage(signal?: AbortSignal, cluster?: string): Promise<Map<string, NodeUsage>> {
  const res = await apiClient.get<APIEnvelope<{ nodeName: string; cpuUsagePercent: number; memoryUsagePercent: number }[]>>("/api/v1/top/nodes", { signal, cluster });
  return new Map((res?.data ?? []).map((n) => [n.nodeName, { cpuPercent: n.cpuUsagePercent, memoryPercent: n.memoryUsagePercent }]));
}

/**
 * Pod or node usage on other clusters than the current one, for a list
 * that shows several: what each cluster's rows read in place of the
 * current cluster's. A cluster without a metrics source has none, which
 * says nothing about the current cluster's.
 */
export function useOtherClustersUsage(what: "pods" | "nodes" | undefined, clusters: readonly string[], namespace: string, interval: number | false): ReadonlyMap<string, ListData> {
  // Each cluster's allowed namespaces, as its rows are listed.
  const allowedBy = useAppStore((s) => s.allowedNamespacesByContext);
  const combine = useCallback((results: UseQueryResult<Map<string, PodMetrics> | Map<string, NodeUsage>>[]) => new Map(clusters.map((cluster, i): [string, ListData] => {
    const data = results[i]?.data;
    return [cluster, what === "pods" ? { podMetrics: data as Map<string, PodMetrics> | undefined } : what === "nodes" ? { nodeMetrics: data as Map<string, NodeUsage> | undefined } : {}];
  })), [clusters, what]);
  return useQueries({
    queries: clusters.map((cluster) => {
      const allowed = what === "pods" && namespace === "all" ? usedAllowedNamespaces(allowedBy[cluster]) ?? NO_NAMESPACES : NO_NAMESPACES;
      return {
      queryKey: ["metrics", what, what === "pods" ? namespace : "", "cluster", cluster, allowed.join(",")],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        try {
          return what === "pods" ? await fetchPodMetrics(namespace, signal, cluster, allowed) : await fetchNodeUsage(signal, cluster);
        } catch (error) {
          if (isMetricsUnavailableError(error)) return new Map();
          throw error;
        }
      },
      enabled: !!what,
      staleTime: 5_000,
      refetchInterval: interval,
      retry: metricsRetry,
      placeholderData: keepPreviousData,
      meta: { metricsHook: true },
      };
    }),
    combine,
  });
}

export function usePodMetrics(namespace: string, pod: string) {
  const promUnavailable = useAppStore((s) => s.prometheusUnavailable);
  const result = useQuery<PodMetrics | null>({
    queryKey: ["metrics", "pod", namespace, pod],
    queryFn: ({ signal }) =>
      quietMetricsFetch(async () => {
        const res = await apiClient.get<APIEnvelope<PodMetrics>>(`/api/v1/metrics/namespaces/${P(namespace)}/pods/${P(pod)}`, { signal });
        if (!res?.data) return null;
        return res.data;
      }, null),
    enabled: !!namespace && !!pod && !promUnavailable,
    staleTime: 15_000,
    refetchInterval: HEATMAP_POLL_INTERVAL,
    retry: metricsRetry,
    placeholderData: keepPreviousData,
    meta: { metricsHook: true },
  });
  return result;
}

