// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { clusterName } from "@/lib/cluster-names";
import { changedClusters, fromServer, hasLocalSettings, MAX_WORK_NAMESPACES, sameNamespaces, toServer, workNamespaces } from "@/lib/cluster-settings";

describe("cluster settings on the server", () => {
  it("sends only what the user said", () => {
    expect(toServer(undefined, undefined)).toEqual({});
    expect(toServer({ production: false, readOnly: false, color: "red" }, [])).toEqual({ production: false, color: "red" });
    expect(toServer({ displayName: "Shop", defaultNamespace: "shop", readOnly: true }, ["a", "b"]))
      .toEqual({ displayName: "Shop", defaultNamespace: "shop", readOnly: true, allowedNamespaces: ["a", "b"] });
  });

  it("reads the server's settings into marks and namespaces", () => {
    expect(fromServer({
      prod: { production: true, color: "red", allowedNamespaces: ["web", "api"] },
      dev: { allowedNamespaces: ["dev"] },
      empty: {},
    })).toEqual({
      marks: { prod: { production: true, color: "red" } },
      allowed: { prod: ["api", "web"], dev: ["dev"] },
    });
  });

  it("finds the clusters whose settings differ", () => {
    const a = { marks: { prod: { production: true }, dev: { color: "blue" } }, allowed: { dev: ["x"] } };
    const b = { marks: { prod: { production: true }, dev: { color: "green" }, lab: { readOnly: true } }, allowed: {} };
    expect(changedClusters(a, b)).toEqual(["dev", "lab"]);
    expect(changedClusters(a, a)).toEqual([]);
    // Key order doesn't make a change.
    expect(changedClusters({ marks: { x: { color: "red", production: true } }, allowed: {} }, { marks: { x: { production: true, color: "red" } }, allowed: {} })).toEqual([]);
  });

  it("knows when the store says nothing", () => {
    expect(hasLocalSettings({ marks: {}, allowed: {} })).toBe(false);
    expect(hasLocalSettings({ marks: {}, allowed: { a: ["b"] } })).toBe(true);
  });
});

describe("workNamespaces", () => {
  it("puts the default namespace first, then those picked lately, then the allowed ones", () => {
    expect(workNamespaces({
      clusterMarks: { prod: { defaultNamespace: "shop", color: "red" }, dev: { color: "blue" } },
      recentNamespaces: { prod: ["web", "shop", "api"] },
      allowedNamespacesByContext: { prod: ["pay", "api"], lab: ["lab"] },
    })).toEqual({ prod: ["shop", "api", "web", "pay"], lab: ["lab"] });
  });

  it("keeps the list when a recent namespace is picked again", () => {
    const before = workNamespaces({ recentNamespaces: { prod: ["a", "b"] } });
    expect(sameNamespaces(before.prod ?? [], workNamespaces({ recentNamespaces: { prod: ["b", "a"] } }).prod ?? [])).toBe(true);
    expect(sameNamespaces(["a", "b"], ["b", "a"])).toBe(false);
  });

  it("sends namespace names only, and a bounded number", () => {
    const many = Array.from({ length: MAX_WORK_NAMESPACES + 20 }, (_, i) => `ns-${String(i).padStart(3, "0")}`);
    const got = workNamespaces({ allowedNamespacesByContext: { prod: ["Shop", "no way", "a".repeat(64), "", ...many] }, clusterMarks: { prod: { defaultNamespace: "-bad" } } });
    expect(got.prod).toHaveLength(MAX_WORK_NAMESPACES);
    expect(got.prod?.[0]).toBe("ns-000");
    expect(workNamespaces({ allowedNamespacesByContext: { prod: ["UPPER"] } })).toEqual({});
  });
});

describe("clusterName", () => {
  it("prefers the user's name, then Headlamp's, then the context", () => {
    expect(clusterName("arn:aws:eks:1:cluster/shop", { displayName: "Shop" }, "From Headlamp")).toEqual({ name: "Shop", context: "arn:aws:eks:1:cluster/shop", renamed: true });
    expect(clusterName("ctx", {}, "From Headlamp").name).toBe("From Headlamp");
    expect(clusterName("ctx", { displayName: "  " })).toEqual({ name: "ctx", context: "ctx", renamed: false });
  });
});
