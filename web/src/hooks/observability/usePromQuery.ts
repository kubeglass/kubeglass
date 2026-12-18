// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** PromQL query hooks for the Metrics Explorer. */

import { useMutation, useQuery } from "@tanstack/react-query";

import { retryUpTo } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";

// Types

export interface TimeSeriesPoint {
  timestamp: string;
  value: number;
}

export interface TimeSeries {
  labels: Record<string, string>;
  points: TimeSeriesPoint[];
}

export interface InstantResult {
  labels: Record<string, string>;
  value: number;
  time: string;
}

export interface QueryStats {
  executionTimeMs: number;
  source: string;
}

export interface PromQueryResponse {
  resultType: "vector" | "matrix";
  series?: TimeSeries[];
  instant?: InstantResult[];
  stats: QueryStats;
}

export interface PromQueryRequest {
  query: string;
  type?: "instant" | "range";
  start?: string;
  end?: string;
  step?: string;
}

export interface QueryPreset {
  /** Stable kebab-case key ("cluster-cpu-usage"); an older server sends none. */
  id?: string;
  /** The server's English; show presetName() from lib/query-presets instead. */
  name: string;
  /** The server's English; show presetDescription() instead. */
  description: string;
  query: string;
  type: "instant" | "range";
  category: string;
  tags: string[];       // persona/role tags: "sre", "dev", "ops", "admin", "finops"
  complexity: "basic" | "intermediate" | "advanced";
}

// Query keys

const promQueryKeys = {
  all: ["promQuery"] as const,
  presets: ["promQuery", "presets"] as const,
  panel: (query: string, range: string) =>
    ["promQuery", "panel", query, range] as const,
};

function parseRangeToMs(range: string): number {
  const match = range.trim().match(/^(\d+)([smhdw])$/i);
  if (!match) return 60 * 60 * 1000;
  const value = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (!Number.isFinite(value) || value <= 0 || !unit) return 60 * 60 * 1000;

  switch (unit) {
    case "s":
      return value * 1000;
    case "m":
      return value * 60 * 1000;
    case "h":
      return value * 60 * 60 * 1000;
    case "d":
      return value * 24 * 60 * 60 * 1000;
    case "w":
      return value * 7 * 24 * 60 * 60 * 1000;
    default:
      return 60 * 60 * 1000;
  }
}

// Hooks

/**
 * Auto-refreshing query hook for dashboard panels.
 * Executes a PromQL range query and refetches on interval.
 */
export function usePromQuery(query: string, range = "1h") {
  return useQuery({
    queryKey: promQueryKeys.panel(query, range),
    queryFn: async ({ signal }) => {
      const end = new Date();
      const start = new Date(end.getTime() - parseRangeToMs(range));
      const res = await apiClient.post<PromQueryResponse>(
        "/api/v1/metrics/query",
        {
          query,
          type: "range",
          start: start.toISOString(),
          end: end.toISOString(),
        } satisfies PromQueryRequest,
        { signal },
      );
      return res;
    },
    enabled: !!query,
    placeholderData: (previousData) => previousData,
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: retryUpTo(1),
  });
}

/**
 * Mutation hook for executing an ad-hoc PromQL query.
 * Returns a mutateAsync function that the UI calls on submit.
 */
export function usePromQueryMutation() {
  return useMutation({
    mutationFn: async (req: PromQueryRequest) => {
      const res = await apiClient.post<PromQueryResponse>(
        "/api/v1/metrics/query",
        req,
      );
      return res;
    },
    // The page shows its errors; a read's failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
  });
}

export function useQueryPresets() {
  return useQuery({
    queryKey: promQueryKeys.presets,
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<QueryPreset[]>(
        "/api/v1/metrics/query/presets",
        { signal },
      );
      return res;
    },
    staleTime: Infinity,
  });
}
