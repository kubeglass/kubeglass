// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";

import { recheckWhilePending } from "@/hooks/cluster/useProblems";
import { apiClient } from "@/lib/api";
import { POLL_SLOW } from "@/lib/constants";
import type { Unreached } from "@/types/cluster";

/** Reachability of one kubeconfig context (api.ContextHealthEntry). */
export interface ContextHealth {
  context: string;
  reachable: boolean;
  latencyMs: number;
  error?: string;
  /** Why it isn't reachable. */
  why?: Unreached;
  /** The server asks it again in the background. */
  rechecking?: boolean;
  /** Skipped: its credential plugin may start a login and it isn't open yet. */
  notChecked?: boolean;
}

interface HealthSummary {
  contexts: ContextHealth[];
  timestamp: string;
}

/**
 * Checks every kubeconfig context with a /healthz call. The server probes
 * them in parallel and gives up on each after a few seconds, so this answers
 * quickly even when some clusters are down.
 */
export function useContextsHealth(enabled = true) {
  return useQuery({
    queryKey: ["contexts", "health-summary"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<{ data: HealthSummary }>("/api/v1/contexts/health-summary", { signal, retries: 0 });
      const map: Record<string, ContextHealth> = {};
      for (const entry of res?.data?.contexts ?? []) map[entry.context] = entry;
      return map;
    },
    enabled,
    refetchInterval: (query) => recheckWhilePending(Object.values(query.state.data ?? {}), POLL_SLOW),
    staleTime: POLL_SLOW / 2,
    retry: false,
    // An unreachable current cluster pauses other queries; this one is how
    // the user finds a cluster that works.
    networkMode: "always",
  });
}
