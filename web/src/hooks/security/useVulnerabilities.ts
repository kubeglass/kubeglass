// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Image vulnerability hooks (Trivy VulnerabilityReports). */

import { hashKey, useQuery } from "@tanstack/react-query";

import { refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";

// Types

export interface VulnInfo {
  vulnerabilityID: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";
  title?: string;
  description?: string;
  resource: string;
  installedVersion: string;
  fixedVersion?: string;
  score?: number;
  primaryLink?: string;
  image: string;
  namespace: string;
  workloadName?: string;
  workloadKind?: string;
  reportName: string;
}

interface VulnSummary {
  total: number;
  bySeverity: Record<string, number>;
  fixable: number;
  uniqueImages: number;
  uniqueCVEs: number;
  reportCount: number;
}

/** Whether there were scan reports to read; why not, when there weren't. */
export type Scanner = "ok" | "notInstalled" | "forbidden" | "unavailable";

export interface VulnResponse {
  /** The most severe of the findings that match, at most 500. */
  vulnerabilities: VulnInfo[];
  /** Counts the findings the filters pick, whatever the search. */
  summary: VulnSummary;
  /** How many match the search: all the summary counts without one. Absent from servers before 2026-10. */
  matched?: number;
  /** Absent from servers before 2026-10; they sent findings only from reports they could read. */
  scanner?: Scanner;
}

export interface VulnFilters {
  namespace?: string;
  severity?: string;
  fixable?: boolean;
  image?: string;
  /** The search box: words that each appear in a finding's CVE, title, package, image, namespace or workload. */
  q?: string;
}

// Query keys

const vulnKeys = {
  all: ["vulnerabilities"] as const,
  list: ({ q, ...filters }: VulnFilters = {}) =>
    [...vulnKeys.all, "list", filters, q ?? ""] as const,
};

// Hook

/** enabled false holds the request back, as for a search the table can do itself. */
export function useVulnerabilities(filters: VulnFilters = {}, { enabled = true }: { enabled?: boolean } = {}) {
  const queryKey = vulnKeys.list(filters);
  return useQuery({
    queryKey,
    enabled,
    queryFn: async ({ signal }) => {
      const params: Record<string, string> = {};
      if (filters.namespace) params.namespace = filters.namespace;
      if (filters.severity) params.severity = filters.severity;
      if (filters.fixable) params.fixable = "true";
      if (filters.image) params.image = filters.image;
      if (filters.q) params.q = filters.q;

      const res = await apiClient.get<VulnResponse>(
        "/api/v1/vulnerabilities",
        { params, signal },
      );
      return res;
    },
    // Every minute, also after a refresh fails, so the findings on screen
    // catch up once the server answers again; not for a 4xx with nothing
    // to show (refreshEvery). A search reads every report in the cluster:
    // one that failed is asked again only by its Try again.
    refetchInterval: filters.q ? (query) => (query.state.error ? false : refreshEvery(60_000)(query)) : refreshEvery(60_000),
    // A new search keeps the last answer on screen, which the table filters
    // meanwhile; other filters change what the counts are of, so their
    // answer loads afresh.
    placeholderData: (previous, before) => (before && hashKey([before.queryKey[2]]) === hashKey([queryKey[2]]) ? previous : undefined),
    staleTime: 30_000,
    // Disable React Query-level retries - the apiClient already retries
    // up to API_MAX_RETRIES times with exponential back-off.
    retry: false,
    refetchOnWindowFocus: false,
  });
}
