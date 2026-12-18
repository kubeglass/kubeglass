// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Health scanner hooks (Popeye-style checks). */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { apiClient } from "@/lib/api";
import type { APIEnvelope } from "@/types/core";

// Types

export interface ScanFinding {
  severity: "critical" | "warning" | "info";
  category: string;
  rule: string;
  /** In English; findingMessage words it in the UI language from the rule and params. */
  message: string;
  /** The values in the message: container, pod, name, namespace, replicas, phase, image, annotation. */
  params?: Record<string, string>;
  resource: { kind: string; name: string; namespace?: string };
  remediation: string;
}

export interface CategorySummary {
  critical: number;
  warning: number;
  info: number;
  score: number;
  grade: string;
}

export interface ScanResult {
  summary: {
    critical: number;
    warning: number;
    info: number;
    total: number;
    passed: number;
  };
  score: number;
  grade: string;
  findings: ScanFinding[];
  scannedAt: string;
  durationMs: number;
  scope: string;
  resourceCounts: Record<string, number>;
  categorySummaries: Record<string, CategorySummary>;
  /** Namespaces read one at a time because the user can't list cluster-wide. */
  namespaces?: string[];
  /** Namespaces left out because the user can't list pods there. */
  skippedNamespaces?: string[];
  /** Other kinds that couldn't be read. */
  unavailable?: { resource: string; namespace?: string }[];
}

interface ScanOptions {
  namespaces?: string[];
  categories?: string[];
  includeSystem?: boolean;
}

// Query keys

const healthScanKeys = {
  all: ["health-scan"] as const,
  scan: (ns?: string) => [...healthScanKeys.all, "result", ns ?? "all"] as const,
  rules: () => [...healthScanKeys.all, "rules"] as const,
};

// Hooks

/** The server keeps a scan for a minute; refresh scans again. */
async function fetchHealthScan(namespace: string | undefined, signal?: AbortSignal, refresh = false): Promise<ScanResult | null> {
  const params: Record<string, string> = {};
  if (namespace) params.namespace = namespace;
  if (refresh) params.refresh = "true";
  const res = await apiClient.get<APIEnvelope<ScanResult>>(
    "/api/v1/health-scan",
    { signal, params },
  );
  return res?.data ?? null;
}

/**
 * The health scan of the cluster or one namespace. It only reads, so it runs
 * when the page opens; a result stays fresh for a minute.
 */
export function useHealthScan(namespace?: string) {
  return useQuery({
    queryKey: healthScanKeys.scan(namespace),
    queryFn: ({ signal }) => fetchHealthScan(namespace, signal),
    staleTime: 60_000,
    gcTime: 5 * 60 * 1000,
    retry: false,
  });
}

/**
 * Scans again now, past the server's one-minute cache, and puts the answer
 * where useHealthScan reads it. For Scan again: opening the page may show a
 * scan from a minute ago, a press on the button may not.
 */
export function useRescan(namespace?: string) {
  const queryClient = useQueryClient();
  return useCallback(
    () => queryClient.query({
      queryKey: healthScanKeys.scan(namespace),
      queryFn: ({ signal }) => fetchHealthScan(namespace, signal, true),
      staleTime: 0,
    }),
    [queryClient, namespace],
  );
}

/**
 * Mutation to run a scoped health scan (multiple namespaces / categories).
 * It is always pressed for, so it skips the server's cache too.
 */
export function useTriggerHealthScan() {
  return useMutation({
    // The page shows its errors; a scan writes nothing, and its failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
    mutationFn: async (opts: ScanOptions) => {
      const res = await apiClient.post<APIEnvelope<ScanResult>>(
        "/api/v1/health-scan",
        opts,
        { params: { refresh: "true" } },
      );
      return res?.data ?? null;
    },
  });
}

