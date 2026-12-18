// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Cross-cluster diff and drift hooks. */

import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useContexts } from "@/hooks/kube-query/resource-hooks";
import { apiClient, ApiError, retryWontHelp } from "@/lib/api";
import type { APIEnvelope } from "@/types/core";
import type {
  CrossClusterCompareResult,
  CrossClusterDiff,
  DriftItem,
  DriftListError,
  DriftReport,
  DynamicResource,
  ResourceFieldDifference,
} from "@/types/kubernetes";

function ensureError(value: unknown, fallbackMessage: string): Error {
  return value instanceof Error ? value : new Error(fallbackMessage);
}

// Request / Response types

/** Input parameters for a single-resource cross-cluster diff. */
interface CrossClusterDiffRequest {
  sourceContext: string;
  targetContext: string;
  group: string;
  version: string;
  resource: string;
  namespace?: string;
  name: string;
}

/** Input parameters for a multi-context resource comparison matrix. */
interface CrossClusterCompareRequest {
  contexts: string[];
  group: string;
  version: string;
  resource: string;
  namespace?: string;
  labelSelector?: string;
}

/** Input parameters for drift detection across clusters. */
interface DriftReportRequest {
  referenceContext: string;
  targetContexts: string[];
  resources: Array<{ group: string; version: string; resource: string }>;
  namespaces?: string[];
}

/** Input parameters for cross-cluster RBAC permission diff. */
interface CrossClusterRBACDiffRequest {
  sourceContext: string;
  targetContext: string;
  subjectKind: "User" | "Group" | "ServiceAccount";
  subjectName: string;
  namespace?: string;
}

/** A single effective RBAC permission rule returned from the backend. */
export interface RBACPermission {
  roleName: string;
  roleKind: string;
  namespace?: string;
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  /** The rule is on the objects of these names only. */
  resourceNames?: string[];
  /** URLs such as /metrics a ClusterRole's rule allows. */
  nonResourceURLs?: string[];
}

/** Aggregate counts for RBAC diff summary. */
export interface RBACDiffSummary {
  totalSource: number;
  totalTarget: number;
  onlyInSourceCount: number;
  onlyInTargetCount: number;
}

/** Full response from the cross-cluster RBAC diff endpoint. */
export interface CrossClusterRBACDiffResponse {
  sourceContext: string;
  targetContext: string;
  subjectKind: string;
  subjectName: string;
  sourcePermissions: RBACPermission[];
  targetPermissions: RBACPermission[];
  onlyInSource: RBACPermission[];
  onlyInTarget: RBACPermission[];
  summary: RBACDiffSummary;
}

// Server response shapes (internal/api/crosscluster_handlers.go). The hooks
// turn these into the view types in types/cluster.ts.

/** api.FieldDifference */
interface FieldDifferenceWire {
  path: string;
  type: "added" | "removed" | "changed";
  sourceValue?: unknown;
  targetValue?: unknown;
}

/** api.CrossClusterDiffResponse */
interface CrossClusterDiffWire {
  sourceContext: string;
  targetContext: string;
  resource: string;
  namespace?: string;
  name: string;
  differences: FieldDifferenceWire[] | null;
  sourceRaw?: unknown;
  targetRaw?: unknown;
  summary: { added: number; removed: number; changed: number; total: number };
}

/** api.CrossClusterCompareResponse */
interface CrossClusterCompareWire {
  results: Record<string, { items: DynamicResource[] | null; error?: string; reason?: string; itemCount: number } | null>;
  resource: string;
  completedClusters: number;
  totalClusters: number;
}

/** api.CrossClusterDriftResponse */
interface CrossClusterDriftWire {
  referenceContext: string;
  driftItems: Array<{
    resource: string; // GVR key: "apps/v1/deployments" or "v1/configmaps"
    name: string;
    namespace?: string;
    severity: "critical" | "warning" | "info";
    sourceCluster: string;
    targetCluster: string;
    differences: FieldDifferenceWire[] | null;
    missingInTarget?: boolean;
  }> | null;
  summary: { critical: number; warning: number; info: number; totalResources: number; totalClusters: number };
  errors?: Array<{ cluster: string; reference?: boolean; resource?: string; namespace?: string; reason: DriftListError["reason"]; message?: string }> | null;
}

const toFieldDiffs = (diffs: FieldDifferenceWire[] | null | undefined): ResourceFieldDifference[] =>
  (diffs ?? []).map((d) => ({ jsonPath: d.path, type: d.type, sourceValue: d.sourceValue, targetValue: d.targetValue }));

const KIND_BY_RESOURCE: Record<string, string> = {
  configmaps: "ConfigMap", secrets: "Secret", services: "Service", serviceaccounts: "ServiceAccount",
  deployments: "Deployment", statefulsets: "StatefulSet", daemonsets: "DaemonSet", replicasets: "ReplicaSet",
  ingresses: "Ingress", networkpolicies: "NetworkPolicy", cronjobs: "CronJob", jobs: "Job",
  persistentvolumeclaims: "PersistentVolumeClaim", horizontalpodautoscalers: "HorizontalPodAutoscaler",
  roles: "Role", rolebindings: "RoleBinding", clusterroles: "ClusterRole", clusterrolebindings: "ClusterRoleBinding",
};

/** Kind for a plural resource name, e.g. "deployments" -> "Deployment". */
function kindForResource(resource: string): string {
  return KIND_BY_RESOURCE[resource] ?? resource.replace(/ies$/, "y").replace(/s$/, "").replace(/^./, (c) => c.toUpperCase());
}

/** Split a GVR key ("apps/v1/deployments", "v1/configmaps") into its parts. */
function parseGVRKey(key: string): { group: string; version: string; resource: string } {
  const parts = key.split("/");
  if (parts.length >= 3) return { group: parts[0]!, version: parts[1]!, resource: parts.slice(2).join("/") };
  return { group: "", version: parts[0] ?? "", resource: parts[1] ?? "" };
}

const toText = (raw: unknown): string => (raw == null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2));

function normalizeDiff(w: CrossClusterDiffWire): CrossClusterDiff {
  return {
    sourceContext: w.sourceContext,
    targetContext: w.targetContext,
    resourceKind: kindForResource(w.resource),
    resourceName: w.name,
    namespace: w.namespace,
    differences: toFieldDiffs(w.differences),
    sourceYAML: toText(w.sourceRaw),
    targetYAML: toText(w.targetRaw),
    diffSummary: { added: w.summary?.added ?? 0, removed: w.summary?.removed ?? 0, changed: w.summary?.changed ?? 0 },
  };
}

function normalizeCompare(w: CrossClusterCompareWire, req: CrossClusterCompareRequest): CrossClusterCompareResult {
  const results = w.results ?? {};
  const contexts = req.contexts.filter((c) => c in results).concat(Object.keys(results).filter((c) => !req.contexts.includes(c)));
  const matrix: CrossClusterCompareResult["matrix"] = {};
  for (const ctx of contexts) {
    const r = results[ctx];
    matrix[ctx] = { items: r?.items ?? [], error: r?.error, reason: r?.reason, count: r?.itemCount ?? 0 };
  }
  return { contexts, resourceKind: kindForResource(w.resource ?? req.resource), namespace: req.namespace, matrix };
}

function normalizeDrift(w: CrossClusterDriftWire, req: DriftReportRequest): DriftReport {
  const items: DriftItem[] = (w.driftItems ?? []).map((d) => {
    const gvr = parseGVRKey(d.resource);
    return {
      resource: { group: gvr.group, version: gvr.version, kind: kindForResource(gvr.resource), name: d.name, namespace: d.namespace },
      severity: d.severity,
      sourceCluster: d.sourceCluster,
      targetCluster: d.targetCluster,
      differences: toFieldDiffs(d.differences),
      // The server reports objects of the reference only.
      presentInSource: true,
      presentInTarget: !d.missingInTarget,
    };
  });
  const errors: DriftListError[] = (w.errors ?? []).map((e) => ({
    cluster: e.cluster,
    reference: !!e.reference,
    kind: e.resource ? kindForResource(parseGVRKey(e.resource).resource) : undefined,
    resource: e.resource,
    namespace: e.namespace,
    reason: e.reason,
    message: e.message,
  }));
  return {
    referenceContext: w.referenceContext,
    targetContexts: req.targetContexts,
    generatedAt: new Date().toISOString(),
    summary: {
      driftedResources: w.summary?.totalResources ?? 0,
      criticalCount: w.summary?.critical ?? 0,
      warningCount: w.summary?.warning ?? 0,
      infoCount: w.summary?.info ?? 0,
      totalClusters: w.summary?.totalClusters ?? req.targetContexts.length,
    },
    items,
    errors,
    resources: req.resources.map((r) => (r.group ? `${r.group}/${r.version}/${r.resource}` : `${r.version}/${r.resource}`)),
    namespaces: req.namespaces ?? [],
  };
}

/**
 * Retry predicate for cross-cluster operations.
 *
 * Retries up to 2 times on server errors (5xx) and network failures, but
 * not what a retry can't change (lib/api: retryWontHelp). Client errors
 * (4xx) are never retried.
 */
function crossClusterRetry(failureCount: number, error: Error): boolean {
  if (failureCount >= 2) return false;
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return !retryWontHelp(error);
}

// Query key factories

const crossClusterKeys = {
  diff: (req: CrossClusterDiffRequest) => [
    "cross-cluster-diff",
    req.sourceContext,
    req.targetContext,
    req.group,
    req.version,
    req.resource,
    req.namespace ?? "",
    req.name,
  ] as const,

  compare: (req: CrossClusterCompareRequest) => [
    "cross-cluster-compare",
    ...[...req.contexts].sort(),
    req.group,
    req.version,
    req.resource,
    req.namespace ?? "",
    req.labelSelector ?? "",
  ] as const,

  drift: (req: DriftReportRequest) => [
    "cross-cluster-drift",
    req.referenceContext,
    ...[...req.targetContexts].sort(),
    JSON.stringify(req.resources),
    JSON.stringify(req.namespaces ?? []),
  ] as const,

  rbacDiff: (req: CrossClusterRBACDiffRequest) => [
    "cross-cluster-rbac-diff",
    req.sourceContext,
    req.targetContext,
    req.subjectKind,
    req.subjectName,
    req.namespace ?? "",
  ] as const,

  contexts: ["cross-cluster-contexts"] as const,
};

// Mutation hooks

/** Triggers a diff of a single resource between two cluster contexts. */
export function useCrossClusterDiff() {
  const queryClient = useQueryClient();

  return useMutation<CrossClusterDiff, Error, CrossClusterDiffRequest>({
    mutationFn: async (req) => {
      try {
        const result = await apiClient.post<APIEnvelope<CrossClusterDiffWire>>(
          "/api/v1/cross-cluster/diff",
          req,
        );
        if (!result?.data) throw new Error("Empty response from cross-cluster diff");
        return normalizeDiff(result.data);
      } catch (error) {
        throw ensureError(error, "Cross-cluster diff request failed");
      }
    },
    onSuccess: (data, req) => {
      // Populate the query cache so useCachedDiffResult can read it.
      queryClient.setQueryData(crossClusterKeys.diff(req), data);
    },
    // The page shows its errors, an object one cluster lacks as an answer;
    // a read's failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
    retry: crossClusterRetry,
  });
}

/**
 * Compares resources of a given kind across multiple cluster contexts,
 * producing a matrix view of resource presence and counts.
 */
export function useCrossClusterCompare() {
  const queryClient = useQueryClient();

  return useMutation<CrossClusterCompareResult, Error, CrossClusterCompareRequest>({
    // The page shows its errors; a read's failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
    mutationFn: async (req) => {
      try {
        const result = await apiClient.post<APIEnvelope<CrossClusterCompareWire>>(
          "/api/v1/cross-cluster/compare",
          req,
        );
        if (!result?.data) throw new Error("Empty response from cross-cluster compare");
        return normalizeCompare(result.data, req);
      } catch (error) {
        throw ensureError(error, "Cross-cluster compare request failed");
      }
    },
    onSuccess: (data, req) => {
      queryClient.setQueryData(crossClusterKeys.compare(req), data);
    },
    retry: crossClusterRetry,
  });
}

/** Runs drift detection across multiple clusters against a reference context. */
export function useDriftReport() {
  const queryClient = useQueryClient();

  return useMutation<DriftReport, Error, DriftReportRequest>({
    // The page shows its errors; a read's failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
    mutationFn: async (req) => {
      try {
        const result = await apiClient.post<APIEnvelope<CrossClusterDriftWire>>(
          "/api/v1/cross-cluster/drift",
          req,
        );
        if (!result?.data) throw new Error("Empty response from drift report");
        return normalizeDrift(result.data, req);
      } catch (error) {
        throw ensureError(error, "Drift report request failed");
      }
    },
    onSuccess: (data, req) => {
      queryClient.setQueryData(crossClusterKeys.drift(req), data);
    },
    retry: crossClusterRetry,
  });
}

/** Compares RBAC permissions for a subject between two cluster contexts. */
export function useCrossClusterRBACDiff() {
  const queryClient = useQueryClient();

  return useMutation<CrossClusterRBACDiffResponse, Error, CrossClusterRBACDiffRequest>({
    // The page shows its errors; a read's failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
    mutationFn: async (req) => {
      try {
        const result = await apiClient.post<APIEnvelope<CrossClusterRBACDiffResponse>>(
          "/api/v1/cross-cluster/rbac-diff",
          req,
        );
        if (!result?.data) throw new Error("Empty response from cross-cluster RBAC diff");
        return result.data;
      } catch (error) {
        throw ensureError(error, "Cross-cluster RBAC diff request failed");
      }
    },
    onSuccess: (data, req) => {
      queryClient.setQueryData(crossClusterKeys.rbacDiff(req), data);
    },
    retry: crossClusterRetry,
  });
}

export function useCrossClusterContexts() {
  // Delegate to the canonical useContexts() hook from resource-hooks.ts
  // which uses the shared ["contexts"] query key. This avoids cache
  // duplication with the main context picker.
  return useContexts();
}
