// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { bestRank, rankItems, rankText, Tier } from "../rank";

describe("rankText", () => {
  it("ranks the whole name, then its start, then a word's start, then anywhere, then letters in order", () => {
    expect(rankText("pods", "pods")?.tier).toBe(Tier.Exact);
    expect(rankText("Pods", "pods")?.tier).toBe(Tier.Exact);
    expect(rankText("pod", "pods")?.tier).toBe(Tier.Prefix);
    expect(rankText("gate", "api-gateway")?.tier).toBe(Tier.WordStart);
    expect(rankText("quo", "Resource quotas")?.tier).toBe(Tier.WordStart);
    expect(rankText("teway", "api-gateway")?.tier).toBe(Tier.Contains);
    expect(rankText("dpl", "deployments", { subsequence: true })?.tier).toBe(Tier.Subsequence);
  });

  it("matches letters in order only when asked", () => {
    expect(rankText("dpl", "deployments")).toBeUndefined();
    expect(rankText("xyz", "deployments", { subsequence: true })).toBeUndefined();
  });

  it("needs every word to start a word when several are typed", () => {
    expect(rankText("res quo", "Resource quotas")?.tier).toBe(Tier.WordStart);
    expect(rankText("res xyz", "Resource quotas")).toBeUndefined();
    // c-r-a-s-h is in "Chart catalog" in order, but no word starts with "crash".
    expect(rankText("crash", "Chart catalog")).toBeUndefined();
  });

  it("puts shorter names first among prefixes", () => {
    const deploy = rankText("dep", "deploy")!;
    const deployments = rankText("dep", "deployments")!;
    expect(deploy.tier).toBe(deployments.tier);
    expect(deploy.score).toBeLessThan(deployments.score);
  });
});

describe("bestRank", () => {
  it("takes the best match of several names", () => {
    expect(bestRank("po", ["pods", "po", "pod"])?.tier).toBe(Tier.Exact);
    expect(bestRank("zz", ["pods", undefined])).toBeUndefined();
  });
});

describe("rankItems", () => {
  it("orders exact, prefix, word-start, contains and subsequence matches", () => {
    const items = ["validatingwebhookconfigurations", "my-aliases-cm", "alias-xy", "aliases", "cm-alias"];
    expect(rankItems(items, "alias", (x) => [x], { subsequence: true })).toEqual([
      "aliases", // prefix, shortest
      "alias-xy", // prefix
      "cm-alias", // word start
      "my-aliases-cm", // word start, later
      "validatingwebhookconfigurations", // letters in order
    ]);
  });

  it("keeps the order of items that match equally, and every item for an empty query", () => {
    expect(rankItems(["b-x", "a-x"], "x", (x) => [x])).toEqual(["b-x", "a-x"]);
    expect(rankItems(["b", "a"], "", (x) => [x])).toEqual(["b", "a"]);
  });

  it("puts a namespace typed in full before 'all'", () => {
    expect(rankItems(["all", "kg-audit-test", "kg-audit-many"], "kg-audit-many", (x) => [x], { subsequence: true })[0]).toBe("kg-audit-many");
  });
});
