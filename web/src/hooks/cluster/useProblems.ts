// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What needs attention, from the server (internal/problems): one row per
 * object, worst and newest first, with its other problems, its alerts and
 * the change that came before.
 */
import { keepPreviousData, useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";

import { kubeRetry } from "@/hooks/kube-query/polling";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import type { Summary } from "@/kinds/types";
import { apiClient, ApiError } from "@/lib/api";
import { getInNamespace } from "@/lib/per-namespace";
import { useAppStore } from "@/stores/appStore";
import type { Unreached } from "@/types/cluster";

/** An object in a row's namespace. */
export interface ProblemRef {
  kind: string;
  name: string;
}

/** Another problem on a row: the object's own, or one it causes in another object. */
export interface ProblemAlso {
  summary: Summary;
  count: number;
  /** Set when the problem is another object's, e.g. a Service left without endpoints. */
  object?: ProblemRef;
}

/** A firing alert about a row's object. */
export interface RowAlert {
  name: string;
  tone: "error" | "warn";
  severity: string;
  summary?: string;
  since?: string;
}

export interface ProblemRow {
  group: string;
  version: string;
  resource: string;
  kind: string;
  namespace?: string;
  name: string;
  uid: string;
  summary: Summary;
  /** Set when the row stands for the owner of several objects (a Deployment's pods). */
  owner?: { group?: string; kind: string; name: string };
  /** How many objects share the problem. */
  count: number;
  /** The owned object the summary is from: the pod whose logs say why. */
  from?: ProblemRef;
  also?: ProblemAlso[];
  /** Firing alerts about the object, besides the one the summary is. */
  alerts?: RowAlert[];
  /** The last recorded change to the object, or to config its pods read, before the problem began. */
  change?: ChangeEntry;
  /** The node, not ready or unreachable, the problem follows from; its row comes first. */
  nodeNotReady?: string;
  /**
   * The failed pod and container whose log says why, where neither the
   * row's object nor from is that pod: a failed Job's newest failed pod.
   */
  lastRun?: { pod: string; container: string };
  /**
   * Set when the row stands for count objects of its kind in its namespace
   * with the same problem, for the same reason, and no owner in common
   * (bare pods that can't be scheduled): what tells the row apart, which
   * stays while objects join and leave, and their names in order, the
   * first 100. The row's name is the longest-standing one's.
   */
  alike?: { key: string; names: readonly string[] };
  /** The cluster the row is from, where rows of several clusters meet (not from the server). */
  cluster?: string;
}

/** A firing alert whose labels name no object. */
export interface AlertRow {
  name: string;
  tone: "error" | "warn";
  /** The alert's severity label, e.g. critical. */
  severity: string;
  namespace?: string;
  summary?: string;
  since?: string;
  labels: Record<string, string>;
}

export interface ProblemsData {
  data: ProblemRow[];
  /** Firing alerts that name no object; those that do are on the object's row. */
  alerts?: AlertRow[];
  /** Sources the user can't read, e.g. "nodes" or "alerts". */
  unavailable?: string[];
  /** Sources whose list got no answer while the others did (a connection that broke off): asking again may find their problems. */
  unanswered?: string[];
  /** Allowed namespaces whose problems didn't come while the others' did (not from the server). */
  notChecked?: string[];
  /** Set when KubeGlass's rate limit is why every one of notChecked didn't come (not from the server). */
  notCheckedRateLimited?: boolean;
}

const problemsPath = (ns: string) => `/api/v1/problems${ns ? `?namespace=${encodeURIComponent(ns)}` : ""}`;

/** What the server reads only for the whole cluster: nodes, namespaces and the alerts. */
const CLUSTER_SOURCES = new Set(["nodes", "namespaces", "alerts"]);
const NO_NAMESPACES: readonly string[] = [];

/**
 * The problems in ns, or in every namespace for "". With allowed namespaces
 * set, every namespace is those, as in the lists: each is asked on its
 * own, which serves someone who may read only them (all of them in one
 * request, lib/per-namespace), and the whole cluster for what is in no
 * namespace (nodes, alerts that name none). Namespaces that fail are
 * named in notChecked, unless every one fails.
 */
async function fetchProblems(ns: string, allowed: readonly string[], signal: AbortSignal, cluster?: string): Promise<ProblemsData> {
  const get = async (n: string) => (await apiClient.get<ProblemsData>(problemsPath(n), { signal, cluster })) ?? { data: [] };
  if (ns || allowed.length === 0) return get(ns);
  const getIn = async (n: string) => (await getInNamespace<ProblemsData>(problemsPath, n, { signal, cluster })) ?? { data: [] };
  const [whole, ...each] = await Promise.allSettled([get(""), ...allowed.map(getIn)]);
  if (whole.status === "rejected") throw whole.reason;
  const answered = each.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (answered.length === 0) throw (each[0] as PromiseRejectedResult).reason;
  const notChecked = allowed.filter((_, i) => each[i]!.status === "rejected");
  // Each namespace counts against KubeGlass's rate limit: say so when it is why.
  const rateLimited = notChecked.length > 0 && each.every((r) => r.status === "fulfilled" || (r.reason instanceof ApiError && r.reason.status === 429));
  const wide = whole.value;
  const unanswered = [...new Set([...(wide.unanswered ?? []).filter((k) => CLUSTER_SOURCES.has(k)), ...answered.flatMap((r) => r.unanswered ?? [])])];
  return {
    ...wide,
    data: mergeProblems([wide.data.filter((p) => !p.namespace), ...answered.map((r) => r.data)]),
    alerts: wide.alerts?.filter((a) => !a.namespace || allowed.includes(a.namespace)),
    unavailable: [...new Set([...(wide.unavailable ?? []).filter((k) => CLUSTER_SOURCES.has(k)), ...answered.flatMap((r) => r.unavailable ?? [])])],
    unanswered: unanswered.length > 0 ? unanswered : undefined,
    ...(notChecked.length > 0 && { notChecked }),
    ...(rateLimited && { notCheckedRateLimited: true }),
  };
}

/** A problems query's key: every namespace's includes the allowed ones. */
const problemsKey = (ns: string, allowed: readonly string[]) => (ns || allowed.length === 0 ? ["problems", ns] : ["problems", ns, allowed.join(",")]);

export function useProblems(namespace: string, enabled = true) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const allowed = useAppStore((s) => s.allowedNamespacesByContext[s.currentContext] ?? NO_NAMESPACES);
  return useQuery<ProblemsData>({
    queryKey: problemsKey(ns, allowed),
    queryFn: ({ signal }) => fetchProblems(ns, allowed, signal),
    refetchInterval: 15_000,
    retry: kubeRetry,
    // No placeholder: the key is the namespace, and another namespace's
    // problems would show under the new one's name while it loads.
    enabled,
  });
}

const TONE_ORDER: Record<string, number> = { error: 0, warn: 1 };

/** What problemOrder reads of a row. */
interface OrderKey {
  tone: string;
  since?: string;
  cluster?: string;
  /** Set on a NotReady node's row: the node. */
  node?: string;
  /** The NotReady node the row's problem follows from. */
  nodeNotReady?: string;
}

/**
 * Rows in the server's order (problems.Collect): errors first, then the
 * newest, rows without a time last; then a NotReady node just above the
 * first row of its cluster that it explains (raiseNodes), though it has
 * been down longer than they have had their problem. Every list of
 * problems, merged from several clusters or with alerts, is ordered by
 * this, so a node never falls back under its rows.
 */
export function problemOrder<T>(rows: readonly T[], key: (row: T) => OrderKey): T[] {
  const time = (k: OrderKey) => (k.since ? Date.parse(k.since) : -Infinity);
  const sorted = rows.map((row, i) => ({ row, i, k: key(row) }))
    .sort((a, b) => (TONE_ORDER[a.k.tone] ?? 2) - (TONE_ORDER[b.k.tone] ?? 2) || time(b.k) - time(a.k) || a.i - b.i);
  for (const node of sorted.filter((x) => x.k.node)) {
    const at = sorted.indexOf(node);
    const to = sorted.findIndex((x) => x.k.nodeNotReady === node.k.node && x.k.cluster === node.k.cluster);
    if (to >= 0 && at > to) sorted.splice(to, 0, ...sorted.splice(at, 1));
  }
  return sorted.map((x) => x.row);
}

/** How problemOrder reads a problem row. */
const problemKey = (p: ProblemRow): OrderKey => ({
  tone: p.summary.tone, since: p.summary.since, cluster: p.cluster, nodeNotReady: p.nodeNotReady,
  node: p.kind === "Node" && p.summary.problem === "NodeNotReady" ? p.name : undefined,
});

/** Several clusters' problems in one list, ordered as the server orders each (problemOrder). */
export function mergeProblems(lists: readonly (readonly ProblemRow[])[]): ProblemRow[] {
  return problemOrder(lists.flat(), problemKey);
}

/** A row of what needs attention: an object's problem, or a firing alert that names no object. */
export type AttentionRow = { problem: ProblemRow; alert?: undefined } | { alert: AlertRow; problem?: undefined };

/**
 * Problems and the alerts that name no object in one list, ordered as the
 * server orders problems (problemOrder). A critical alert isn't left under
 * every warning.
 */
export function withAlerts(problems: readonly ProblemRow[], alerts: readonly AlertRow[]): AttentionRow[] {
  const rows: AttentionRow[] = [...problems.map((problem) => ({ problem })), ...alerts.map((alert) => ({ alert }))];
  return problemOrder(rows, (r) => (r.problem ? problemKey(r.problem) : { tone: r.alert.tone, since: r.alert.since }));
}

/** One other cluster's problems, for a page that shows several clusters. */
export interface OtherClusterProblems {
  cluster: string;
  /** Rows carry the cluster. */
  data: ProblemsData | undefined;
  isLoading: boolean;
  error: Error | null;
  /** Asks again. */
  refetch?: () => void;
}

/**
 * useProblems for other clusters than the current one (the clusters lists
 * show besides it), each asked on its own, so one slow cluster holds up
 * none of the others.
 */
export function useOtherClustersProblems(clusters: readonly string[], namespace: string, enabled = true): OtherClusterProblems[] {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const allowedBy = useAppStore((s) => s.allowedNamespacesByContext);
  const combine = useCallback((results: UseQueryResult<ProblemsData>[]) => clusters.map((cluster, i): OtherClusterProblems => {
    const r = results[i];
    return { cluster, data: r?.data, isLoading: !!r?.isLoading, error: r?.error ?? null, refetch: r ? () => void r.refetch() : undefined };
  }), [clusters]);
  return useQueries({
    queries: clusters.map((cluster) => ({
      queryKey: [...problemsKey(ns, allowedBy[cluster] ?? NO_NAMESPACES), "cluster", cluster],
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<ProblemsData> => {
        const res = await fetchProblems(ns, allowedBy[cluster] ?? NO_NAMESPACES, signal, cluster);
        return { ...res, data: res.data.map((p) => ({ ...p, cluster })) };
      },
      refetchInterval: 15_000,
      retry: kubeRetry,
      placeholderData: keepPreviousData,
      enabled,
    })),
    combine,
  });
}

export interface ClusterProblems {
  context: string;
  reachable: boolean;
  error?: string;
  /** Why an unreachable cluster couldn't be checked. */
  why?: Unreached;
  /** The server asks the cluster again in the background: this is its last known state, or slow. */
  rechecking?: boolean;
  /** Problem rows and alerts that name no object, by tone. */
  counts: { error: number; warn: number };
  problems?: ProblemRow[];
  /** The first few firing alerts that name no object. */
  alerts?: AlertRow[];
  /** Kinds the user may not list there. */
  unavailable?: string[];
  /** Kinds whose list got no answer there while the others did. */
  unanswered?: string[];
}

/** How soon to ask again while the server asks a slow cluster again in the background. */
const PENDING_RECHECK_MS = 5_000;

/**
 * The refetch interval of a check of every cluster: PENDING_RECHECK_MS
 * while the server asks one of them again in the background (its answer
 * says rechecking), to get that answer, else every. A cluster that stays
 * slow once that check ended isn't asked sooner.
 */
export function recheckWhilePending(entries: readonly { rechecking?: boolean; why?: Unreached }[] | null | undefined, every: number): number {
  return entries?.some((e) => e.rechecking) ? PENDING_RECHECK_MS : every;
}

/** Whether a check's answer counts the cluster as down: unreachable, and not only too slow, which is asked again. */
export function answeredDown(entry: { reachable: boolean; why?: Unreached }): boolean {
  return !entry.reachable && entry.why?.reason !== "slow";
}

/** Every cluster in the kubeconfig, with its worst problems. */
export function useClustersProblems(enabled = true) {
  return useQuery<ClusterProblems[]>({
    queryKey: ["contexts-problems"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<ClusterProblems[] | { data: ClusterProblems[] }>("/api/v1/contexts/problems", { signal });
      return Array.isArray(res) ? res : res?.data ?? [];
    },
    enabled,
    refetchInterval: (query) => recheckWhilePending(query.state.data, 30_000),
    placeholderData: keepPreviousData,
    // Also while the current cluster is down: then this is how you find one that works.
    networkMode: "always",
  });
}
