// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a few namespaces hold, for what spans several of them (a project,
 * an application in more than one): their problems and their changes. The
 * server answers for one namespace at a time, so each is asked on its own,
 * which also serves someone who may read only these namespaces, and the
 * answers are merged as the server orders them.
 */
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";

import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { kubeRetry } from "@/hooks/kube-query/polling";
import { type ChangeEntry, type ChangesData, changesKey, type HistoryState, type PartlyCovered, RECORDED_KINDS } from "@/hooks/observability/useChanges";
import { getInNamespace } from "@/lib/per-namespace";
import type { APIEnvelope } from "@/types/kubernetes";

const TONE_ORDER: Record<string, number> = { error: 0, warn: 1 };

/** Problems from several namespaces in one list, as the server orders each: errors first, then the longest-standing. */
export function mergeProblemRows(lists: readonly (readonly ProblemRow[])[]): ProblemRow[] {
  const since = (p: ProblemRow) => (p.summary.since ? Date.parse(p.summary.since) : Infinity);
  return lists.flat()
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (TONE_ORDER[a.p.summary.tone] ?? 2) - (TONE_ORDER[b.p.summary.tone] ?? 2) || since(a.p) - since(b.p) || a.i - b.i)
    .map((x) => x.p);
}

/** A change's key in a list of several namespaces' changes. */
export const changeKey = (c: ChangeEntry): string => `${c.id}/${c.namespace ?? ""}/${c.kind}/${c.name}/${c.time}`;

/** Changes from several namespaces, newest first, each once. */
export function mergeChanges(lists: readonly (readonly ChangeEntry[])[]): ChangeEntry[] {
  const byKey = new Map<string, ChangeEntry>();
  for (const c of lists.flat()) byKey.set(changeKey(c), c);
  return [...byKey.values()].sort((a, b) => b.time.localeCompare(a.time) || b.id - a.id);
}

const unique = (list: readonly string[]) => [...new Set(list)];

interface ProblemsData {
  data: ProblemRow[];
  unavailable?: string[];
  unanswered?: string[];
}

export interface NamespacesProblems {
  rows: ProblemRow[];
  unavailable: string[];
  /** The kinds each namespace's answer says the user may not list there ("alerts" too, for alerts), by namespace. */
  unavailableIn: Readonly<Record<string, readonly string[]>>;
  /** Kinds whose list got no answer while the others did: asking again may find their problems. */
  unanswered: string[];
  /** Some namespace's problems haven't come yet. */
  isLoading: boolean;
  /** The namespaces whose problems haven't come yet, nor failed. */
  loading: string[];
  /** Set when no namespace could be asked. */
  error: Error | null;
  /** The namespaces whose problems didn't come (their request failed), while others' did. */
  failed?: string[];
  /** The first of those failures. */
  failedError?: Error | null;
  /** Asks the namespaces that failed again. */
  refetch?: () => void;
}

/** The problems in the namespaces, worst and oldest first. Shares useProblems' cache. */
export function useNamespacesProblems(namespaces: readonly string[]): NamespacesProblems {
  // By value, so a new array of the same namespaces doesn't make a new result.
  const names = namespaces.join("\n");
  const combine = useCallback((results: UseQueryResult<ProblemsData>[]): NamespacesProblems => {
    const list = names.split("\n");
    const loaded = results.flatMap((r, i) => (r.data ? [{ namespace: list[i]!, data: r.data }] : []));
    const failed = results.flatMap((r, i) => (r.error && !r.data ? [i] : []));
    const error = results.length > 0 && failed.length === results.length ? results[0]!.error : null;
    const loading = results.flatMap((r, i) => (r.isPending ? [list[i]!] : []));
    return {
      rows: mergeProblemRows(loaded.map((l) => l.data.data)),
      unavailable: unique(loaded.flatMap((l) => l.data.unavailable ?? [])),
      unavailableIn: Object.fromEntries(loaded.map((l) => [l.namespace, l.data.unavailable ?? []])),
      unanswered: unique(loaded.flatMap((l) => l.data.unanswered ?? [])),
      isLoading: loading.length > 0,
      loading,
      error,
      failed: error ? [] : failed.map((i) => list[i]!),
      failedError: failed.length ? results[failed[0]!]!.error : null,
      refetch: () => failed.forEach((i) => void results[i]!.refetch()),
    };
  }, [names]);
  return useQueries({
    queries: namespaces.map((ns) => ({
      queryKey: ["problems", ns],
      // The namespaces' requests go as one (lib/per-namespace).
      queryFn: async ({ signal }: { signal: AbortSignal }) => (await getInNamespace<ProblemsData>((n) => `/api/v1/problems?namespace=${encodeURIComponent(n)}`, ns, { signal })) ?? { data: [] },
      refetchInterval: 15_000,
      retry: kubeRetry,
      // No placeholderData: while a namespace newly asked loads (another
      // project's), it would show another namespace's problems.
    })),
    combine,
  });
}

/** How many of lists hold each item, in the order they first do. */
function counts(lists: readonly (readonly string[] | undefined)[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const list of lists) for (const item of unique(list ?? [])) out.set(item, (out.get(item) ?? 0) + 1);
  return out;
}

/** Those of entries about resource, by the namespaces they name, each once. */
const namedIn = (entries: readonly PartlyCovered[], resource: string, pick: (p: PartlyCovered) => readonly string[] | null | undefined) =>
  unique(entries.filter((p) => p.resource === resource).flatMap((p) => pick(p) ?? []));

/**
 * What the answers for several namespaces of one cluster say of its
 * records, as one answer says it of one: read while any is still reading;
 * unread, the records none of them could be read in; partlyRead, those
 * read in some of them only, with the ones the answers name.
 */
export function mergeHistory(list: readonly HistoryState[]): HistoryState | undefined {
  if (list.length === 0) return undefined;
  const missing = counts(list.map((h) => h.unread));
  const entries = list.flatMap((h) => h.partlyRead ?? []);
  const unread = [...missing.keys()].filter((r) => missing.get(r) === list.length);
  const partlyRead = [...missing.keys()].filter((r) => missing.get(r)! < list.length).map((resource) => ({ resource, namespaces: namedIn(entries, resource, (p) => p.namespaces) }));
  return {
    state: list.some((h) => h.state === "reading") ? "reading" : list[0]!.state,
    ...(unread.length ? { unread } : {}),
    ...(partlyRead.length ? { partlyRead } : {}),
  };
}

/** What an answer for a namespace says of the kinds KubeGlass records there. */
type Recording = Pick<ChangesData, "unrecorded" | "partlyRecorded">;

const KIND_ORDER = Object.values(RECORDED_KINDS);
const kindRank = (k: string) => (KIND_ORDER.includes(k) ? KIND_ORDER.indexOf(k) : KIND_ORDER.length);

/**
 * What the answers for several namespaces of one cluster say of the kinds
 * KubeGlass records there, as one answer says it of one: unrecorded, the
 * kinds it records in none of them; partlyRecorded, those it records in
 * some of them only, with the ones it records each in, and for those and
 * the unrecorded kinds, the ones it leaves out (past the namespaces it
 * watches one by one). A kind one namespace doesn't record and another
 * does is partly recorded. Each answer names only the namespaces the user
 * may list the kind in, and so does this.
 */
export function mergeRecording(answers: readonly Recording[]): Required<Recording> {
  const missing = counts(answers.map((a) => a.unrecorded));
  const entries = answers.flatMap((a) => a.partlyRecorded ?? []);
  const kinds = [...missing.keys()].sort((a, b) => kindRank(a) - kindRank(b));
  const unrecorded = kinds.filter((k) => missing.get(k) === answers.length);
  const partlyRecorded: PartlyCovered[] = [];
  for (const resource of kinds) {
    const leftOut = namedIn(entries, resource, (p) => p.leftOut);
    const nowhere = unrecorded.includes(resource);
    if (nowhere && leftOut.length === 0) continue;
    partlyRecorded.push({
      resource,
      namespaces: nowhere ? [] : namedIn(entries, resource, (p) => p.namespaces),
      ...(leftOut.length ? { leftOut, leftOutCount: leftOut.length } : {}),
    });
  }
  return { unrecorded, partlyRecorded };
}

export interface NamespacesChanges {
  /** Newest first. */
  changes: ChangeEntry[];
  /** Some namespace's changes haven't come yet. */
  isLoading: boolean;
  /** Whether the cluster's own records were read yet in the namespaces whose changes came. */
  history?: HistoryState;
  /**
   * What KubeGlass records in the namespaces whose changes came
   * (mergeRecording), and which those are; unset until every namespace's
   * came or failed, as a namespace still on its way could change it.
   */
  recording?: Required<Recording> & { namespaces: string[] };
  /** Set when no namespace's changes came. */
  error: Error | null;
  /** The namespaces whose changes didn't come (their request failed), while others' did. */
  failed: string[];
  /** The first of those failures. */
  failedError: Error | null;
  /** Asks the namespaces that failed again. */
  refetch: () => void;
}

/**
 * The recorded changes in the namespaces, newest first, whether the
 * cluster's own records were read yet in them, and what KubeGlass records
 * there. Shares useChanges' cache.
 */
export function useNamespacesChanges(namespaces: readonly string[], limit = 100): NamespacesChanges {
  // By value, so a new array of the same namespaces doesn't make a new result.
  const names = namespaces.join("\n");
  const combine = useCallback((results: UseQueryResult<ChangesData>[]): NamespacesChanges => {
    const list = names.split("\n");
    const answered = results.flatMap((r, i) => (r.data ? [{ namespace: list[i]!, data: r.data }] : []));
    const failed = results.flatMap((r, i) => (r.error && !r.data ? [i] : []));
    const error = results.length > 0 && failed.length === results.length ? results[0]!.error : null;
    // A failed namespace is left out of what is recorded, not counted as recording nothing.
    const settled = results.every((r) => r.data || r.error);
    return {
      changes: mergeChanges(answered.map((a) => a.data.changes)),
      isLoading: results.some((r) => r.isLoading),
      history: mergeHistory(answered.flatMap((a) => (a.data.history ? [a.data.history] : []))),
      recording: settled ? { ...mergeRecording(answered.map((a) => a.data)), namespaces: answered.map((a) => a.namespace) } : undefined,
      error,
      failed: error ? [] : failed.map((i) => list[i]!),
      failedError: failed.length ? results[failed[0]!]!.error : null,
      refetch: () => failed.forEach((i) => void results[i]!.refetch()),
    };
  }, [names]);
  return useQueries({
    queries: namespaces.map((ns) => {
      const qs = new URLSearchParams({ namespace: ns, limit: String(limit) }).toString();
      return {
        queryKey: changesKey(ns, undefined, undefined, qs),
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          // The namespaces' requests go as one (lib/per-namespace).
          const path = (n: string) => `/api/v1/changes?${new URLSearchParams({ namespace: n, limit: String(limit) })}`;
          const res = await getInNamespace<APIEnvelope<ChangesData>>(path, ns, { signal });
          return res?.data ?? { changes: [], total: 0, since: "" };
        },
        refetchInterval: 10_000,
        // KubeGlass keeps them, so they load while the cluster doesn't answer.
        networkMode: "always" as const,
        // No placeholderData: while a namespace newly asked loads, it would
        // show another namespace's changes, and what KubeGlass records there.
      };
    }),
    combine,
  });
}
