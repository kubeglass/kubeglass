// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * useRightsizing - Fetch resource right-sizing recommendations.
 */
import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";

/**
 * A suggestion for a container of a workload: of the pods whose controller
 * (owner) is the same and whose container has the same settings, sized for
 * the most any of them uses, with savings for all of them.
 */
export interface RightsizingRecommendation {
  namespace: string;
  /** The first of the pods by name; a pod without a controller is a workload of its own. */
  podName: string;
  containerName: string;
  /** The workload the pods belong to; a ReplicaSet's are its Deployment's. Missing for a pod without one, and from older servers. */
  owner?: { apiVersion: string; kind: string; name: string };
  /** How many pods it is for (older servers send none: one). */
  pods?: number;
  /** How many of them have usage, which the suggestion is sized on (older servers send none). */
  podsWithUsage?: number;
  severity: "critical" | "warning" | "info";
  category: "over-provisioned" | "under-provisioned" | "no-requests" | "no-limits";
  message: string;
  cpuRequestMillis: number;
  cpuLimitMillis: number;
  memoryRequestBytes: number;
  memoryLimitBytes: number;
  cpuUsageCores: number;
  memoryUsageBytes: number;
  suggestedCpuMillis?: number;
  suggestedMemoryBytes?: number;
  cpuSavingsMillis?: number;
  memorySavingsBytes?: number;
  /** Hours of history the usage is the 95th percentile of; missing for one reading. */
  usageHours?: number;
}

export interface RightsizingSummary {
  totalPods: number;
  podsAnalyzed: number;
  overProvisioned: number;
  underProvisioned: number;
  noRequests: number;
  noLimits: number;
  totalCpuSavingsMillis: number;
  totalMemorySavingsBytes: number;
  /** The most hours of history any suggestion is based on; missing when all come from one reading. */
  historyHours?: number;
  /** The smallest savings an over-provisioned container is listed for (older servers send none). */
  minCpuSavingsMillis?: number;
  minMemorySavingsBytes?: number;
  /** Over-provisioned containers left out because they would save less. */
  smallSavings?: number;
}

interface RightsizingResponse {
  recommendations: RightsizingRecommendation[];
  summary: RightsizingSummary;
  /** Namespaces whose pods the user may not list. */
  skippedNamespaces?: string[];
  /** Namespaces the user can see that weren't read, for a user who may not list pods across the cluster. */
  namespacesLeftOut?: number;
}

interface APIEnvelope<T> {
  data: T;
}

/**
 * Recommendations for one namespace, or for every namespace: the ones the
 * cluster is limited to in settings when there are any (`allowed`), else
 * all the user can read.
 */
export function useRightsizing(namespace = "", allowed: string[] = [], threshold = 50) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const scope = ns || allowed.join(",");
  return useQuery<RightsizingResponse>({
    queryKey: ["rightsizing", scope, threshold],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams();
      if (ns) params.set("namespace", ns);
      else if (allowed.length > 0) params.set("namespaces", allowed.join(","));
      params.set("threshold", String(threshold));
      const res = await apiClient.get<APIEnvelope<RightsizingResponse>>(
        `/api/v1/rightsizing?${params}`,
        { signal },
      );
      return res!.data;
    },
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
}
