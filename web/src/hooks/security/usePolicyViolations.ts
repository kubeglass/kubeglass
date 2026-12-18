// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Policy violation hooks (Gatekeeper + Kyverno). */

import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";

// Types

export interface PolicyViolation {
  engine: "gatekeeper" | "kyverno";
  policy: string;
  rule?: string;
  /** Empty when the policy gives no severity. */
  severity: "critical" | "high" | "medium" | "low" | "info" | "";
  message: string;
  resourceKind: string;
  resourceName: string;
  resourceNamespace?: string;
  /** "deny", "warn", "audit" or "dryrun"; empty when KubeGlass couldn't read the policy. */
  action: string;
  category?: string;
}

interface PolicySummary {
  total: number;
  /** Per severity; "none" counts the violations without one. */
  bySeverity: Record<string, number>;
  byEngine: Record<string, number>;
  byAction: Record<string, number>;
  policyCount: number;
}

/** Whether an engine's reports were read: "ok", or why not. */
export type PolicyEngineState = "ok" | "notInstalled" | "forbidden" | "unavailable";

export interface PolicyViolationsResponse {
  violations: PolicyViolation[];
  summary: PolicySummary;
  /**
   * Per engine asked about. An engine read in part is "ok", and the fields
   * below say what was left out. Servers before 2026-10 don't say.
   */
  engines?: Partial<Record<PolicyViolation["engine"], PolicyEngineState>>;
  /** Namespaces whose Kyverno PolicyReports the user may not list. */
  skippedNamespaces?: string[];
  /** The user may not list Kyverno's ClusterPolicyReports. */
  skippedClusterReports?: boolean;
  /** Gatekeeper ConstraintTemplates whose constraints the user may not list. */
  skippedConstraints?: string[];
  /** Gatekeeper ConstraintTemplates whose constraints the API server failed to list. */
  unavailableConstraints?: string[];
  /** The API server failed to list Kyverno's ClusterPolicyReports. */
  clusterReportsUnavailable?: boolean;
  /**
   * Policies whose engine lists fewer violations than it counts (Gatekeeper
   * keeps 20 a constraint by default). Outside a namespace the summary
   * counts them all.
   */
  truncated?: { engine: PolicyViolation["engine"]; policy: string; listed: number; total: number }[];
}

export interface PolicyFilters {
  engine?: string;
  /** A severity, or "none" for the violations without one. */
  severity?: string;
  namespace?: string;
  /** The namespaces to read when no namespace is picked: the cluster's allowed namespaces. */
  namespaces?: string[];
}

// Query keys

const policyKeys = {
  all: ["policy"] as const,
  violations: (filters?: PolicyFilters) =>
    [...policyKeys.all, "violations", filters ?? {}] as const,
};

// Hook

export function usePolicyViolations(filters: PolicyFilters = {}) {
  return useQuery({
    queryKey: policyKeys.violations(filters),
    queryFn: async ({ signal }) => {
      const params: Record<string, string> = {};
      if (filters.engine) params.engine = filters.engine;
      if (filters.severity) params.severity = filters.severity;
      if (filters.namespace) params.namespace = filters.namespace;
      else if (filters.namespaces?.length) params.namespaces = filters.namespaces.join(",");

      const res = await apiClient.get<PolicyViolationsResponse>(
        "/api/v1/policy/violations",
        { params, signal },
      );
      return res;
    },
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}
