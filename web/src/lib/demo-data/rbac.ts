// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo RBAC: the demo cluster's roles and bindings, and the access matrix,
 * who-can answer and identity worked out from them the way the server
 * does (internal/rbac/access.go), so the Access page agrees with the
 * Roles and Bindings lists.
 */
import type { AccessGrant, AccessMatrixResponse, AccessRule, SubjectKind } from "@/types/rbac";

import { ago, uid } from "./helpers";

interface Rule { verbs: string[]; apiGroups: string[]; resources: string[]; resourceNames?: string[] }
interface Subject { kind: SubjectKind; name: string; namespace?: string }
interface RoleRef { kind: "Role" | "ClusterRole"; name: string }

const ROLES: { name: string; namespace: string; rules: Rule[] }[] = [
  { name: "pod-reader", namespace: "production", rules: [{ verbs: ["get", "list", "watch"], apiGroups: [""], resources: ["pods", "pods/log"] }] },
  { name: "deployment-manager", namespace: "production", rules: [{ verbs: ["get", "list", "watch", "update", "patch"], apiGroups: ["apps"], resources: ["deployments", "replicasets"] }] },
  { name: "configmap-editor", namespace: "staging", rules: [{ verbs: ["get", "list", "watch", "create", "update", "delete"], apiGroups: [""], resources: ["configmaps"] }] },
  { name: "secret-reader", namespace: "production", rules: [{ verbs: ["get", "list"], apiGroups: [""], resources: ["secrets"] }] },
];

const CLUSTER_ROLES: { name: string; rules: Rule[]; labels: Record<string, string> }[] = [
  { name: "cluster-admin", rules: [{ verbs: ["*"], apiGroups: ["*"], resources: ["*"] }], labels: { "kubernetes.io/bootstrapping": "rbac-defaults" } },
  { name: "admin", rules: [{ verbs: ["*"], apiGroups: ["", "apps", "batch", "extensions"], resources: ["*"] }], labels: { "kubernetes.io/bootstrapping": "rbac-defaults" } },
  { name: "edit", rules: [{ verbs: ["get", "list", "watch", "create", "update", "patch", "delete"], apiGroups: ["", "apps", "batch"], resources: ["pods", "deployments", "services", "configmaps", "secrets", "jobs"] }], labels: { "kubernetes.io/bootstrapping": "rbac-defaults" } },
  { name: "view", rules: [{ verbs: ["get", "list", "watch"], apiGroups: ["", "apps", "batch"], resources: ["pods", "deployments", "services", "configmaps", "jobs", "cronjobs"] }], labels: { "kubernetes.io/bootstrapping": "rbac-defaults" } },
  { name: "monitoring-reader", rules: [{ verbs: ["get", "list", "watch"], apiGroups: ["monitoring.coreos.com"], resources: ["prometheusrules", "servicemonitors", "alertmanagerconfigs"] }], labels: {} },
];

const ROLE_BINDINGS: { name: string; namespace: string; roleRef: RoleRef; subjects: Subject[] }[] = [
  { name: "developer-pod-reader", namespace: "production", roleRef: { kind: "Role", name: "pod-reader" }, subjects: [{ kind: "User", name: "developer@example.com" }] },
  { name: "ci-deployment-manager", namespace: "production", roleRef: { kind: "Role", name: "deployment-manager" }, subjects: [{ kind: "ServiceAccount", name: "ci-bot", namespace: "production" }] },
  { name: "qa-configmap-editor", namespace: "staging", roleRef: { kind: "Role", name: "configmap-editor" }, subjects: [{ kind: "Group", name: "qa-team" }] },
];

const CLUSTER_ROLE_BINDINGS: { name: string; roleRef: RoleRef; subjects: Subject[] }[] = [
  { name: "cluster-admin-binding", roleRef: { kind: "ClusterRole", name: "cluster-admin" }, subjects: [{ kind: "User", name: "admin@example.com" }] },
  { name: "kubeglass-viewer", roleRef: { kind: "ClusterRole", name: "view" }, subjects: [{ kind: "ServiceAccount", name: "kubeglass", namespace: "default" }] },
  { name: "monitoring-reader-binding", roleRef: { kind: "ClusterRole", name: "monitoring-reader" }, subjects: [{ kind: "Group", name: "monitoring-team" }] },
];

const RBAC_GROUP = "rbac.authorization.k8s.io";
const subjectRef = (s: Subject) => (s.kind === "ServiceAccount" ? s : { ...s, apiGroup: RBAC_GROUP });

export function demoRoles(namespace?: string) {
  return ROLES.filter((r) => !namespace || r.namespace === namespace).map((r) => ({
    metadata: { name: r.name, namespace: r.namespace, uid: uid(), creationTimestamp: ago(30240) },
    rules: r.rules,
  }));
}

export function demoClusterRoles() {
  return CLUSTER_ROLES.map((r) => ({
    metadata: { name: r.name, uid: uid(), creationTimestamp: ago(86400), labels: r.labels },
    rules: r.rules,
  }));
}

export function demoRoleBindings(namespace?: string) {
  return ROLE_BINDINGS.filter((b) => !namespace || b.namespace === namespace).map((b) => ({
    metadata: { name: b.name, namespace: b.namespace, uid: uid(), creationTimestamp: ago(30240) },
    roleRef: { apiGroup: RBAC_GROUP, ...b.roleRef },
    subjects: b.subjects.map(subjectRef),
  }));
}

export function demoClusterRoleBindings() {
  return CLUSTER_ROLE_BINDINGS.map((b) => ({
    metadata: { name: b.name, uid: uid(), creationTimestamp: ago(86400) },
    roleRef: { apiGroup: RBAC_GROUP, ...b.roleRef },
    subjects: b.subjects.map(subjectRef),
  }));
}

/** GET /api/v1/rbac/roles (rbac.RoleInfo): flat objects, not Kubernetes metadata. */
export function demoRBACRoles() {
  return ROLES.map((r) => ({ name: r.name, namespace: r.namespace, kind: "Role", rules: r.rules, creationTimestamp: ago(30240) }));
}

/** GET /api/v1/rbac/bindings (rbac.RoleBindingInfo). */
export function demoRBACBindings() {
  return ROLE_BINDINGS.map((b) => ({ name: b.name, namespace: b.namespace, kind: "RoleBinding", roleRef: b.roleRef, subjects: b.subjects }));
}

/** GET /api/v1/authz/identity: who the demo cluster takes the viewer for. */
export const DEMO_IDENTITY = { user: "developer@example.com", groups: ["qa-team", "system:authenticated"] };

const SA_PREFIX = "system:serviceaccount:";

function parseSubject(kind: string | null, name: string): Subject {
  if (name.startsWith(SA_PREFIX)) {
    const [namespace = "", sa = ""] = name.slice(SA_PREFIX.length).split(":");
    return { kind: "ServiceAccount", name: sa, namespace };
  }
  return { kind: kind === "Group" ? "Group" : "User", name };
}

function impliedGroups(s: Subject): string[] {
  if (s.kind === "ServiceAccount") return ["system:serviceaccounts", `system:serviceaccounts:${s.namespace}`, "system:authenticated"];
  return s.kind === "User" ? ["system:authenticated"] : [];
}

function bound(subjects: Subject[], s: Subject, groups: ReadonlySet<string>): boolean {
  return subjects.some((b) => {
    if (b.kind === "User") return (s.kind === "User" && b.name === s.name) || (s.kind === "ServiceAccount" && b.name === `${SA_PREFIX}${s.namespace}:${s.name}`);
    if (b.kind === "Group") return (s.kind === "Group" && b.name === s.name) || groups.has(b.name);
    return s.kind === "ServiceAccount" && b.name === s.name && b.namespace === s.namespace;
  });
}

/** GET /api/v1/rbac/matrix/{subject}?kind=&group=&namespace= */
export function demoAccessMatrix(subjectName: string, query: URLSearchParams): AccessMatrixResponse {
  const subject = parseSubject(query.get("kind"), subjectName);
  const namespace = query.get("namespace") ?? "";
  const groups = [...impliedGroups(subject)];
  for (const g of query.getAll("group")) if (!groups.includes(g)) groups.push(g);
  const inGroup = new Set(groups);

  const rows = new Map<string, { apiGroup: string; resource: string; resourceNames?: string[]; namespace: string; verbs: string[]; grants: AccessGrant[] }>();
  const add = (rules: Rule[] | undefined, ns: string, grant: AccessGrant) => {
    for (const rule of rules ?? []) {
      const names = rule.resourceNames?.length ? [...rule.resourceNames].sort() : undefined;
      for (const apiGroup of rule.apiGroups) {
        for (const resource of rule.resources) {
          const place = namespace ? "" : ns;
          const key = [apiGroup, resource, place, names?.join(",") ?? ""].join("\0");
          let row = rows.get(key);
          if (!row) {
            row = { apiGroup, resource, ...(names ? { resourceNames: names } : {}), namespace: place, verbs: [], grants: [] };
            rows.set(key, row);
          }
          if (namespace && ns) row.namespace = ns;
          for (const v of rule.verbs) if (!row.verbs.includes(v)) row.verbs.push(v);
          if (!row.grants.some((g) => JSON.stringify(g) === JSON.stringify(grant))) row.grants.push(grant);
        }
      }
    }
  };

  for (const b of CLUSTER_ROLE_BINDINGS) {
    if (b.roleRef.kind !== "ClusterRole" || !bound(b.subjects, subject, inGroup)) continue;
    add(CLUSTER_ROLES.find((r) => r.name === b.roleRef.name)?.rules, "", { roleKind: "ClusterRole", role: b.roleRef.name, bindingKind: "ClusterRoleBinding", binding: b.name });
  }
  for (const b of ROLE_BINDINGS) {
    if ((namespace && b.namespace !== namespace) || !bound(b.subjects, subject, inGroup)) continue;
    const rules = b.roleRef.kind === "Role"
      ? ROLES.find((r) => r.name === b.roleRef.name && r.namespace === b.namespace)?.rules
      : CLUSTER_ROLES.find((r) => r.name === b.roleRef.name)?.rules;
    add(rules, b.namespace, { roleKind: b.roleRef.kind, role: b.roleRef.name, bindingKind: "RoleBinding", binding: b.name, namespace: b.namespace });
  }

  const rules: AccessRule[] = [...rows.values()]
    .map((r) => ({ ...r, verbs: [...r.verbs].sort() }))
    .sort((a, b) => a.apiGroup.localeCompare(b.apiGroup) || a.resource.localeCompare(b.resource) || a.namespace.localeCompare(b.namespace));
  return {
    subject: subject.namespace ? subject : { kind: subject.kind, name: subject.name },
    groups,
    ...(namespace ? { namespace } : {}),
    rules,
  };
}

/** The groups the demo cluster serves its kinds in, as discovery says. */
const DEMO_GROUPS: Record<string, string> = {
  pods: "", services: "", configmaps: "", secrets: "", namespaces: "", nodes: "", serviceaccounts: "", persistentvolumeclaims: "", events: "",
  deployments: "apps", statefulsets: "apps", daemonsets: "apps", replicasets: "apps",
  jobs: "batch", cronjobs: "batch", ingresses: "networking.k8s.io", networkpolicies: "networking.k8s.io",
  roles: RBAC_GROUP, rolebindings: RBAC_GROUP, clusterroles: RBAC_GROUP, clusterrolebindings: RBAC_GROUP,
};

/** The group a resource asked about is matched in, as the server says it; undefined when unknown. */
export function demoWhoCanGroup(resource: string): string | undefined {
  const base = resource.toLowerCase().split("/")[0] ?? "";
  const dot = base.indexOf(".");
  return dot < 0 ? DEMO_GROUPS[base] : base.slice(dot + 1);
}

/**
 * The short names and kinds (lower-cased) the demo cluster's discovery
 * gives its resources, as /api/v1/schema/api-groups lists them; Who can
 * names the resource one stands for.
 */
const DEMO_ALIASES: Record<string, string> = {
  po: "pods", svc: "services", cm: "configmaps", sa: "serviceaccounts", ns: "namespaces", no: "nodes", pvc: "persistentvolumeclaims", ev: "events",
  deploy: "deployments", sts: "statefulsets", ds: "daemonsets", rs: "replicasets", cj: "cronjobs", ing: "ingresses", netpol: "networkpolicies",
  pod: "pods", service: "services", configmap: "configmaps", secret: "secrets", namespace: "namespaces", node: "nodes",
  serviceaccount: "serviceaccounts", persistentvolumeclaim: "persistentvolumeclaims", event: "events",
  deployment: "deployments", statefulset: "statefulsets", daemonset: "daemonsets", replicaset: "replicasets", job: "jobs", cronjob: "cronjobs",
  ingress: "ingresses", networkpolicy: "networkpolicies",
  role: "roles", rolebinding: "rolebindings", clusterrole: "clusterroles", clusterrolebinding: "clusterrolebindings",
};

/**
 * The resource, as kubectl writes it ("deployments.apps"), that a short
 * name or kind the demo cluster serves no resource by stands for, as the
 * server's Who can says; undefined for anything else.
 */
export function demoWhoCanServedAs(resource: string): string | undefined {
  const [base = "", ...sub] = resource.toLowerCase().split("/");
  const dot = base.indexOf(".");
  const name = dot < 0 ? base : base.slice(0, dot);
  const served = DEMO_ALIASES[name];
  if (!served || demoWhoCanServed(resource)) return undefined;
  const group = DEMO_GROUPS[served] ?? "";
  if (dot >= 0 && base.slice(dot + 1) !== group) return undefined;
  return [group ? `${served}.${group}` : served, ...sub].join("/");
}

/** Whether the demo cluster serves the resource asked about, in the group asked. */
export function demoWhoCanServed(resource: string): boolean {
  const base = resource.toLowerCase().split("/")[0] ?? "";
  const dot = base.indexOf(".");
  const name = dot < 0 ? base : base.slice(0, dot);
  return name in DEMO_GROUPS && (dot < 0 || DEMO_GROUPS[name] === base.slice(dot + 1));
}

/**
 * What rules give of verb on resource, as the server's Who can matches
 * them: all of it, or only the objects their rules name.
 */
function grants(rules: Rule[] | undefined, verb: string, resource: string): { full: boolean; names: string[] } {
  const [base = "", ...sub] = resource.toLowerCase().split("/");
  const name = base.split(".")[0] ?? "";
  const asked = sub.length ? `${name}/${sub.join("/")}` : name;
  const group = demoWhoCanGroup(resource);
  const names = new Set<string>();
  for (const rule of rules ?? []) {
    if (!rule.verbs.includes(verb) && !rule.verbs.includes("*")) continue;
    const groupMatch = rule.apiGroups.includes("*") || (group !== undefined && rule.apiGroups.includes(group));
    const named = rule.resources.includes(asked) && (groupMatch || group === undefined);
    if (!named && !(rule.resources.includes("*") && groupMatch)) continue;
    if (!rule.resourceNames?.length) return { full: true, names: [] };
    // RBAC can't limit create or deletecollection of a resource by name.
    if (sub.length === 0 && (verb === "create" || verb === "deletecollection")) continue;
    for (const n of rule.resourceNames) names.add(n);
  }
  return { full: false, names: [...names].sort() };
}

/** GET /api/v1/rbac/who-can-access?verb=&resource=&namespace= */
export function demoWhoCan(query: URLSearchParams) {
  const verb = query.get("verb") ?? "";
  const resource = query.get("resource") ?? "";
  const namespace = query.get("namespace") ?? "";
  const out: Record<string, string | string[]>[] = [];
  const push = (rules: Rule[] | undefined, subjects: Subject[], ref: RoleRef, bindingKind: string, binding: string, bindingNamespace?: string) => {
    const { full, names } = grants(rules, verb, resource);
    if (!full && names.length === 0) return;
    for (const s of subjects) {
      out.push({
        subject: s.name, subjectKind: s.kind, ...(s.namespace ? { namespace: s.namespace } : {}),
        roleName: ref.name, roleKind: ref.kind, binding, bindingKind, ...(bindingNamespace ? { bindingNamespace } : {}),
        ...(full ? {} : { limitedTo: names }),
      });
    }
  };
  for (const b of CLUSTER_ROLE_BINDINGS) {
    push(CLUSTER_ROLES.find((r) => r.name === b.roleRef.name)?.rules, b.subjects, b.roleRef, "ClusterRoleBinding", b.name);
  }
  for (const b of ROLE_BINDINGS) {
    if (namespace && b.namespace !== namespace) continue;
    const rules = b.roleRef.kind === "Role"
      ? ROLES.find((r) => r.name === b.roleRef.name && r.namespace === b.namespace)?.rules
      : CLUSTER_ROLES.find((r) => r.name === b.roleRef.name)?.rules;
    push(rules, b.subjects, b.roleRef, "RoleBinding", b.name, b.namespace);
  }
  return out;
}
