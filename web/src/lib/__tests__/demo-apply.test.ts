// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";

import { demoApply } from "../demo-data/apply";

const live = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: "shop", labels: { app: "web" } }, spec: { replicas: 2, template: { spec: { containers: [{ name: "web" }] } } } };
const find = (path: string) => {
  if (path === "/api/v1/namespaces/shop/deployments/web") return { data: live };
  throw new ApiError(404, "Not Found", { error: "not_found", message: "not found" });
};

describe("demoApply", () => {
  it("answers like the server: created, configured with the diff on a dry run, unchanged", () => {
    const yaml = [
      "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web, namespace: shop}\nspec: {replicas: 3}",
      "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web, namespace: shop}\nspec: {replicas: 2}",
      "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: new}",
    ].join("\n---\n");
    const res = demoApply({ yaml, namespace: "team" }, new URLSearchParams("dryRun=true"), find);
    expect(res.results.map((r) => r.action)).toEqual(["configured", "unchanged", "created"]);
    expect((res.results[0]?.after?.spec as { replicas: number; template: unknown }).replicas).toBe(3);
    // Maps merge, as Server-Side Apply does.
    expect((res.results[0]?.after?.spec as { template: unknown }).template).toEqual(live.spec.template);
    expect(res.results[2]).toMatchObject({ namespace: "team", namespaceDefaulted: true });
  });

  it("refuses a manifest in which every object fails, with the results", () => {
    try {
      demoApply({ yaml: "kind: ConfigMap\nmetadata: {name: x}" }, new URLSearchParams(), find);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).errorCode).toBe("apply_failed");
      expect(((e as ApiError).body as { data: { results: unknown[] } }).data.results).toHaveLength(1);
    }
  });
});
