// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The map of a namespace or the cluster, from the server (internal/graph). */
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";

import { kubeRetry } from "@/hooks/kube-query/polling";
import { whileSameList } from "@/hooks/kube-query/resource-hooks";
import { apiClient } from "@/lib/api";
import { mergeGraphs } from "@/lib/map/merge";
import type { GroupBy, MapGraph } from "@/lib/map/types";

const EMPTY: MapGraph = { nodes: [], edges: [], groups: [], groupBy: "namespace", truncated: false, total: 0, unavailable: [] };

/**
 * GET /api/v1/graph. namespace "" or "all" maps the whole cluster;
 * problemsOnly asks the server for only the problem chains, which matters
 * when the whole map is too big to send.
 */
function graphQuery(ns: string, groupBy: GroupBy, problemsOnly: boolean, enabled: boolean) {
  const queryKey = ["graph", ns, groupBy, problemsOnly];
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const params = new URLSearchParams({ groupBy });
      if (ns) params.set("namespace", ns);
      if (problemsOnly) params.set("problemsOnly", "true");
      return (await apiClient.get<MapGraph>(`/api/v1/graph?${params}`, { signal })) ?? EMPTY;
    },
    refetchInterval: 15_000,
    retry: kubeRetry,
    // The map before stays while the grouping or Only problems changes, not for another namespace.
    placeholderData: whileSameList<MapGraph>(queryKey, 2),
    enabled,
  };
}

export function useGraph(namespace: string, groupBy: GroupBy, problemsOnly: boolean, enabled = true) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  return useQuery<MapGraph>(graphQuery(ns, groupBy, problemsOnly, enabled));
}

/**
 * The maps of several namespaces as one (lib/map/merge.ts), each asked on
 * its own. The error is set only when none could be loaded.
 */
export function useGraphs(namespaces: readonly string[], groupBy: GroupBy, problemsOnly: boolean): { data: MapGraph | undefined; error: Error | null; refetch: () => void } {
  const combine = useCallback((results: UseQueryResult<MapGraph>[]) => ({
    data: mergeGraphs(results.flatMap((r) => (r.data ? [r.data] : []))),
    error: results.length > 0 && results.every((r) => r.error && !r.data) ? results[0]!.error : null,
    refetch: () => { for (const r of results) void r.refetch(); },
  }), []);
  return useQueries({ queries: namespaces.map((ns) => graphQuery(ns, groupBy, problemsOnly, true)), combine });
}
