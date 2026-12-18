// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * KubeGlass's own settings for each cluster (GET and PUT
 * /api/v1/settings/clusters): the Prometheus it reads the cluster's usage
 * from. Admins change them, for everyone, and a change applies at once.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiClient, P } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope } from "@/types/core";

export interface ClusterServerSettings {
  prometheus_url?: string;
}

export interface ServerClusterSettings {
  clusters: Record<string, ClusterServerSettings>;
  /** Whether the user may change them. */
  editable: boolean;
}

const KEY = ["settings", "clusters"] as const;

export function useClusterServerSettings() {
  const demo = useAppStore((s) => s.demoActive);
  return useQuery<ServerClusterSettings>({
    queryKey: [...KEY, demo],
    queryFn: async ({ signal }) => (await apiClient.get<APIEnvelope<ServerClusterSettings>>("/api/v1/settings/clusters", { signal }))?.data ?? { clusters: {}, editable: false },
    staleTime: 30_000,
    networkMode: "always",
  });
}

/** Saves a cluster's Prometheus URL; "" goes back to what KubeGlass finds on its own. */
export function useSetClusterPrometheus() {
  const queryClient = useQueryClient();
  return useMutation({
    // Its callers say what failed while they're on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: async ({ cluster, url }: { cluster: string; url: string }) =>
      (await apiClient.put<APIEnvelope<ServerClusterSettings>>(`/api/v1/settings/clusters/${P(cluster)}`, { prometheus_url: url }))?.data,
    onSuccess: (data) => {
      if (data) queryClient.setQueriesData({ queryKey: KEY }, data);
      // Where usage comes from, and whether the PromQL tab shows.
      void queryClient.invalidateQueries({ queryKey: ["metrics"] });
    },
  });
}
