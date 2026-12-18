// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Alertmanager: connection status, firing alerts and silences. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiClient, P } from "@/lib/api";

export interface AlertmanagerInfo {
  /** False when no Alertmanager is configured or found in the cluster. */
  available: boolean;
  source?: "configured" | "discovered";
  /** The discovered service, e.g. "monitoring/alertmanager-operated:http-web". */
  service?: string;
  version?: string;
  uptime?: string;
  clusterStatus?: string;
  peers: number;
  /** Why a found Alertmanager could not be reached. */
  error?: string;
  /**
   * The cluster whose Alertmanager KubeGlass reads, when it isn't this
   * session's. Alerts and silences are then unavailable here.
   */
  otherCluster?: string;
}

/** A firing alert, as returned by GET /api/v1/metrics/alerts. */
export interface FiringAlert {
  name: string;
  severity: "critical" | "warning" | "info";
  namespace?: string;
  pod?: string;
  message: string;
  firingSince: string;
  labels: Record<string, string>;
  annotations?: Record<string, string>;
  fingerprint?: string;
}

export interface SilenceMatcher {
  name: string;
  value: string;
  isRegex: boolean;
  isEqual: boolean;
}

export interface Silence {
  id: string;
  status: { state: "active" | "pending" | "expired" };
  matchers: SilenceMatcher[];
  startsAt: string;
  endsAt: string;
  createdBy: string;
  comment: string;
  updatedAt: string;
}

interface CreateSilenceRequest {
  matchers: SilenceMatcher[];
  startsAt: string;
  endsAt: string;
  /** Empty means the signed-in user. */
  createdBy: string;
  comment: string;
}

const alertmanagerKeys = {
  all: ["alertmanager"] as const,
  status: () => [...alertmanagerKeys.all, "status"] as const,
  alerts: () => [...alertmanagerKeys.all, "alerts"] as const,
  silences: () => [...alertmanagerKeys.all, "silences"] as const,
};

export function useAlertmanagerStatus() {
  return useQuery({
    queryKey: alertmanagerKeys.status(),
    queryFn: ({ signal }) =>
      apiClient
        .get<{ data: AlertmanagerInfo }>("/api/v1/alertmanager/status", { signal })
        .then((r) => r?.data ?? { available: false, peers: 0 }),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useFiringAlerts(enabled: boolean) {
  return useQuery({
    queryKey: alertmanagerKeys.alerts(),
    queryFn: ({ signal }) =>
      apiClient
        .get<{ data: FiringAlert[] }>("/api/v1/metrics/alerts", { signal })
        .then((r) => r?.data ?? []),
    enabled,
    refetchInterval: 30_000,
  });
}

export function useSilences(enabled: boolean) {
  return useQuery({
    queryKey: alertmanagerKeys.silences(),
    queryFn: ({ signal }) =>
      apiClient
        .get<{ data: Silence[] }>("/api/v1/alertmanager/silences", { signal })
        .then((r) => r?.data ?? []),
    enabled,
    refetchInterval: 30_000,
  });
}

export function useCreateSilence() {
  const qc = useQueryClient();
  return useMutation({
    // Its callers say what failed while they're on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: (req: CreateSilenceRequest) =>
      apiClient.post<{ silenceID: string }>("/api/v1/alertmanager/silences", req),
    onSuccess: () => qc.invalidateQueries({ queryKey: alertmanagerKeys.all }),
  });
}

export function useExpireSilence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete(`/api/v1/alertmanager/silences/${P(id)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: alertmanagerKeys.all }),
  });
}
