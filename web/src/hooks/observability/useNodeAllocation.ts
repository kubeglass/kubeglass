// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * useNodeAllocation - Fetch per-pod resource allocation breakdown for a node.
 */
import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";

export interface NodeAllocationPod {
  name: string;
  namespace: string;
  status: string;
  cpuRequestsMillis: number;
  cpuLimitsMillis: number;
  memoryRequestsBytes: number;
  memoryLimitsBytes: number;
  cpuUsageCores?: number;
  memoryUsageBytes?: number;
  containerCount: number;
  /** A container of it has no CPU limit, so its CPU limit says nothing. */
  cpuUnlimited?: boolean;
  /** A container of it has no memory limit. */
  memoryUnlimited?: boolean;
}

interface NodeAllocationSummary {
  nodeName: string;
  allocatableCpuMillis: number;
  allocatableMemoryBytes: number;
  totalCpuRequestsMillis: number;
  totalMemoryRequestsBytes: number;
  /** The limits of the pods that have one for the resource. */
  totalCpuLimitsMillis: number;
  totalMemoryLimitsBytes: number;
  /** The pods without a limit for it, left out of the sums. */
  unlimitedCpuPods?: number;
  unlimitedMemoryPods?: number;
  cpuRequestPercent: number;
  memoryRequestPercent: number;
  podCount: number;
  pods: NodeAllocationPod[];
}

interface APIEnvelope<T> {
  data: T;
}

export function useNodeAllocation(nodeName: string) {
  return useQuery<NodeAllocationSummary>({
    queryKey: ["node-allocation", nodeName],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<NodeAllocationSummary>>(
        `/api/v1/nodes/${encodeURIComponent(nodeName)}/allocation`,
        { signal },
      );
      return res!.data;
    },
    enabled: !!nodeName,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
}
