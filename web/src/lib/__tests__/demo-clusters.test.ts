// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { ApiError } from "../api";
import { getDemoResponse, getDemoResponseOf } from "../demo-data";
import { demoContext } from "../demo-data/connect";

interface Search {
  data: { results: { cluster: string; resource: { name: string } }[]; clusterStatus: Record<string, string> };
}

describe("demo requests that name a cluster", () => {
  it("answer with that cluster's objects and leave the current cluster as it was", () => {
    const here = getDemoResponse<{ data: { metadata: { name: string } }[] }>("/api/v1/objects/_core/v1/pods");
    const there = getDemoResponseOf<{ data: { metadata: { name: string } }[] }>("shopkube-prod-eu-west-1", "/api/v1/objects/_core/v1/pods");
    expect(there.data.length).toBeGreaterThan(0);
    expect(there).not.toBe(here);
    expect(demoContext()).toBe("shopkube-prod-us-east-1");
  });

  it("fail for a demo cluster that doesn't answer, as the server would", () => {
    expect(() => getDemoResponseOf("shopkube-dev-local", "/api/v1/objects/_core/v1/pods")).toThrow(ApiError);
  });
});

describe("demo search of every cluster", () => {
  it("finds each cluster's objects, and says which clusters it couldn't search", () => {
    const res = getDemoResponse<Search>("/api/v1/cross-cluster/search", { method: "POST", body: { query: "api-gateway" } });
    const clusters = new Set(res.data.results.map((r) => r.cluster));
    expect([...clusters].sort()).toEqual(["shopkube-prod-eu-west-1", "shopkube-prod-us-east-1", "shopkube-staging-us-east-1"]);
    expect(res.data.clusterStatus["shopkube-dev-local"]).toBe("error: the cluster didn't answer");
    expect(res.data.clusterStatus["corp-aks-westeurope"]).toBe("error: not signed in yet");
  });

  it("searches only the clusters asked for", () => {
    const res = getDemoResponse<Search>("/api/v1/cross-cluster/search", { method: "POST", body: { query: "api-gateway", contexts: ["shopkube-staging-us-east-1"] } });
    expect(Object.keys(res.data.clusterStatus)).toEqual(["shopkube-staging-us-east-1"]);
    expect(res.data.results.every((r) => r.cluster === "shopkube-staging-us-east-1")).toBe(true);
  });
});

// The kubeconfig is the user's own, as KubeGlass's settings are: in the
// demo a removed cluster leaves every list on the next read, until the page
// reloads. Remove from kubeconfig said it worked while the row stayed.
describe("demo Remove from kubeconfig", () => {
  const names = <T,>(path: string, of: (data: T) => string[]) => of(getDemoResponse<{ data: T }>(path).data);
  const listed = () => ({
    contexts: names<{ name: string }[]>("/api/v1/contexts", (d) => d.map((c) => c.name)),
    health: names<{ contexts: { context: string }[] }>("/api/v1/contexts/health-summary", (d) => d.contexts.map((c) => c.context)),
    fleet: names<{ clusters: { context: string }[] }>("/api/v1/fleet/health", (d) => d.clusters.map((c) => c.context)),
    problems: getDemoResponse<{ context: string }[]>("/api/v1/contexts/problems").map((c) => c.context),
  });

  it("drops the cluster from every list of clusters", () => {
    for (const list of Object.values(listed())) expect(list).toContain("shopkube-dev-local");
    getDemoResponse("/api/v1/connect/clusters/shopkube-dev-local", { method: "DELETE" });
    for (const list of Object.values(listed())) {
      expect(list).not.toContain("shopkube-dev-local");
      expect(list).toContain("shopkube-staging-us-east-1");
    }
    expect(getDemoResponse<{ data: { summary: { totalClusters: number } } }>("/api/v1/fleet/health").data.summary.totalClusters).toBe(4);
  });

  it("refuses the current cluster, and one it doesn't have, as the server does", () => {
    const refusal = (name: string) => {
      try {
        getDemoResponse(`/api/v1/connect/clusters/${name}`, { method: "DELETE" });
      } catch (e) {
        return e instanceof ApiError ? [e.status, e.errorCode] : e;
      }
      return "removed";
    };
    expect(refusal("shopkube-prod-us-east-1")).toEqual([409, "active_context"]);
    expect(refusal("nowhere")).toEqual([404, "context_not_found"]);
    expect(listed().contexts).toContain("shopkube-prod-us-east-1");
  });
});
