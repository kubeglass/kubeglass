// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { mergeGraphs } from "../merge";
import type { MapGraph, MapNode } from "../types";

const node = (id: string): MapNode => {
  const [kind = "", namespace, name = ""] = id.split("/");
  return { id, apiVersion: "v1", resource: kind.toLowerCase(), kind, namespace: namespace || undefined, name, summary: { tone: "ok", state: "Active" } };
};
const graph = (namespace: string, extra: Partial<MapGraph> = {}): MapGraph => ({
  nodes: [node(`Service/${namespace}/web`), node(`Deployment/${namespace}/web`), node("Node//node-1")],
  edges: [{ from: `Service/${namespace}/web`, to: `Deployment/${namespace}/web`, type: "selects" }],
  groups: [{ id: `ns:${namespace}`, kind: "namespace", label: namespace, namespace }],
  groupBy: "namespace",
  truncated: false,
  total: 3,
  unavailable: [],
  ...extra,
});

describe("mergeGraphs", () => {
  it("draws objects outside a namespace once and keeps each namespace's lane", () => {
    const merged = mergeGraphs([graph("shop"), graph("shop-db", { truncated: true, unavailable: ["networkpolicies"] })])!;
    expect(merged.nodes.map((n) => n.id).sort()).toEqual(["Deployment/shop-db/web", "Deployment/shop/web", "Node//node-1", "Service/shop-db/web", "Service/shop/web"]);
    expect(merged.edges).toHaveLength(2);
    expect(merged.groups.map((g) => g.id)).toEqual(["ns:shop", "ns:shop-db"]);
    expect(merged).toMatchObject({ truncated: true, total: 6, unavailable: ["networkpolicies"], groupBy: "namespace" });
  });

  it("has nothing to merge without maps, and one map as it is", () => {
    expect(mergeGraphs([])).toBeUndefined();
    const one = graph("shop");
    expect(mergeGraphs([one])).toBe(one);
  });
});
