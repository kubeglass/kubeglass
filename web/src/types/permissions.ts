// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Permission types for RBAC-aware UI controls
//
// These types power the permission gating system that disables/enables
// action buttons based on the user's Kubernetes RBAC permissions.

import { t } from "@/i18n";

/** A single Kubernetes permission check - maps to a SubjectAccessReview. */
export interface PermissionCheck {
  /** Kubernetes API verb (e.g., "delete", "create", "update", "patch"). */
  readonly verb: string;
  /** Resource type (e.g., "pods", "deployments", "services"). */
  readonly resource: string;
  /** Target namespace. Empty string = cluster-scoped. */
  readonly namespace?: string;
  /** API group (e.g., "", "apps", "batch"). Empty = core group. */
  readonly group?: string;
  /** Optional subresource (e.g., "status", "log", "exec"). */
  readonly subresource?: string;
  /** Optional specific resource name. */
  readonly name?: string;
}

/** Result of a single permission check from the backend. */
export interface PermissionResult {
  readonly verb: string;
  readonly resource: string;
  readonly namespace?: string;
  readonly group?: string;
  readonly subresource?: string;
  readonly name?: string;
  readonly allowed: boolean;
  readonly reason?: string;
  readonly evaluationError?: string;
  /** Human-friendly remediation hint shown when permission is denied. */
  readonly requiredBinding?: string;
  /** True when the server's read-only mode, not RBAC, refused it. */
  readonly readOnly?: boolean;
}

/** Response from POST /api/v1/authz/can-i */
export interface PermissionBatchResponse {
  readonly user: string;
  readonly results: PermissionResult[];
}

/** Response from GET /api/v1/authz/whoami */
export interface WhoAmIResponse {
  readonly user: string;
  readonly groups: string[];
  readonly authMode: string;
  /** True when the user may add clusters and change settings. */
  readonly isAdmin?: boolean;
  /** Where "Sign out" goes; absent when there is nothing to sign out of. */
  readonly logoutUrl?: string;
  /** True when the server allows node shells (KUBEGLASS_ENABLE_NODE_SHELL). */
  readonly nodeShell?: boolean;
  /** True when KubeGlass runs on the user's machine, so forwarded ports are reachable. */
  readonly portForward?: boolean;
  /** True when the server refuses every change (--read-only). */
  readonly readOnly?: boolean;
}

/**
 * Pre-defined permission descriptors for common Kubernetes actions.
 * These map UI actions to the exact verb+resource+group needed.
 */
export type KubeAction =
  | "pod:delete"
  | "pod:evict"
  | "pod:exec"
  | "pod:logs"
  | "pod:debug"
  | "pod:portforward"
  | "deployment:delete"
  | "deployment:restart"
  | "deployment:scale"
  | "deployment:rollback"
  | "deployment:update"
  | "statefulset:delete"
  | "statefulset:restart"
  | "statefulset:scale"
  | "statefulset:update"
  | "daemonset:delete"
  | "daemonset:restart"
  | "daemonset:update"
  | "job:delete"
  | "cronjob:delete"
  | "cronjob:suspend"
  | "cronjob:trigger"
  | "service:delete"
  | "service:update"
  | "ingress:delete"
  | "ingress:update"
  | "configmap:delete"
  | "configmap:update"
  | "secret:delete"
  | "secret:update"
  | "secret:view-values"
  | "pvc:delete"
  | "pv:delete"
  | "storageclass:delete"
  | "namespace:delete"
  | "replicaset:delete"
  | "node:delete"
  | "node:cordon"
  | "node:drain"
  | "node:shell"
  | "node:taint"
  | "role:delete"
  | "clusterrole:delete"
  | "rolebinding:delete"
  | "clusterrolebinding:delete"
  | "networkpolicy:delete"
  | "networkpolicy:update"
  | "resource:apply"
  | "resource:create"
  | "helm:uninstall"
  | "helm:rollback";

/**
 * Maps a KubeAction to the corresponding PermissionCheck.
 * The namespace is injected at runtime by the hook.
 */
export const KUBE_ACTION_MAP: Record<KubeAction, Omit<PermissionCheck, "namespace" | "name">> = {
  "pod:delete":              { verb: "delete", resource: "pods", group: "" },
  "pod:evict":               { verb: "create", resource: "pods", group: "", subresource: "eviction" },
  "pod:exec":                { verb: "create", resource: "pods", group: "", subresource: "exec" },
  "pod:logs":                { verb: "get",    resource: "pods", group: "", subresource: "log" },
  "pod:debug":               { verb: "patch",  resource: "pods", group: "", subresource: "ephemeralcontainers" },
  "pod:portforward":         { verb: "create", resource: "pods", group: "", subresource: "portforward" },
  "deployment:delete":       { verb: "delete", resource: "deployments", group: "apps" },
  "deployment:restart":      { verb: "patch",  resource: "deployments", group: "apps" },
  "deployment:scale":        { verb: "update", resource: "deployments", group: "apps", subresource: "scale" },
  // A rollback patches the Deployment's pod template (internal/api handleRollbackDeployment).
  "deployment:rollback":     { verb: "patch",  resource: "deployments", group: "apps" },
  "deployment:update":       { verb: "update", resource: "deployments", group: "apps" },
  "statefulset:delete":      { verb: "delete", resource: "statefulsets", group: "apps" },
  "statefulset:restart":     { verb: "patch",  resource: "statefulsets", group: "apps" },
  "statefulset:scale":       { verb: "update", resource: "statefulsets", group: "apps", subresource: "scale" },
  "statefulset:update":      { verb: "update", resource: "statefulsets", group: "apps" },
  "daemonset:delete":        { verb: "delete", resource: "daemonsets", group: "apps" },
  "daemonset:restart":       { verb: "patch",  resource: "daemonsets", group: "apps" },
  "daemonset:update":        { verb: "update", resource: "daemonsets", group: "apps" },
  "job:delete":              { verb: "delete", resource: "jobs", group: "batch" },
  "cronjob:delete":          { verb: "delete", resource: "cronjobs", group: "batch" },
  "cronjob:suspend":         { verb: "update", resource: "cronjobs", group: "batch" },
  "cronjob:trigger":         { verb: "create", resource: "jobs", group: "batch" },
  "service:delete":          { verb: "delete", resource: "services", group: "" },
  "service:update":          { verb: "update", resource: "services", group: "" },
  "ingress:delete":          { verb: "delete", resource: "ingresses", group: "networking.k8s.io" },
  "ingress:update":          { verb: "update", resource: "ingresses", group: "networking.k8s.io" },
  "configmap:delete":        { verb: "delete", resource: "configmaps", group: "" },
  "configmap:update":        { verb: "update", resource: "configmaps", group: "" },
  "secret:delete":           { verb: "delete", resource: "secrets", group: "" },
  "secret:update":           { verb: "update", resource: "secrets", group: "" },
  "secret:view-values":      { verb: "get",    resource: "secrets", group: "" },
  "pvc:delete":              { verb: "delete", resource: "persistentvolumeclaims", group: "" },
  "pv:delete":               { verb: "delete", resource: "persistentvolumes", group: "" },
  "storageclass:delete":     { verb: "delete", resource: "storageclasses", group: "storage.k8s.io" },
  "namespace:delete":        { verb: "delete", resource: "namespaces", group: "" },
  "replicaset:delete":       { verb: "delete", resource: "replicasets", group: "apps" },
  "node:delete":             { verb: "delete", resource: "nodes", group: "" },
  "node:cordon":             { verb: "patch",  resource: "nodes", group: "" },
  "node:drain":              { verb: "patch",  resource: "nodes", group: "" },
  "node:shell":              { verb: "create", resource: "nodes", group: "", subresource: "proxy" },
  "node:taint":              { verb: "patch",  resource: "nodes", group: "" },
  "role:delete":             { verb: "delete", resource: "roles", group: "rbac.authorization.k8s.io" },
  "clusterrole:delete":      { verb: "delete", resource: "clusterroles", group: "rbac.authorization.k8s.io" },
  "rolebinding:delete":      { verb: "delete", resource: "rolebindings", group: "rbac.authorization.k8s.io" },
  "clusterrolebinding:delete": { verb: "delete", resource: "clusterrolebindings", group: "rbac.authorization.k8s.io" },
  "networkpolicy:delete":    { verb: "delete", resource: "networkpolicies", group: "networking.k8s.io" },
  "networkpolicy:update":    { verb: "update", resource: "networkpolicies", group: "networking.k8s.io" },
  "resource:apply":          { verb: "patch",  resource: "*", group: "*" },
  "resource:create":         { verb: "create", resource: "*", group: "*" },
  "helm:uninstall":          { verb: "delete", resource: "secrets", group: "" },
  "helm:rollback":           { verb: "update", resource: "secrets", group: "" },
};

// Detail pages build actions from the URL kind, which can be the long name.
const KIND_ALIASES: Record<string, string> = {
  persistentvolumeclaim: "pvc",
  persistentvolume: "pv",
};

/**
 * Map an action to one in KUBE_ACTION_MAP, or undefined if there is no check
 * for it (callers build actions like `${kind}:delete` for any kind). Unknown
 * actions are not sent: one bad check makes the server reject the whole batch.
 */
export function resolveAction(action: KubeAction): KubeAction | undefined {
  const [kind = "", verb = ""] = action.split(":");
  const resolved = `${KIND_ALIASES[kind] ?? kind}:${verb}` as KubeAction;
  return resolved in KUBE_ACTION_MAP ? resolved : undefined;
}

/** Label for an action in permission messages, e.g. "delete pods". */
export function kubeActionLabel(action: KubeAction): string {
  return t(`permissionGate.actions.${resolveAction(action) ?? action}`);
}

/**
 * What a refused check needs, in one line for a menu item: "Needs
 * permission to patch deployments.apps in shop". The server's
 * requiredBinding says the same at length, for a tooltip.
 */
export function neededGrant(r: Pick<PermissionResult, "verb" | "resource" | "group" | "subresource" | "namespace">): string {
  const resource = `${r.resource}${r.group ? `.${r.group}` : ""}${r.subresource ? `/${r.subresource}` : ""}`;
  return r.namespace
    ? t("permissionGate.needs", { verb: r.verb, resource, namespace: r.namespace })
    : t("permissionGate.needsCluster", { verb: r.verb, resource });
}
