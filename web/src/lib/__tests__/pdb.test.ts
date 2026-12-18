// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { coveredPods, drainChecks, type DrainNode, type Pdb, pdbBudget, type PdbPod, wantsEveryPod } from "../pdb";

const pod = (name: string, node: string, opts: { ready?: boolean; phase?: string; labels?: Record<string, string>; ns?: string; going?: boolean } = {}): PdbPod => ({
  metadata: { name, namespace: opts.ns ?? "shop", labels: opts.labels ?? { app: "web" }, ...(opts.going && { deletionTimestamp: "2026-10-06T10:00:00Z" }) },
  spec: { nodeName: node },
  status: { phase: opts.phase ?? "Running", conditions: [{ type: "Ready", status: opts.ready === false ? "False" : "True" }] },
});

const pdb = (spec: Pdb["spec"], status: Pdb["status"], name = "web"): Pdb => ({ metadata: { name, namespace: "shop" }, spec: { selector: { matchLabels: { app: "web" } }, ...spec }, status });

describe("pdbBudget and coveredPods", () => {
  it("reads the budget and the pods it selects in its namespace", () => {
    expect(pdbBudget(pdb({ minAvailable: "50%" }, {}))).toEqual({ rule: "minAvailable", value: "50%" });
    expect(pdbBudget(pdb({ maxUnavailable: 1 }, {}))).toEqual({ rule: "maxUnavailable", value: "1" });
    const pods = [pod("a", "n1"), pod("b", "n1", { labels: { app: "api" } }), pod("c", "n1", { ns: "other" })];
    expect(coveredPods(pdb({}, {}), pods).map((p) => p.metadata?.name)).toEqual(["a"]);
    // policy/v1: an empty selector covers the whole namespace.
    expect(coveredPods(pdb({ selector: {} }, {}), pods).map((p) => p.metadata?.name)).toEqual(["a", "b"]);
  });

  it("knows a budget that wants every pod can never allow a disruption", () => {
    expect(wantsEveryPod(pdb({ minAvailable: 1 }, { expectedPods: 1, desiredHealthy: 1 }))).toBe(true);
    expect(wantsEveryPod(pdb({ minAvailable: 1 }, { expectedPods: 3, desiredHealthy: 1 }))).toBe(false);
    expect(wantsEveryPod(pdb({ minAvailable: 1 }, { expectedPods: 0, desiredHealthy: 1 }))).toBe(false);
  });
});

describe("drainChecks", () => {
  it("blocks the nodes of a budget that allows no disruption", () => {
    const b = pdb({ minAvailable: 1 }, { currentHealthy: 1, desiredHealthy: 1, expectedPods: 1, disruptionsAllowed: 0 });
    expect(drainChecks(b, [pod("db-0", "n3")])).toEqual([
      { node: "n3", pods: [{ name: "db-0", healthy: true }], verdict: "blocked", evictNow: 0, shared: [] },
    ]);
  });

  it("lets a drain evict what the budget allows now and wait for the rest", () => {
    const b = pdb({ maxUnavailable: 1 }, { currentHealthy: 4, desiredHealthy: 3, expectedPods: 4, disruptionsAllowed: 1 });
    const checks = drainChecks(b, [pod("a", "n1"), pod("b", "n1"), pod("c", "n2"), pod("d", "n3")]);
    expect(checks.map((c) => [c.node, c.verdict, c.evictNow])).toEqual([["n1", "waits", 1], ["n2", "free", 1], ["n3", "free", 1]]);
  });

  // On one node an evicted pod's replacement has nowhere to start, so the budget never frees again and
  // kubectl drain retries "Cannot evict pod as it would violate the pod's disruption budget" until it times out.
  it("blocks a drain whose evicted pods have no other node to start on", () => {
    const node = (name: string, opts: { unschedulable?: boolean; ready?: boolean; taint?: string } = {}): DrainNode => ({
      metadata: { name },
      spec: { unschedulable: opts.unschedulable, taints: opts.taint ? [{ key: "dedicated", value: "gpu", effect: opts.taint }] : undefined },
      status: { conditions: [{ type: "Ready", status: opts.ready === false ? "False" : "True" }] },
    });
    const b = pdb({ minAvailable: 1 }, { currentHealthy: 2, desiredHealthy: 1, expectedPods: 2, disruptionsAllowed: 1 });
    const pods = [pod("a", "colima"), pod("b", "colima")];
    expect(drainChecks(b, pods, [], [node("colima")])[0]).toMatchObject({ verdict: "blocked", evictNow: 1, nowhere: true });
    // A cordoned, not ready or tainted other node takes none either.
    const others = [node("colima"), node("n2", { unschedulable: true }), node("n3", { ready: false }), node("n4", { taint: "NoSchedule" })];
    expect(drainChecks(b, pods, [], others)[0]).toMatchObject({ verdict: "blocked", nowhere: true });
    // Unless the pods tolerate its taint.
    const tolerant = pods.map((p) => ({ ...p, spec: { ...p.spec, tolerations: [{ key: "dedicated", operator: "Exists" }] } }));
    expect(drainChecks(b, tolerant, [], others)[0]).toMatchObject({ verdict: "waits", evictNow: 1 });
    // Another node can take them: the drain waits for them there.
    expect(drainChecks(b, pods, [], [node("colima"), node("n2")])[0]).toMatchObject({ verdict: "waits", evictNow: 1 });
    // Without the nodes (a user who may not list them), as before.
    expect(drainChecks(b, pods)[0]).toMatchObject({ verdict: "waits" });
  });

  it("leaves out pods the Eviction API removes without the budget", () => {
    const b = pdb({ minAvailable: 1 }, { currentHealthy: 1, desiredHealthy: 1, expectedPods: 1, disruptionsAllowed: 0 });
    expect(drainChecks(b, [pod("p", "n1", { phase: "Pending" }), pod("q", "n1", { going: true }), pod("done", "n2", { phase: "Succeeded" })])).toEqual([]);
  });

  it("lets a pod that isn't ready go while the budget is healthy, or always with AlwaysAllow", () => {
    const healthy = pdb({ minAvailable: 1 }, { currentHealthy: 1, desiredHealthy: 1, expectedPods: 2, disruptionsAllowed: 0 });
    expect(drainChecks(healthy, [pod("sick", "n2", { ready: false })])[0]).toMatchObject({ verdict: "free", evictNow: 1 });
    const short = pdb({ minAvailable: 2 }, { currentHealthy: 1, desiredHealthy: 2, expectedPods: 2, disruptionsAllowed: 0 });
    expect(drainChecks(short, [pod("sick", "n2", { ready: false })])[0]).toMatchObject({ verdict: "blocked", evictNow: 0 });
    const always = pdb({ minAvailable: 2, unhealthyPodEvictionPolicy: "AlwaysAllow" }, { currentHealthy: 1, desiredHealthy: 2, expectedPods: 2, disruptionsAllowed: 0 });
    expect(drainChecks(always, [pod("sick", "n2", { ready: false })])[0]).toMatchObject({ verdict: "free", evictNow: 1 });
  });

  it("blocks pods another budget covers too, which the API won't evict", () => {
    const b = pdb({ maxUnavailable: 1 }, { currentHealthy: 2, desiredHealthy: 1, expectedPods: 2, disruptionsAllowed: 1 });
    const other: Pdb = { metadata: { name: "all", namespace: "shop" }, spec: { selector: {} }, status: {} };
    const checks = drainChecks(b, [pod("a", "n1"), pod("b", "n2")], [b, other]);
    expect(checks.map((c) => [c.node, c.verdict, c.shared])).toEqual([["n1", "blocked", ["a"]], ["n2", "blocked", ["b"]]]);
  });

  it("lists blocked nodes first", () => {
    const b = pdb({ maxUnavailable: 0 }, { currentHealthy: 1, desiredHealthy: 1, expectedPods: 2, disruptionsAllowed: 0 });
    const checks = drainChecks(b, [pod("a", "a-node", { ready: false }), pod("b", "z-node")]);
    expect(checks.map((c) => [c.node, c.verdict])).toEqual([["z-node", "blocked"], ["a-node", "free"]]);
  });
});
