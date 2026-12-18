// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The palette's search of every cluster (Tab): POST /api/v1/cross-cluster/search
 * once per cluster, so each cluster's results show as soon as it answers and
 * a slow or unreachable one holds up none of the others. A cluster that
 * can't be searched says why, beside its name.
 */
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";

import { kubeRetry } from "@/hooks/kube-query/polling";
import { mergeResults, searchAlsoInEnglish } from "@/hooks/kube-query/search-hooks";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import type { Unreached } from "@/types/cluster";
import type { APIEnvelope } from "@/types/core";
import type { SearchResponseItem, SearchResult } from "@/types/kubernetes";

/** api.CrossClusterSearchResponse */
interface CrossClusterSearchResponse {
  results: (SearchResponseItem & { cluster: string })[];
  clusterStatus: Record<string, string>;
  /** Why a cluster couldn't be reached, as the other pages about every cluster have it. */
  clusterWhy?: Record<string, Unreached>;
  totalResults: number;
  /** Per cluster, where the kinds the user may not list across it were searched instead. */
  namespaces?: Record<string, string[]>;
}

/** What the server says about a cluster it couldn't search (internal/api crosscluster_search.go), as message keys. */
const WHY: Record<string, string> = {
  "not signed in yet": "signIn",
  "the cluster didn't answer": "noAnswer",
  "the cluster was too slow to answer": "slow",
  "not in the kubeconfig": "notInKubeconfig",
  "cluster unreachable": "unreachable",
  "the token you signed in with is for another cluster": "tokenOtherCluster",
  "you may not list these kinds here": "forbidden",
  // The API server's refusal (internal/api clients_middleware.go unansweredText).
  "the cluster refused the credentials": "credentials",
  "KubeGlass's credentials for the cluster may not act for you": "actFor",
  "the cluster refused this user": "refused",
};

/** Why a cluster wasn't searched, in the user's language when the server's words are known. */
export function searchWhy(why: string): string {
  const key = WHY[why];
  return key ? t(`palette.allClusters.why.${key}`) : why;
}

/** How many results each cluster sends. */
const PER_CLUSTER = 20;

export type ClusterSearchResult = SearchResult & { cluster: string };

export interface ClusterSearchState {
  cluster: string;
  /** Still searching. */
  pending: boolean;
  /** Why the cluster has no results: the server's status ("not signed in yet") or the request's error. */
  error?: string;
  /** Where the kinds the user may not list across the cluster were searched instead. */
  searchedIn?: string[];
  /** Why it couldn't be reached, when the server said: the page's words for it come from this. */
  why?: Unreached;
}

export interface ClusterSearch {
  results: ClusterSearchResult[];
  clusters: ClusterSearchState[];
  /** Some cluster hasn't answered yet. */
  searching: boolean;
}

interface ClusterAnswer {
  results: ClusterSearchResult[];
  error?: string;
  searchedIn?: string[];
  why?: Unreached;
}

async function searchCluster(cluster: string, query: string, namespaces: readonly string[], signal: AbortSignal): Promise<ClusterAnswer> {
  // A state typed in the UI's language is looked for by its English words too.
  const answers = await searchAlsoInEnglish(query, (words) => apiClient.post<APIEnvelope<CrossClusterSearchResponse>>(
    "/api/v1/cross-cluster/search",
    { query: words, contexts: [cluster], maxResults: PER_CLUSTER, ...(namespaces.length > 0 ? { namespaces } : {}) },
    { signal },
  ));
  const status = answers[0]?.data?.clusterStatus?.[cluster] ?? "ok";
  const results = mergeResults(answers.map((res) => (res?.data?.results ?? []).flatMap((r) => (r.type === "resource" && r.resource ? [{ ...r.resource, score: r.score, cluster }] : []))));
  const searchedIn = answers[0]?.data?.namespaces?.[cluster];
  const why = answers[0]?.data?.clusterWhy?.[cluster];
  return { results, error: status === "ok" ? undefined : status.replace(/^error:\s*/, ""), ...(searchedIn?.length ? { searchedIn } : {}), ...(why ? { why } : {}) };
}

const NONE: readonly string[] = [];

/**
 * Searches every one of clusters for query (two letters or more) while
 * enabled; the kinds the user may not list across a cluster in its
 * namespaces, the allowed namespaces of its settings, as the search of
 * one cluster does.
 */
export function useClusterSearch(query: string, clusters: readonly string[], enabled: boolean, namespaces: Readonly<Record<string, readonly string[]>> = {}): ClusterSearch {
  const on = enabled && query.length >= 2;
  const combine = useCallback((rs: UseQueryResult<ClusterAnswer>[]): ClusterSearch => {
    const states = clusters.map((cluster, i): ClusterSearchState => {
      const r = rs[i];
      const state: ClusterSearchState = { cluster, pending: !!r?.isFetching && (!r.data || r.isPlaceholderData), error: r?.data?.error ?? (r?.error ? r.error.message : undefined) };
      const withWhere = r?.data?.searchedIn ? { ...state, searchedIn: r.data.searchedIn } : state;
      return r?.data?.why ? { ...withWhere, why: r.data.why } : withWhere;
    });
    return {
      results: rs.flatMap((r) => r.data?.results ?? []),
      clusters: states,
      searching: rs.some((r) => r.isFetching),
    };
  }, [clusters]);
  return useQueries({
    queries: clusters.map((cluster) => {
      const where = namespaces[cluster] ?? NONE;
      const key = ["cross-search", cluster, query, where.join(",")];
      return {
        queryKey: key,
        queryFn: ({ signal }: { signal: AbortSignal }) => searchCluster(cluster, query, where, signal),
        enabled: on,
        staleTime: 10_000,
        retry: kubeRetry,
        // No placeholder: useQueries pairs queries with observers by key, so the last
        // query's answer never stood in for the next one's (useClusterSearch.test).
      };
    }),
    combine,
  });
}
