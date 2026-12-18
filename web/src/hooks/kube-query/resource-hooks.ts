// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { keepPreviousData, onlineManager, type Query, type QueryClient, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";

import { usedAllowedNamespaces } from "@/lib/allowed-namespaces";
import { apiClient, P } from "@/lib/api";
import { POLL_INTERVALS, POLL_SLOW } from "@/lib/constants";
import { slimKubeList } from "@/lib/kube-objects";
import { getInNamespace } from "@/lib/per-namespace";
import type { PodProblem } from "@/lib/pod-status";
import type { LimitRangeLike } from "@/lib/quota";
import { useAppStore } from "@/stores/appStore";
import type {
  APIEnvelope,
  APIGroupInfo,
  ClusterInfo,
  CronJob,
  DaemonSet,
  Deployment,
  HorizontalPodAutoscaler,
  Ingress,
  KubeContext,
  KubeEvent,
  KubeNode,
  Namespace,
  Pod,
  PodDisruptionBudget,
  ReplicaSet,
  Service,
  StatefulSet,
} from "@/types/kubernetes";

import { kubeRetry, refusedOutright, useWatchAwareInterval } from "./polling";

/** Compute staleTime from a poll interval that may be `false` (paused). */
function staleFromInterval(interval: number | false, cap = 30_000): number {
  return typeof interval === "number" ? Math.min(interval / 2, cap) : cap;
}

const NO_NAMESPACES: string[] = [];

/**
 * Namespaces the user limited the current cluster to in settings (the first
 * MAX_ALLOWED_NAMESPACES of them), or an empty list when there is no limit.
 */
export function useAllowedNamespaces(): string[] {
  return useAppStore((s) => usedAllowedNamespaces(s.allowedNamespacesByContext[s.currentContext]) ?? NO_NAMESPACES);
}

/**
 * List a namespaced resource. With an empty `ns` it lists across all
 * namespaces, or, when the cluster has allowed namespaces set, fetches each of
 * those and merges the results. Namespaces that fail (usually 403) are skipped
 * unless every one fails.
 */
async function listNamespaced<T extends { metadata?: object }>(
  resourcePath: string,
  ns: string,
  allowed: string[],
  signal?: AbortSignal,
): Promise<T[]> {
  const get = async (path: string) => {
    const res = await apiClient.get<APIEnvelope<T[]>>(path, { signal });
    return slimKubeList(res?.data ?? []);
  };
  if (ns) return get(`/api/v1/namespaces/${P(ns)}/${resourcePath}`);
  if (allowed.length === 0) return get(`/api/v1/${resourcePath}`);
  // Every allowed namespace in one request (lib/per-namespace).
  const getIn = async (n: string) => slimKubeList((await getInNamespace<APIEnvelope<T[]>>((x) => `/api/v1/namespaces/${P(x)}/${resourcePath}`, n, { signal }))?.data ?? []);
  const results = await Promise.allSettled(allowed.map(getIn));
  const lists = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (lists.length === 0) throw (results[0] as PromiseRejectedResult).reason;
  return lists.flat();
}

/** Query key for a namespaced list; all-namespace keys include the allowed set. */
function listKey(key: string, ns: string, allowed: string[]): readonly unknown[] {
  return ns || allowed.length === 0 ? [key, ns] : [key, ns, allowed.join(",")];
}

/**
 * What a list shows while its key's list loads: the one before it only when
 * that listed the same objects (the first `same` parts of the keys are
 * equal), such as events by other filters. Another namespace's objects
 * would show under the new one's name, so a list of other namespaces
 * starts empty and loading, as useObjects' do (rowsWhileLoading).
 */
export function whileSameList<T>(key: readonly unknown[], same: number) {
  return (previous: T | undefined, query: Query<T, Error, T, readonly unknown[]> | undefined): T | undefined => {
    const before = query?.queryKey;
    if (!before || before.length < same || key.length < same) return undefined;
    for (let i = 0; i < same; i++) if (before[i] !== key[i]) return undefined;
    return previous;
  };
}

/**
 * Loads a namespaced list into the cache entry its hook reads, e.g. on hover
 * of a navigation link, so the page opens with data.
 */
export function prefetchNamespacedList(queryClient: QueryClient, resource: string, namespace: string, allowed: string[]): Promise<void> {
  const ns = namespace && namespace !== "all" ? namespace : "";
  // Fills the cache only, like the deprecated prefetchQuery: no data back, errors dropped.
  return queryClient.query({
    queryKey: listKey(resource, ns, allowed),
    queryFn: ({ signal }) => listNamespaced(resource, ns, allowed, signal),
    staleTime: 15_000,
  }).then(() => undefined, () => undefined);
}

/** Loads the node list into the cache entry useNodes reads. */
export function prefetchNodes(queryClient: QueryClient): Promise<void> {
  // Fills the cache only, like the deprecated prefetchQuery: no data back, errors dropped.
  return queryClient.query({
    queryKey: ["nodes"],
    queryFn: async ({ signal }) => slimKubeList((await apiClient.get<APIEnvelope<KubeNode[]>>("/api/v1/nodes", { signal }))?.data ?? []),
    staleTime: 15_000,
  }).then(() => undefined, () => undefined);
}

// Typed hooks

export function useNamespaces<TResult = Namespace[]>(opts?: { select?: (data: Namespace[]) => TResult; enabled?: boolean }) {
  const allowed = useAllowedNamespaces();
  const queryClient = useQueryClient();
  const queryKey = allowed.length ? ["namespaces", allowed.join(",")] : ["namespaces"];
  // Asked on most pages: a user who may not list namespaces isn't asked again as each one mounts.
  const refused = refusedOutright(queryClient.getQueryState(queryKey));
  return useQuery<Namespace[], Error, TResult>({
    queryKey,
    queryFn: async ({ signal }) => {
      if (allowed.length) {
        // Users limited to a few namespaces usually cannot list or get them,
        // so the phase is assumed rather than read.
        return allowed.map((name): Namespace => ({ metadata: { name, uid: `allowed/${name}`, creationTimestamp: "" }, status: { phase: "Active" } }));
      }
      const res = await apiClient.get<APIEnvelope<Namespace[]>>("/api/v1/namespaces", { signal });
      return slimKubeList(res?.data ?? []);
    },
    staleTime: 60_000,
    refetchInterval: POLL_INTERVALS.VERY_SLOW,
    retryOnMount: !refused,
    select: opts?.select,
    enabled: opts?.enabled ?? true,
    retry: kubeRetry,
    placeholderData: keepPreviousData,
  });
}

export function usePods<TResult = Pod[]>(namespace?: string, opts?: { enabled?: boolean; select?: (data: Pod[]) => TResult }) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const allowed = useAllowedNamespaces();
  const interval = useWatchAwareInterval("pods", ns, POLL_INTERVALS.NORMAL);

  const key = listKey("pods", ns, allowed);
  return useQuery<Pod[], Error, TResult>({
    queryKey: key,
    queryFn: ({ signal }) => listNamespaced<Pod>("pods", ns, allowed, signal),
    staleTime: staleFromInterval(interval),
    refetchInterval: interval,
    enabled: opts?.enabled,
    select: opts?.select,
    retry: kubeRetry,
    placeholderData: whileSameList<Pod[]>(key, key.length),
  });
}

/**
 * Reads a namespace's pods as usePods lists them: the list a page's Pods
 * card keeps, while it is fresh, else asked for once and kept there. While
 * KubeGlass or the cluster doesn't answer it asks at once rather than wait
 * for the connection, so a check that reads it can end and say why. Then it
 * asks by itself if the Pods card's fetch is under way, since that one waits
 * for the connection before it asks or tries again, and joining it would too.
 */
export function usePodsReader(namespace: string): () => Promise<Pod[]> {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const queryClient = useQueryClient();
  const allowed = useAllowedNamespaces();
  const interval = useWatchAwareInterval("pods", ns, POLL_INTERVALS.NORMAL);
  return useCallback(() => {
    const queryKey = listKey("pods", ns, allowed);
    const staleTime = staleFromInterval(interval);
    const kept = queryClient.getQueryCache().find<Pod[]>({ queryKey, exact: true });
    const waiting = kept?.state.fetchStatus === "paused" || (kept?.state.fetchStatus === "fetching" && !onlineManager.isOnline());
    if (kept && waiting && kept.isStaleByTime(staleTime)) return listNamespaced<Pod>("pods", ns, allowed);
    return queryClient.query<Pod[]>({ queryKey, queryFn: ({ signal }) => listNamespaced<Pod>("pods", ns, allowed, signal), staleTime, networkMode: "always" });
  }, [queryClient, ns, allowed, interval]);
}

export function useDeployments<TResult = Deployment[]>(namespace?: string, opts?: { enabled?: boolean; select?: (data: Deployment[]) => TResult }) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const allowed = useAllowedNamespaces();
  const interval = useWatchAwareInterval("deployments", ns, POLL_INTERVALS.SLOW);

  const key = listKey("deployments", ns, allowed);
  return useQuery<Deployment[], Error, TResult>({
    queryKey: key,
    queryFn: ({ signal }) => listNamespaced<Deployment>("deployments", ns, allowed, signal),
    staleTime: staleFromInterval(interval),
    refetchInterval: interval,
    enabled: opts?.enabled,
    select: opts?.select,
    retry: kubeRetry,
    placeholderData: whileSameList<Deployment[]>(key, key.length),
  });
}

export function useServices<TResult = Service[]>(namespace?: string, opts?: { enabled?: boolean; select?: (data: Service[]) => TResult }) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const allowed = useAllowedNamespaces();
  const interval = useWatchAwareInterval("services", ns, POLL_INTERVALS.SLOW);

  const key = listKey("services", ns, allowed);
  return useQuery<Service[], Error, TResult>({
    queryKey: key,
    queryFn: ({ signal }) => listNamespaced<Service>("services", ns, allowed, signal),
    staleTime: staleFromInterval(interval),
    refetchInterval: interval,
    enabled: opts?.enabled,
    select: opts?.select,
    retry: kubeRetry,
    placeholderData: whileSameList<Service[]>(key, key.length),
  });
}

export function useNodes<TResult = KubeNode[]>(opts?: { select?: (data: KubeNode[]) => TResult; enabled?: boolean }) {
  return useQuery<KubeNode[], Error, TResult>({
    queryKey: ["nodes"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<KubeNode[]>>("/api/v1/nodes", { signal });
      return slimKubeList(res?.data ?? []);
    },
    staleTime: 30_000,
    refetchInterval: POLL_INTERVALS.VERY_SLOW,
    select: opts?.select,
    enabled: opts?.enabled ?? true,
    retry: kubeRetry,
    placeholderData: keepPreviousData,
  });
}

/**
 * GET /api/v1/events with the given filters. With no namespace and an
 * allowed-namespace list set, each allowed namespace is fetched and merged.
 */
async function listEvents(filters: Record<string, string>, allowed: string[], signal?: AbortSignal): Promise<KubeEvent[]> {
  const get = async (f: Record<string, string>) => {
    const query = new URLSearchParams(f).toString();
    const res = await apiClient.get<APIEnvelope<KubeEvent[]>>(query ? `/api/v1/events?${query}` : "/api/v1/events", { signal });
    return res?.data ?? [];
  };
  if (filters.namespace || allowed.length === 0) return get(filters);
  // Every allowed namespace in one request (lib/per-namespace).
  const getIn = async (namespace: string) => (await getInNamespace<APIEnvelope<KubeEvent[]>>((n) => `/api/v1/events?${new URLSearchParams({ ...filters, namespace: n })}`, namespace, { signal }))?.data ?? [];
  const results = await Promise.allSettled(allowed.map(getIn));
  const lists = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (lists.length === 0) throw (results[0] as PromiseRejectedResult).reason;
  return lists.flat().sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

/** Events in a namespace, or in every namespace the user can see, newest first. */
export function useEvents<TResult = KubeEvent[]>(namespace?: string, opts?: {
  select?: (data: KubeEvent[]) => TResult;
  /** Only these, as the events API filters them (type, reason). */
  filters?: Record<string, string>;
  /** How often to ask without a watch; every 5 s by default. */
  interval?: number;
}) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const allowed = useAllowedNamespaces();
  const interval = useWatchAwareInterval("events", ns, opts?.interval ?? POLL_INTERVALS.FAST);
  const filters = opts?.filters;

  const namespaces = listKey("events", ns, allowed);
  return useQuery<KubeEvent[], Error, TResult>({
    queryKey: filters ? [...namespaces, filters] : namespaces,
    queryFn: ({ signal }) => listEvents({ ...filters, ...(ns ? { namespace: ns } : {}) }, allowed, signal),
    staleTime: staleFromInterval(interval),
    refetchInterval: interval,
    select: opts?.select,
    retry: kubeRetry,
    // Other filters of the same namespaces' events keep the last ones meanwhile.
    placeholderData: whileSameList<KubeEvent[]>(namespaces, namespaces.length),
  });
}

/**
 * The kubelet's probe failures (Unhealthy warnings), for what restarts or
 * fails its checks while it runs: the events API sends only those, and
 * every 30 s. All of a cluster's events every 5 s were hundreds of KB a
 * tab on a busy cluster.
 */
export function useProbeFailureEvents(namespace?: string) {
  return useEvents(namespace, { filters: PROBE_FAILURES, interval: POLL_SLOW });
}

const PROBE_FAILURES = { type: "Warning", reason: "Unhealthy" };

/**
 * Events about one resource, newest first. `kind` is the API kind, such as
 * "Deployment"; without it, events for any kind with this name are included.
 * With includeOwned, also the events of everything it owns (a Deployment's
 * ReplicaSets and pods, a CronJob's Jobs and pods). With uid (eventsUID),
 * only this object's, not those of an earlier one of its name, as kubectl
 * describe shows them.
 */
export function useResourceEvents(namespace: string, kind: string | undefined, resourceName: string, opts?: { includeOwned?: boolean; uid?: string }) {
  const ns = namespace && namespace !== "_" ? namespace : "";
  const interval = useWatchAwareInterval("events", ns, POLL_INTERVALS.FAST);
  // The server needs all three to follow owner references.
  const includeOwned = !!opts?.includeOwned && !!ns && !!kind;
  const uid = opts?.uid ?? "";

  const key = ["resource-events", ns, kind ?? "", resourceName, includeOwned, uid];
  return useQuery<KubeEvent[]>({
    queryKey: key,
    queryFn: ({ signal }) => {
      const filters: Record<string, string> = { involvedName: resourceName };
      if (ns) filters.namespace = ns;
      if (kind) filters.involvedKind = kind;
      if (includeOwned) filters.includeOwned = "true";
      if (uid) filters.involvedUID = uid;
      return listEvents(filters, [], signal);
    },
    enabled: !!resourceName,
    staleTime: staleFromInterval(interval),
    refetchInterval: interval,
    retry: kubeRetry,
    // Another object's events never stand in for this one's.
    placeholderData: whileSameList<KubeEvent[]>(key, 4),
  });
}

// Factory functions for repetitive hooks

function createNamespacedListHook<T extends { metadata?: object }>(
  resourcePath: string,
  queryKey: string,
  defaults?: { refetchInterval?: number; staleTime?: number }
): (namespace?: string, opts?: { enabled?: boolean }) => UseQueryResult<T[], Error> {
  return function (namespace?: string, opts?: { enabled?: boolean }) {
    const ns = namespace && namespace !== "all" ? namespace : "";
    const allowed = useAllowedNamespaces();
    const baseInterval = defaults?.refetchInterval ?? POLL_INTERVALS.SLOW;
    const interval = useWatchAwareInterval(queryKey, ns, baseInterval);
    const key = listKey(queryKey, ns, allowed);
    return useQuery<T[], Error>({
      queryKey: key,
      queryFn: ({ signal }) => listNamespaced<T>(resourcePath, ns, allowed, signal),
      refetchInterval: interval,
      staleTime: defaults?.staleTime ?? staleFromInterval(interval),
      enabled: opts?.enabled,
      retry: kubeRetry,
      placeholderData: whileSameList<T[]>(key, key.length),
    });
  };
}

export const useStatefulSets = createNamespacedListHook<StatefulSet>("statefulsets", "statefulsets");

export const useDaemonSets = createNamespacedListHook<DaemonSet>("daemonsets", "daemonsets");

export const useCronJobs = createNamespacedListHook<CronJob>("cronjobs", "cronjobs");

export const useIngresses = createNamespacedListHook<Ingress>("ingresses", "ingresses");

export const useReplicaSets = createNamespacedListHook<ReplicaSet>("replicasets", "replicasets");

export const useHorizontalPodAutoscalers = createNamespacedListHook<HorizontalPodAutoscaler>("horizontalpodautoscalers", "horizontalpodautoscalers");

export const usePodDisruptionBudgets = createNamespacedListHook<PodDisruptionBudget>("poddisruptionbudgets", "poddisruptionbudgets");

export const useLimitRanges = createNamespacedListHook<LimitRangeLike>("limitranges", "limitranges");

// Context hooks

/** The kubeconfig's contexts, as the server reads them from the file now. */
export async function fetchContexts({ signal }: { signal?: AbortSignal } = {}): Promise<KubeContext[]> {
  const res = await apiClient.get<APIEnvelope<KubeContext[]>>("/api/v1/contexts", { signal });
  return res?.data ?? [];
}

export function useContexts(opts?: { enabled?: boolean }) {
  return useQuery<KubeContext[], Error>({
    queryKey: ["contexts"],
    queryFn: fetchContexts,
    staleTime: 30_000,
    refetchInterval: POLL_INTERVALS.GLACIAL,
    enabled: opts?.enabled ?? true,
    retry: kubeRetry,
    placeholderData: keepPreviousData,
    // Contexts are read from kubeconfig, not the K8s API - they should
    // load even when the cluster is unreachable (onlineManager offline).
    networkMode: "always",
  });
}

// Cluster Info (multi-distribution support)

export function useClusterInfo() {
  return useQuery<ClusterInfo, Error>({
    queryKey: ["cluster-info"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ClusterInfo>>("/api/v1/cluster/info", { signal });
      if (!res?.data) throw new Error("No cluster info data");
      return res.data;
    },
    staleTime: POLL_INTERVALS.GLACIAL,
    refetchInterval: POLL_INTERVALS.GLACIAL,
    retry: kubeRetry,
  });
}

// API Resource Discovery

export function useAPIGroups() {
  return useQuery<APIGroupInfo[], Error>({
    queryKey: ["api-groups"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<APIGroupInfo[]>>("/api/v1/resources/groups", { signal });
      return res?.data ?? [];
    },
    staleTime: POLL_INTERVALS.DISCOVERY,
    refetchInterval: POLL_INTERVALS.DISCOVERY,
    retry: kubeRetry,
    placeholderData: keepPreviousData,
  });
}

// Dynamic/CRD Resource hooks

// Dashboard aggregation

/** Server-side aggregated dashboard summary. */
interface DashboardSummaryData {
  nodes: { total: number; ready: number };
  pods: {
    total: number;
    running: number;
    pending: number;
    failed: number;
    /** Finished pods (a Job's); older servers don't send it. */
    succeeded?: number;
    crashLooping: number;
    /** Pods with any problem (see lib/pod-status), and how many of each. */
    needAttention: number;
    problems?: Partial<Record<PodProblem, number>>;
  };
  deployments: { total: number; available: number; degraded: number };
  events: { total: number; warnings: number };
  /** Sections the user may not list; their counts are zero, not known. */
  unavailable?: Array<"nodes" | "pods" | "deployments" | "events">;
}

export function useDashboardSummary() {
  return useQuery<DashboardSummaryData>({
    queryKey: ["dashboard-summary"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<DashboardSummaryData>>("/api/v1/dashboard/summary", { signal });
      if (!res?.data) throw new Error("Empty dashboard summary");
      return res.data;
    },
    staleTime: 15_000,
    refetchInterval: POLL_INTERVALS.NORMAL,
    retry: kubeRetry,
    placeholderData: keepPreviousData,
  });
}
