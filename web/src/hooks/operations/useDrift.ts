// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Drift detection hooks.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiClient, P } from "@/lib/api";
import { routeTimeoutMs } from "@/lib/route-timeouts";
import type { APIEnvelope } from "@/types/core";
import type {
  DriftPolicy,
  DriftPolicyInput,
  DriftScanResult,
} from "@/types/inventory";

// Query keys

const driftKeys = {
  all: ["drift"] as const,
  policies: () => [...driftKeys.all, "policies"] as const,
  policy: (id: string) => [...driftKeys.all, "policies", id] as const,
  results: (filters?: Record<string, string>) =>
    [...driftKeys.all, "results", filters ?? {}] as const,
  result: (id: string) => [...driftKeys.all, "results", id] as const,
};

// Policy hooks

export function useDriftPolicies() {
  return useQuery({
    queryKey: driftKeys.policies(),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<DriftPolicy[]>>(
        "/api/v1/drift/policies",
        { signal }
      );
      return res?.data ?? [];
    },
    staleTime: 30 * 1000,
  });
}

export function useCreateDriftPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    // The dialog shows why the server refused a policy, such as a schedule it can't run, while it is open.
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: async (input: DriftPolicyInput) => {
      const res = await apiClient.post<APIEnvelope<DriftPolicy>>(
        "/api/v1/drift/policies",
        input
      );
      return res?.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: driftKeys.policies() });
    },
  });
}

export function useDeleteDriftPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/api/v1/drift/policies/${P(id)}`);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: driftKeys.policies() });
    },
  });
}

// Scan hooks

export function useRunDriftPolicy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      // The server scans for as long as the route lets it, and names the
      // targets it had no time for.
      const res = await apiClient.post<APIEnvelope<DriftScanResult>>(
        `/api/v1/drift/policies/${id}/run`,
        undefined,
        { timeoutMs: routeTimeoutMs("POST /api/v1/drift/policies/{id}/run") },
      );
      return res?.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: driftKeys.results() });
    },
  });
}

export function useAdHocDriftScan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: { referenceCluster: string; targetClusters: string[] }) => {
      const res = await apiClient.post<APIEnvelope<DriftScanResult>>(
        "/api/v1/drift/scan",
        params,
        { timeoutMs: routeTimeoutMs("POST /api/v1/drift/scan") },
      );
      return res?.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: driftKeys.results() });
    },
  });
}

// Result hooks

export function useDriftResults(filters?: {
  since?: string;
  until?: string;
  policyRef?: string;
  limit?: number;
}) {
  const params = new URLSearchParams();
  if (filters?.since) params.set("since", filters.since);
  if (filters?.until) params.set("until", filters.until);
  if (filters?.policyRef) params.set("policyRef", filters.policyRef);
  if (filters?.limit) params.set("limit", String(filters.limit));

  const query = params.toString();
  const path = `/api/v1/drift/results${query ? `?${query}` : ""}`;

  return useQuery({
    queryKey: driftKeys.results(filters as Record<string, string>),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<DriftScanResult[]>>(path, {
        signal,
      });
      return res?.data ?? [];
    },
    staleTime: 30 * 1000,
  });
}

