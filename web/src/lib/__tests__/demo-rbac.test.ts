// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { DEMO_IDENTITY, demoAccessMatrix, demoWhoCan } from "../demo-data/rbac";

const q = (params: Record<string, string | string[]>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) p.append(k, x);
  return p;
};

describe("demo RBAC", () => {
  it("works out the demo user's access from the demo bindings, groups included", () => {
    const m = demoAccessMatrix(DEMO_IDENTITY.user, q({ group: DEMO_IDENTITY.groups }));
    expect(m.subject).toEqual({ kind: "User", name: "developer@example.com" });
    expect(m.rules.map((r) => `${r.resource}@${r.namespace}:${r.verbs.join(",")}`)).toEqual([
      "configmaps@staging:create,delete,get,list,update,watch",
      "pods@production:get,list,watch",
      "pods/log@production:get,list,watch",
    ]);
    expect(m.rules[0]!.grants).toEqual([{ roleKind: "Role", role: "configmap-editor", bindingKind: "RoleBinding", binding: "qa-configmap-editor", namespace: "staging" }]);
  });

  it("answers for one namespace and for a service account by its full name", () => {
    expect(demoAccessMatrix(DEMO_IDENTITY.user, q({ group: DEMO_IDENTITY.groups, namespace: "production" })).rules.map((r) => r.resource)).toEqual(["pods", "pods/log"]);
    const sa = demoAccessMatrix("system:serviceaccount:default:kubeglass", q({}));
    expect(sa.subject).toEqual({ kind: "ServiceAccount", name: "kubeglass", namespace: "default" });
    expect(sa.rules.every((r) => r.grants[0]?.binding === "kubeglass-viewer")).toBe(true);
  });

  it("lists who can from the same bindings", () => {
    expect(demoWhoCan(q({ verb: "delete", resource: "configmaps" })).map((e) => `${String(e.subjectKind)}:${String(e.subject)}`)).toEqual([
      "User:admin@example.com",
      "Group:qa-team",
    ]);
  });
});
