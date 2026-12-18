// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { KubeObject } from "../../types";
import { isClusterAdmin, ruleSummary, serviceAccountRoles, subjectText } from "../access";

const binding = (name: string, namespace: string | undefined, roleRef: { kind: string; name: string }, subjects: { kind: string; name: string; namespace?: string }[]): KubeObject => ({
  metadata: { name, namespace, uid: `${namespace ?? ""}/${name}` },
  roleRef: { apiGroup: "rbac.authorization.k8s.io", ...roleRef },
  subjects,
});

describe("ruleSummary", () => {
  it("collects resources and verbs once each, wildcards first", () => {
    const s = ruleSummary([
      { apiGroups: [""], resources: ["pods", "pods/log"], verbs: ["get", "list"] },
      { apiGroups: ["apps"], resources: ["deployments", "pods"], verbs: ["*"] },
      { nonResourceURLs: ["/healthz"], verbs: ["get"] },
    ]);
    expect(s.resources).toEqual(["pods", "pods/log", "deployments", "/healthz"]);
    expect(s.verbs).toEqual(["*", "get", "list"]);
    expect(s.everything).toBe(false);
  });

  it("spots a rule that allows everything", () => {
    expect(ruleSummary([{ apiGroups: ["*"], resources: ["*"], verbs: ["*"] }]).everything).toBe(true);
    // Every verb on everything in one group isn't everything.
    expect(ruleSummary([{ apiGroups: [""], resources: ["*"], verbs: ["*"] }]).everything).toBe(false);
    expect(ruleSummary([]).resources).toEqual([]);
  });
});

describe("subjectText", () => {
  it("writes Kind:name, with the namespace for service accounts", () => {
    expect(subjectText({ kind: "User", name: "alice" })).toBe("User:alice");
    expect(subjectText({ kind: "Group", name: "system:masters" })).toBe("Group:system:masters");
    expect(subjectText({ kind: "ServiceAccount", name: "ci", namespace: "build" }, "other")).toBe("ServiceAccount:build/ci");
    // A RoleBinding's service account subject defaults to the binding's namespace.
    expect(subjectText({ kind: "ServiceAccount", name: "ci" }, "build")).toBe("ServiceAccount:build/ci");
  });
});

describe("isClusterAdmin", () => {
  it("is only the cluster-admin ClusterRole", () => {
    expect(isClusterAdmin("ClusterRole", "cluster-admin")).toBe(true);
    expect(isClusterAdmin("Role", "cluster-admin")).toBe(false);
    expect(isClusterAdmin("ClusterRole", "admin")).toBe(false);
  });
});

describe("serviceAccountRoles", () => {
  const roleBindings = [
    binding("ci-edit", "build", { kind: "ClusterRole", name: "edit" }, [{ kind: "ServiceAccount", name: "ci" }, { kind: "User", name: "bob" }]),
    binding("ci-secrets", "build", { kind: "Role", name: "secret-reader" }, [{ kind: "ServiceAccount", name: "ci", namespace: "build" }]),
    binding("deploy-into-prod", "prod", { kind: "ClusterRole", name: "edit" }, [{ kind: "ServiceAccount", name: "ci", namespace: "build" }]),
  ];
  const clusterRoleBindings = [
    binding("ci-admin", undefined, { kind: "ClusterRole", name: "cluster-admin" }, [{ kind: "ServiceAccount", name: "ci", namespace: "build" }]),
    binding("everyone", undefined, { kind: "ClusterRole", name: "view" }, [{ kind: "Group", name: "system:serviceaccounts" }]),
  ];

  it("gathers every role bound to a service account by name", () => {
    const roles = serviceAccountRoles(roleBindings, clusterRoleBindings).get("build/ci");
    expect(roles).toEqual([
      { kind: "ClusterRole", name: "edit", binding: { kind: "RoleBinding", name: "ci-edit", namespace: "build" } },
      { kind: "Role", name: "secret-reader", binding: { kind: "RoleBinding", name: "ci-secrets", namespace: "build" } },
      { kind: "ClusterRole", name: "edit", binding: { kind: "RoleBinding", name: "deploy-into-prod", namespace: "prod" } },
      { kind: "ClusterRole", name: "cluster-admin", binding: { kind: "ClusterRoleBinding", name: "ci-admin", namespace: undefined } },
    ]);
  });

  it("leaves out users and groups", () => {
    const all = serviceAccountRoles(roleBindings, clusterRoleBindings);
    expect([...all.keys()]).toEqual(["build/ci"]);
  });
});
