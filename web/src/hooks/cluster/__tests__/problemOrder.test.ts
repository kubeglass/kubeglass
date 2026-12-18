// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { type AlertRow, mergeProblems, type ProblemRow, withAlerts } from "@/hooks/cluster/useProblems";

const row = (kind: string, name: string, since: string, extra: Partial<ProblemRow> = {}): ProblemRow => ({
  group: "", version: "v1", resource: kind === "Node" ? "nodes" : "pods", kind, name, uid: name, count: 1,
  namespace: kind === "Node" ? undefined : "shop",
  summary: { tone: "error", state: kind === "Node" ? "NotReady" : "Pending", problem: kind === "Node" ? "NodeNotReady" : "Unschedulable", since },
  ...extra,
});

// The server puts a NotReady node above the rows it explains, though it has
// been down longer than they have had their problem (raiseNodes). Sorting
// the rows again, newest first, put it back under them.
describe("problem order", () => {
  const node = row("Node", "edge-1", "2026-10-08T10:00:00Z");
  const pod = row("Pod", "web-1", "2026-10-15T10:00:00Z", { nodeNotReady: "edge-1" });
  const other = row("Pod", "api-1", "2026-10-14T10:00:00Z");

  it("keeps a NotReady node above the rows it explains, with alerts", () => {
    const alert: AlertRow = { name: "Watchdog", tone: "warn", severity: "warning", since: "2026-10-15T11:00:00Z", labels: {} };
    const names = withAlerts([pod, node, other], [alert]).map((r) => (r.problem ? r.problem.name : r.alert.name));
    expect(names).toEqual(["edge-1", "web-1", "api-1", "Watchdog"]);
  });

  it("keeps it there when several clusters' rows meet, and only above its own cluster's rows", () => {
    const merged = mergeProblems([
      [{ ...pod, cluster: "a" }, { ...node, cluster: "a" }],
      // Another cluster's row naming a node of that name doesn't count.
      [{ ...pod, name: "web-b", uid: "web-b", cluster: "b", summary: { ...pod.summary, since: "2026-10-15T12:00:00Z" } }, { ...other, cluster: "b" }],
    ]).map((p) => `${p.cluster}/${p.name}`);
    expect(merged).toEqual(["b/web-b", "a/edge-1", "a/web-1", "b/api-1"]);
  });
});
