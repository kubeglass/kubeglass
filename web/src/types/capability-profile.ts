// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Capability Profile types for RBAC-driven adaptive UX
//
// The capability profile is computed from a batch of sentinel
// SubjectAccessReview checks run on every cluster connect and
// namespace switch. It drives ALL adaptive behaviors in the UI:
// sidebar section visibility, dashboard widget rendering, page
// tab filtering, empty state messaging, and troubleshoot depth.

import type { ClusterInfo, PermissionCheck, WhoAmIResponse } from "@/types";

/** Computed access scope derived from sentinel RBAC checks. */
export type AccessScope =
  | "cluster-admin"
  | "cluster-read"
  | "namespace-admin"
  | "namespace-read"
  | "minimal";

/** Full capability profile computed from RBAC probes + cluster info. */
export interface CapabilityProfile {
  readonly user: string;
  readonly groups: string[];
  readonly authMode: string;
  /** May add clusters, change settings and read the audit log and drift. */
  readonly isAdmin: boolean;
  /** This KubeGlass can forward ports: it runs on the user's machine, outside read-only mode. */
  readonly portForward?: boolean;

  readonly scope: AccessScope;

  readonly canListNodes: boolean;
  readonly canManageNodes: boolean;
  readonly canListNamespaces: boolean;
  readonly canListAllPods: boolean;
  readonly canListClusterRoles: boolean;
  readonly canCreateClusterRoleBindings: boolean;
  readonly canListCRDs: boolean;
  readonly canListPersistentVolumes: boolean;

  readonly canDeletePods: boolean;
  readonly canExecPods: boolean;
  readonly canGetPodLogs: boolean;
  readonly canViewSecrets: boolean;
  readonly canCreateDeployments: boolean;
  readonly canApplyResources: boolean;
  readonly canCreateJobs: boolean;
  readonly canManageHelm: boolean;
  readonly canListNetworkPolicies: boolean;
  readonly canListRoles: boolean;
  readonly canCreateRoleBindings: boolean;

  readonly clusterCapabilities: ClusterInfo | null;

  /** Timestamp (ms) when this profile was last computed. */
  readonly computedAt: number;
  /** Whether the profile is still being probed. */
  readonly loading: boolean;
  /** Whether the probe encountered an error. */
  readonly error: boolean;
}

/**
 * 25 sentinel permission checks that efficiently distinguish access levels.
 *
 * These are batched into a single POST /api/v1/authz/can-i call
 * (~25 checks, well within the 50-check batch limit), completing
 * in <100ms with 10 concurrent SARs and 30s cache.
 *
 * @param namespace - The current namespace to check against.
 */
export function buildSentinelChecks(namespace: string): PermissionCheck[] {
  return [
    // Cluster-scoped reads - distinguish admin/SRE from namespace-scoped
    { verb: "list", resource: "nodes", group: "" },
    { verb: "create", resource: "nodes", group: "" },
    { verb: "list", resource: "namespaces", group: "" },
    { verb: "list", resource: "pods", namespace: "", group: "" },
    { verb: "list", resource: "clusterroles", group: "rbac.authorization.k8s.io" },
    { verb: "create", resource: "clusterrolebindings", group: "rbac.authorization.k8s.io" },
    { verb: "list", resource: "customresourcedefinitions", group: "apiextensions.k8s.io" },
    { verb: "list", resource: "persistentvolumes", group: "" },
    // Namespace-scoped - current namespace
    { verb: "list", resource: "pods", namespace, group: "" },
    { verb: "delete", resource: "pods", namespace, group: "" },
    { verb: "create", resource: "pods", namespace, group: "", subresource: "exec" },
    { verb: "get", resource: "pods", namespace, group: "", subresource: "log" },
    { verb: "get", resource: "secrets", namespace, group: "" },
    { verb: "create", resource: "deployments", namespace, group: "apps" },
    { verb: "patch", resource: "deployments", namespace, group: "apps" },
    { verb: "create", resource: "jobs", namespace, group: "batch" },
    { verb: "list", resource: "networkpolicies", namespace, group: "networking.k8s.io" },
    { verb: "list", resource: "roles", namespace, group: "rbac.authorization.k8s.io" },
    { verb: "create", resource: "rolebindings", namespace, group: "rbac.authorization.k8s.io" },
    // Helm - uses secrets as storage backend
    { verb: "list", resource: "secrets", namespace, group: "" },
    { verb: "delete", resource: "secrets", namespace, group: "" },
    // Metrics server pod-level
    { verb: "list", resource: "pods", namespace, group: "metrics.k8s.io" },
  ];
}

/**
 * Compute a stable key for a sentinel check result.
 * Format: `verb:resource:namespace:group:subresource`
 */
export function sentinelResultKey(check: PermissionCheck): string {
  return `${check.verb}:${check.resource}:${check.namespace ?? ""}:${check.group ?? ""}:${check.subresource ?? ""}`;
}

/**
 * Derive the access scope from sentinel check results.
 */
function computeScope(allowed: Map<string, boolean>, namespace: string): AccessScope {
  // Cluster-admin: can create nodes + delete namespaces
  const canCreateNodes = allowed.get(`create:nodes:::`) ?? false;
  const canListNodes = allowed.get(`list:nodes:::`) ?? false;
  const canListNamespaces = allowed.get(`list:namespaces:::`) ?? false;
  const canListAllPods = allowed.get(`list:pods:::`) ?? false;

  // Full admin check
  if (canCreateNodes && canListNodes && canListNamespaces) {
    return "cluster-admin";
  }

  // Cluster-wide read
  if (canListNodes && canListNamespaces && canListAllPods) {
    return "cluster-read";
  }

  // Namespace-level checks
  const canCreateDeploy = allowed.get(`create:deployments:${namespace}:apps:`) ?? false;
  const canDeletePods = allowed.get(`delete:pods:${namespace}::`) ?? false;
  const canExec = allowed.get(`create:pods:${namespace}::exec`) ?? false;

  // Namespace admin: can deploy + delete + exec
  if (canCreateDeploy && canDeletePods && canExec) {
    return "namespace-admin";
  }

  // Namespace read: can list pods in namespace
  const canListNsPods = allowed.get(`list:pods:${namespace}::`) ?? false;
  if (canListNsPods) {
    return "namespace-read";
  }

  return "minimal";
}

/**
 * Build a CapabilityProfile from probe results.
 */
export function buildProfile(
  whoami: WhoAmIResponse,
  allowedMap: Map<string, boolean>,
  clusterInfo: ClusterInfo | null,
  namespace: string,
): CapabilityProfile {
  const get = (key: string): boolean => allowedMap.get(key) ?? false;

  return {
    user: whoami.user,
    isAdmin: whoami.isAdmin ?? false,
    portForward: whoami.portForward === true,
    groups: whoami.groups,
    authMode: whoami.authMode,
    scope: computeScope(allowedMap, namespace),

    // Cluster-scoped
    canListNodes: get("list:nodes:::"),
    canManageNodes: get("create:nodes:::"),
    canListNamespaces: get("list:namespaces:::"),
    canListAllPods: get("list:pods:::"),
    canListClusterRoles: get("list:clusterroles::rbac.authorization.k8s.io:"),
    canCreateClusterRoleBindings: get("create:clusterrolebindings::rbac.authorization.k8s.io:"),
    canListCRDs: get("list:customresourcedefinitions::apiextensions.k8s.io:"),
    canListPersistentVolumes: get("list:persistentvolumes:::"),

    // Namespace-scoped
    canDeletePods: get(`delete:pods:${namespace}::`),
    canExecPods: get(`create:pods:${namespace}::exec`),
    canGetPodLogs: get(`get:pods:${namespace}::log`),
    canViewSecrets: get(`get:secrets:${namespace}::`),
    canCreateDeployments: get(`create:deployments:${namespace}:apps:`),
    canApplyResources: get(`patch:deployments:${namespace}:apps:`),
    canCreateJobs: get(`create:jobs:${namespace}:batch:`),
    canManageHelm: get(`delete:secrets:${namespace}::`),
    canListNetworkPolicies: get(`list:networkpolicies:${namespace}:networking.k8s.io:`),
    canListRoles: get(`list:roles:${namespace}:rbac.authorization.k8s.io:`),
    canCreateRoleBindings: get(`create:rolebindings:${namespace}:rbac.authorization.k8s.io:`),

    // Cluster capabilities
    clusterCapabilities: clusterInfo,

    // Meta
    computedAt: Date.now(),
    loading: false,
    error: false,
  };
}

/** Default (loading) profile - all capabilities false, loading true. */
export const LOADING_PROFILE: CapabilityProfile = {
  user: "",
  groups: [],
  authMode: "",
  isAdmin: false,
  scope: "minimal",
  canListNodes: false,
  canManageNodes: false,
  canListNamespaces: false,
  canListAllPods: false,
  canListClusterRoles: false,
  canCreateClusterRoleBindings: false,
  canListCRDs: false,
  canListPersistentVolumes: false,
  canDeletePods: false,
  canExecPods: false,
  canGetPodLogs: false,
  canViewSecrets: false,
  canCreateDeployments: false,
  canApplyResources: false,
  canCreateJobs: false,
  canManageHelm: false,
  canListNetworkPolicies: false,
  canListRoles: false,
  canCreateRoleBindings: false,
  clusterCapabilities: null,
  computedAt: 0,
  loading: true,
  error: false,
};
