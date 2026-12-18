// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";

import { recheckWhilePending } from "@/hooks/cluster/useProblems";
import { retryUpTo } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";
import type { FleetHealthResponse } from "@/types/cluster";
import type { APIEnvelope } from "@/types/core";

/**
 * Version, provider and nodes of every context. The server caches it for
 * 30 s. It runs while the current cluster is down too (networkMode
 * "always"): that is when this page is how you find one that works.
 * With `enabled` false it only returns what is cached.
 */
export function useFleetHealth(enabled = true) {
  return useQuery({
    queryKey: ["fleet", "health"],
    queryFn: async ({ signal }) => (await apiClient.get<APIEnvelope<FleetHealthResponse>>("/api/v1/fleet/health", { signal }))?.data ?? null,
    enabled,
    refetchInterval: (query) => recheckWhilePending(query.state.data?.clusters, 60_000),
    staleTime: 30_000,
    retry: retryUpTo(1),
    networkMode: "always",
  });
}
