// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type Query, useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";
import { searchWords } from "@/lib/object-search";
import { englishStateWords } from "@/lib/state-words";
import type { SearchMeta, SearchResponseItem, SearchResult } from "@/types/kubernetes";

import { kubeRetry } from "./polling";

// Search hooks

/** What a search found, and where it couldn't look (SearchMeta). */
export interface SearchAnswer {
  /** The best matches, a few of each kind among them; at most 50. */
  results: SearchResult[];
  /** How many matched in all, results among them. */
  total: number;
  /** How many of each kind matched, by kind name. */
  kinds: Record<string, number>;
  namespaces: string[];
  unsearched: string[];
}

const NONE: readonly string[] = [];

/**
 * placeholderData for a search: the last search's results while this one
 * loads, only when this one adds to what that one looked for ("de", then
 * "dep") and is otherwise the same. Another word's results standing in for
 * this one's would be replaced as they arrive, and the palette's rows move.
 * at is where the text is in key.
 */
export function whileSearchExtends<T>(key: readonly unknown[], at: number) {
  return (previous: T | undefined, query: Query<T, Error, T, readonly unknown[]> | undefined): T | undefined => {
    const before = query?.queryKey;
    const was = before?.[at];
    const now = key[at];
    if (!before || before.length !== key.length || typeof was !== "string" || typeof now !== "string") return undefined;
    if (!now.toLowerCase().startsWith(was.toLowerCase())) return undefined;
    return before.every((part, i) => i === at || JSON.stringify(part) === JSON.stringify(key[i])) ? previous : undefined;
  };
}

/**
 * Searches across all Kubernetes resources via POST. namespaces are where
 * to look for the kinds the user may not list across the cluster: the
 * allowed namespaces from settings, or the namespace in view.
 */
/**
 * The answers of ask for query and, when it ends with a state typed in the
 * UI's language, for the state's English words, which the server's search
 * knows (lib/state-words): "Absturzschleife" finds crash-looping pods and
 * objects of that name.
 */
export function searchAlsoInEnglish<T>(query: string, ask: (words: string) => Promise<T>): Promise<T[]> {
  const words = searchWords(query);
  const english = englishStateWords(words);
  return Promise.all(english && english !== words ? [ask(words), ask(english)] : [ask(words)]);
}

/** The results of several searches, each object once with its best score, best first. */
export function mergeResults<T extends { score: number; kind: string; name: string; group?: string; namespace?: string }>(lists: readonly (readonly T[])[], id: (r: T) => string = (r) => `${r.group ?? ""}/${r.kind}/${r.namespace ?? ""}/${r.name}`): T[] {
  if (lists.length === 1) return [...(lists[0] ?? [])];
  const best = new Map<string, T>();
  for (const r of lists.flat()) {
    const known = best.get(id(r));
    if (!known || r.score > known.score) best.set(id(r), r);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

export function useSearch(query: string, namespaces: readonly string[] = NONE) {
  const key = ["search", query, namespaces];
  return useQuery<SearchAnswer, Error>({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const answers = await searchAlsoInEnglish(query, (words) => apiClient.post<{ data?: SearchResponseItem[]; meta?: SearchMeta }>(
        "/api/v1/search", { query: words, ...(namespaces.length > 0 ? { namespaces } : {}) }, { signal },
      ));
      const results = mergeResults(answers.map((result) => (result?.data ?? []).flatMap((item) =>
        item.type === "resource" && item.resource ? [{ ...item.resource, score: item.score }] : [],
      )));
      const kinds: Record<string, number> = {};
      for (const answer of answers) {
        for (const [kind, n] of Object.entries(answer?.meta?.kinds ?? {})) kinds[kind] = Math.max(kinds[kind] ?? 0, n);
      }
      return {
        results,
        // Of two searches, at least as many as the larger found, and the objects both sent.
        total: Math.max(results.length, ...answers.map((a) => a?.meta?.total ?? 0)),
        kinds,
        namespaces: [...new Set(answers.flatMap((a) => a?.meta?.namespaces ?? []))],
        unsearched: answers[0]?.meta?.unsearched ?? [],
      };
    },
    enabled: query.length >= 2,
    staleTime: 10_000,
    retry: kubeRetry,
    placeholderData: whileSearchExtends<SearchAnswer>(key, 1),
  });
}
