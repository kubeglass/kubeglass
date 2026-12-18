// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "@/lib/demo-data";

type WhoCanAnswer = { notServed?: boolean; servedAs?: string };
const whoCan = (resource: string) => getDemoResponse<WhoCanAnswer>(`/api/v1/rbac/who-can-access?verb=get&resource=${encodeURIComponent(resource)}`);

// As on a cluster, a short name or a kind is no resource Who can asks
// about, and the answer names the resource it stands for.
describe("demo Who can", () => {
  it("offers the resource a short name or a kind stands for", () => {
    expect(whoCan("deploy")).toMatchObject({ notServed: true, servedAs: "deployments.apps" });
    expect(whoCan("Deployment")).toMatchObject({ notServed: true, servedAs: "deployments.apps" });
    expect(whoCan("po")).toMatchObject({ notServed: true, servedAs: "pods" });
    expect(whoCan("deploy/scale")).toMatchObject({ notServed: true, servedAs: "deployments.apps/scale" });
    expect(whoCan("netpol")).toMatchObject({ notServed: true, servedAs: "networkpolicies.networking.k8s.io" });
  });

  it("asks about a resource it serves, and offers nothing for a name it doesn't know", () => {
    expect(whoCan("deployments")).not.toHaveProperty("notServed");
    expect(whoCan("deployments.apps")).not.toHaveProperty("notServed");
    const unknown = whoCan("widgets");
    expect(unknown.notServed).toBe(true);
    expect(unknown.servedAs).toBeUndefined();
  });
});
