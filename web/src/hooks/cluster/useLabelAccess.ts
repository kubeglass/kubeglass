// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Whether the user may change which namespaces are in a project, as
 * POST /api/v1/projects/apply does it: label namespaces (patch) and make
 * new ones (create).
 *
 * The cluster-wide answer comes first; when it doesn't allow labeling
 * every namespace, each namespace is asked about in itself, as the API
 * server checks a namespace's own requests. Each namespace's answer is a
 * cache entry of its own, shared by the pages and the project dialog and
 * kept while the namespaces asked about change; the questions asked in
 * the same moment go to the server together, 50 at a time. A namespace
 * the server couldn't check is unknown, and only that one.
 */
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { askCanI } from "@/hooks/security/can-i";
import { apiClient, isDemoMode } from "@/lib/api";
import { useClusterMarks } from "@/lib/cluster-marks";
import type { APIEnvelope, PermissionBatchResponse, PermissionCheck } from "@/types";

/** The server takes at most 50 checks at a time (api.authzMaxChecks). */
const BATCH = 50;

/** The most namespaces a page asks about for its buttons: two batches. */
export const MAX_ASKED = 100;

/** May the user label the namespace: patch it, asked as the API server sees it, in itself. */
const patchCheck = (ns: string): PermissionCheck => ({ verb: "patch", resource: "namespaces", group: "", namespace: ns, name: ns });
const CLUSTER_CHECKS: PermissionCheck[] = [
  { verb: "create", resource: "namespaces", group: "" },
  { verb: "patch", resource: "namespaces", group: "" },
];

/** One namespace's answer: may label it, may not (and the binding that would allow it), or the server couldn't check. */
export type LabelAnswer = { allowed: true } | { allowed: false; binding?: string } | { unchecked: true };

interface Asking {
  ns: string;
  resolve: (answer: LabelAnswer) => void;
  reject: (err: unknown) => void;
}

let queue: Asking[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;

/** Sends the questions asked since the last flush, 50 to a request. */
function flush() {
  flushTimer = undefined;
  const asked = queue;
  queue = [];
  for (let i = 0; i < asked.length; i += BATCH) {
    const part = asked.slice(i, i + BATCH);
    Promise.resolve().then(() => apiClient.post<APIEnvelope<PermissionBatchResponse>>("/api/v1/authz/can-i", { checks: part.map((a) => patchCheck(a.ns)) })).then((resp) => {
      const results = resp?.data?.results ?? [];
      part.forEach((a, j) => {
        const r = results[j];
        // One the server couldn't run is no answer, for this namespace only.
        if (!r || r.evaluationError) a.resolve({ unchecked: true });
        else a.resolve(r.allowed ? { allowed: true } : { allowed: false, binding: r.requiredBinding });
      });
    }, (err: unknown) => part.forEach((a) => a.reject(err)));
  }
}

/** Whether the user may label ns, asked together with the others asked in the same moment. */
function askLabel(ns: string): Promise<LabelAnswer> {
  if (isDemoMode()) return Promise.resolve({ allowed: true });
  return new Promise((resolve, reject) => {
    queue.push({ ns, resolve, reject });
    flushTimer ??= setTimeout(flush, 0);
  });
}

export interface LabelAccess {
  /** The cluster-wide answer came, or couldn't: until then every namespace is pending. */
  settled: boolean;
  /** The user may create namespaces; undefined when the server couldn't say. */
  create: boolean | undefined;
  /** The user may label every namespace (patch them across the cluster). */
  all: boolean;
  /** The binding that would let the user label any namespace, in the server's words. */
  clusterBinding?: string;
  /** Changes are off on this cluster (marked read-only, or KubeGlass is). */
  readOnly: boolean;
  /** The namespaces asked about. */
  asked: ReadonlySet<string>;
  /** The answers that came, by namespace. */
  answers: ReadonlyMap<string, LabelAnswer>;
}

/** What is known of labeling one namespace: yes (or the server couldn't check, so the dry run decides), no, on its way, or not asked. */
export type LabelState = "yes" | "no" | "pending" | "unasked";

export function labelState(access: LabelAccess, ns: string): LabelState {
  if (access.readOnly) return "no";
  if (access.all) return "yes";
  const answer = access.settled ? access.answers.get(ns) : undefined;
  if (!answer) return access.asked.has(ns) ? "pending" : "unasked";
  return "unchecked" in answer || answer.allowed ? "yes" : "no";
}

/** The binding that would let the user label ns, when the answer was no. */
export function labelBinding(access: LabelAccess, ns: string | undefined): string | undefined {
  const answer = ns ? access.answers.get(ns) : undefined;
  return answer && "allowed" in answer && !answer.allowed ? answer.binding : undefined;
}

/**
 * Whether the user may change which namespaces are in a project, or make
 * one: offered unless the user may not create namespaces and every
 * namespace there is (total of them, asked those first) was asked about
 * and refused. While an answer is on its way, when the server couldn't
 * check, or with namespaces not asked about, it is offered, as the app's
 * other gates are: the dry run says what would fail.
 */
export function mayChangeProjects(access: LabelAccess, total: number): boolean {
  if (access.readOnly) return false;
  if (!access.settled || access.create !== false || access.all) return true;
  if ([...access.asked].some((ns) => labelState(access, ns) !== "no")) return true;
  return access.asked.size < total;
}

/**
 * The namespaces a page asks about: the allowed ones first, then those of
 * first (a project's), then the rest, up to MAX_ASKED.
 */
export function askOrder(names: readonly string[], allowed: readonly string[], first: readonly string[] = []): string[] {
  const known = new Set(names);
  return [...new Set([...allowed.filter((ns) => known.has(ns)), ...first, ...names])].slice(0, MAX_ASKED);
}

/**
 * LabelAccess for the namespaces asked about; enabled false (a read-only
 * cluster, namespaces still loading) asks nothing.
 */
export function useLabelAccess(asked: readonly string[], enabled = true): LabelAccess {
  const markedReadOnly = useClusterMarks().readOnly;
  const cluster = useQuery({
    queryKey: ["authz", "label-namespaces"],
    // An answer that couldn't come is kept as one: TanStack would put a failed query back to pending each time it asks again.
    queryFn: async ({ signal }): Promise<{ create: boolean | undefined; all: boolean; binding?: string; readOnly: boolean }> => {
      try {
        const [create, patchAll] = (await askCanI(CLUSTER_CHECKS, signal)).results;
        return { create: create?.allowed ?? false, all: patchAll?.allowed ?? false, binding: patchAll?.requiredBinding, readOnly: !!create?.readOnly || !!patchAll?.readOnly };
      } catch {
        return { create: undefined, all: false, readOnly: false };
      }
    },
    enabled: enabled && !markedReadOnly,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const settled = cluster.data !== undefined;
  const all = cluster.data?.all ?? false;
  const key = asked.join("\n");
  // Stable as long as the answers are: combine keeps the same map while no answer changed.
  const combine = useCallback((results: UseQueryResult<LabelAnswer>[]) => {
    const names = key ? key.split("\n") : [];
    const answers = new Map<string, LabelAnswer>();
    results.forEach((r, i) => {
      if (r.data) answers.set(names[i]!, r.data);
    });
    return answers;
  }, [key]);
  const answers = useQueries({
    queries: asked.map((ns) => ({
      queryKey: ["authz", "label-namespace", ns],
      // A request that failed is no answer either, and is kept as one: the dry run decides.
      queryFn: () => askLabel(ns).catch((): LabelAnswer => ({ unchecked: true })),
      enabled: enabled && !markedReadOnly && settled && !all,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    })),
    combine,
  });
  const askedSet = useMemo(() => new Set(key ? key.split("\n") : []), [key]);
  return useMemo(() => ({
    settled: markedReadOnly || settled,
    create: markedReadOnly ? false : cluster.data?.create,
    all: !markedReadOnly && all,
    clusterBinding: cluster.data?.binding,
    readOnly: markedReadOnly || !!cluster.data?.readOnly,
    answers,
    asked: askedSet,
  }), [markedReadOnly, settled, cluster.data, all, answers, askedSet]);
}
