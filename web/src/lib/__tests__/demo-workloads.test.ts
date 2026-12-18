// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "../demo-data";
import { demoPodResources, demoQuantity } from "../demo-data/helpers";

interface Obj {
  metadata: { name: string; namespace?: string; ownerReferences?: { kind: string; name: string }[] };
  status?: Record<string, unknown> & { conditions?: { type: string; status: string }[] };
}

const list = (path: string) => getDemoResponse<{ data: Obj[] }>(path).data;
const ready = (pod: Obj) => pod.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True") ?? false;

describe("demo workloads", () => {
  const pods = list("/api/v1/pods");
  const owned = (kind: string, w: Obj) => pods.filter((p) => p.metadata.namespace === w.metadata.namespace && p.metadata.ownerReferences?.some((o) => o.kind === kind && o.name === w.metadata.name));

  it("count the DaemonSets' pods as they are: as many scheduled and ready as there are", () => {
    for (const ds of list("/api/v1/daemonsets")) {
      const own = owned("DaemonSet", ds);
      expect(own.length, ds.metadata.name).toBe(ds.status?.desiredNumberScheduled);
      expect(own.filter(ready).length, ds.metadata.name).toBe(ds.status?.numberReady);
    }
  });

  it("count the StatefulSets' ready pods as they are", () => {
    for (const sts of list("/api/v1/statefulsets")) {
      expect(owned("StatefulSet", sts).filter(ready).length, sts.metadata.name).toBe(sts.status?.readyReplicas);
    }
  });
});

// A pod added to the demo left the counts that sum its pods one short.
describe("demo counts of the pods", () => {
  const pods = list("/api/v1/pods");

  it("the health scan counts the pods outside kube-system and kube-public", () => {
    const scan = getDemoResponse<{ data: { resourceCounts: { pods: number } } }>("/api/v1/health-scan").data;
    expect(scan.resourceCounts.pods).toBe(pods.filter((p) => !["kube-system", "kube-public"].includes(p.metadata.namespace ?? "")).length);
  });

  it("staging's quota counts its pods that haven't ended, and what they ask for", () => {
    const quota = getDemoResponse<{ data: Array<Obj & { status: { used: Record<string, string> } }> }>("/api/v1/resourcequotas").data.find((q) => q.metadata.name === "staging-quota")!;
    const live = pods.filter((p) => p.metadata.namespace === "staging" && p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed");
    const sum = (part: "request" | "limit") => live.reduce((a, p) => {
      const r = demoPodResources(p.metadata.name)[part];
      return { cpuMillis: a.cpuMillis + r.cpuMillis, memoryBytes: a.memoryBytes + r.memoryBytes };
    }, { cpuMillis: 0, memoryBytes: 0 });
    const requests = demoQuantity(sum("request"));
    const limits = demoQuantity(sum("limit"));
    expect(quota.status.used).toMatchObject({
      pods: String(live.length),
      "requests.cpu": requests.cpu, "requests.memory": requests.memory,
      "limits.cpu": limits.cpu, "limits.memory": limits.memory,
    });
  });
});
