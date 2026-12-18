// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Usage over time (GET /api/v1/metrics/history) and where it comes from (GET /api/v1/metrics/source). */
import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";
import type { APIEnvelope } from "@/types/kubernetes";

export type UsageKind = "pod" | "deployment" | "statefulset" | "daemonset" | "node";
export type UsageRange = "1h" | "6h" | "24h";
export const USAGE_RANGES: readonly UsageRange[] = ["1h", "6h", "24h"];

/**
 * Why a history has no usage, or "ok": collecting (sampling has begun, no
 * points yet), not-running, not-installed (no metrics-server), forbidden
 * (KubeGlass may not read the metrics), unavailable (metrics-server doesn't
 * answer).
 */
export type UsageState = "ok" | "collecting" | "not-running" | "not-installed" | "forbidden" | "unavailable";

/** CPU in cores and memory in bytes; a field is missing when it isn't set. */
export interface UsageResources {
  cpuCores?: number;
  memoryBytes?: number;
}

/** One value per time of the history; null where there is no data. */
export interface UsageLine {
  cpu: Array<number | null>;
  memory: Array<number | null>;
}

export interface ContainerUsageHistory extends UsageLine {
  name: string;
  requests: UsageResources;
  limits: UsageResources;
}

/** api.UsageHistory */
export interface UsageHistory {
  kind: UsageKind;
  namespace?: string;
  name: string;
  range: UsageRange;
  stepSeconds: number;
  /** The start of each step, in Unix seconds. */
  times: number[];
  source: "prometheus" | "metrics-server";
  state: UsageState;
  /** When KubeGlass's own history of the cluster begins. */
  since?: string;
  total: UsageLine;
  containers?: ContainerUsageHistory[];
  requests: UsageResources;
  limits: UsageResources;
  allocatable?: UsageResources;
  pods?: number;
}

/** api.MetricsSource */
export interface MetricsSource {
  pods: "prometheus" | "metrics-server" | "";
  nodes: "prometheus" | "metrics-server" | "";
  metricsServer: boolean;
  /** Set for users who may query it. */
  prometheus?: { location: string; nodeMetrics: boolean; containerMetrics: boolean };
  historyHours: number;
  historySince?: string;
}

/** CPU and memory of an object over the last hour, six hours or day, refreshed as KubeGlass samples. */
export function useUsageHistory(kind: UsageKind, namespace: string, name: string, range: UsageRange) {
  return useQuery<UsageHistory>({
    queryKey: ["metrics", "history", kind, namespace, name, range],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ kind, name, range });
      if (namespace) params.set("namespace", namespace);
      const res = await apiClient.get<APIEnvelope<UsageHistory>>(`/api/v1/metrics/history?${params}`, { signal });
      if (!res?.data) throw new Error("No usage history in the response");
      return res.data;
    },
    enabled: !!name && (kind === "node" || !!namespace),
    staleTime: 15_000,
    refetchInterval: 30_000,
    // Another range of the same object holds the frame while it loads; another object doesn't.
    placeholderData: (prev) => (prev && prev.kind === kind && prev.name === name && (prev.namespace ?? "") === namespace ? prev : undefined),
    retry: false,
  });
}

/** Where the cluster's usage comes from. */
export function useMetricsSource() {
  return useQuery<MetricsSource>({
    queryKey: ["metrics", "source"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<MetricsSource>>("/api/v1/metrics/source", { signal });
      if (!res?.data) throw new Error("No metrics source in the response");
      return res.data;
    },
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
  });
}
