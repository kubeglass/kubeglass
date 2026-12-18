// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Argo Rollouts hooks (canary, blue-green, analysis). */

import { useQuery } from "@tanstack/react-query";

import { refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";

// Types

export interface RolloutStep {
  type: "setWeight" | "pause" | "analysis" | "experiment" | "setCanaryScale" | "unknown";
  weight?: number;
  duration?: string;
  completed: boolean;
}

export interface RolloutAnalysis {
  name: string;
  status: "Successful" | "Failed" | "Inconclusive" | "Running" | "Pending";
}

export interface RolloutInfo {
  name: string;
  namespace: string;
  strategy: "canary" | "blueGreen";
  status: "Healthy" | "Degraded" | "Paused" | "Progressing" | "Unknown";
  message?: string;
  desiredReplicas: number;
  readyReplicas: number;
  updatedReplicas: number;
  currentImage?: string;
  revision: number;
  currentWeight?: number;
  steps?: RolloutStep[];
  currentStepIndex: number;
  activeSelector?: string;
  previewSelector?: string;
  scaleDownDelay?: string;
  analyses?: RolloutAnalysis[];
  createdAt: string;
  generation: number;
  labels?: Record<string, string>;
}

interface RolloutSummary {
  total: number;
  byStatus: Record<string, number>;
  byStrategy: Record<string, number>;
  canary: number;
  blueGreen: number;
  progressing: number;
  paused: number;
}

interface RolloutResponse {
  rollouts: RolloutInfo[];
  summary: RolloutSummary;
  /** Namespaces asked about whose Rollouts the user may not list. */
  skippedNamespaces?: string[];
}

interface RolloutFilters {
  namespace?: string;
  /** Several namespaces, without namespace: the allowed namespaces of a user who may not list them all. */
  namespaces?: string[];
  status?: string;
  strategy?: string;
}

// Query keys

export const rolloutKeys = {
  all: ["rollouts"] as const,
  list: (filters?: RolloutFilters) =>
    [...rolloutKeys.all, "list", filters ?? {}] as const,
};

// Hook

export function useRollouts(filters: RolloutFilters = {}) {
  return useQuery({
    queryKey: rolloutKeys.list(filters),
    queryFn: async ({ signal }) => {
      const params: Record<string, string> = {};
      if (filters.namespace) params.namespace = filters.namespace;
      else if (filters.namespaces?.length) params.namespaces = filters.namespaces.join(",");
      if (filters.status) params.status = filters.status;
      if (filters.strategy) params.strategy = filters.strategy;

      const res = await apiClient.get<RolloutResponse>(
        "/api/v1/rollouts",
        { params, signal },
      );
      return res;
    },
    // Also after a refresh fails, so the rollouts on screen catch up once
    // the server answers again; not for a 4xx with nothing to show.
    refetchInterval: refreshEvery(10_000),
    staleTime: 5_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
