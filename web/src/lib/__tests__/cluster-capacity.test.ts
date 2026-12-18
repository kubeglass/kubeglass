// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { clusterAllocation, percentOf, podRequests } from "@/lib/cluster-capacity";
import type { KubeNode } from "@/types/cluster";
import type { Pod } from "@/types/workloads";

const node = (cpu: string, memory: string) => ({ metadata: { name: "n" }, status: { allocatable: { cpu, memory } } }) as unknown as KubeNode;
const pod = (phase: string, ...requests: [string, string][]) =>
  ({ metadata: { name: "p" }, spec: { nodeName: "n", containers: requests.map(([cpu, memory]) => ({ name: "c", resources: { requests: { cpu, memory } } })) }, status: { phase } }) as unknown as Pod;

describe("clusterAllocation", () => {
  it("adds up the requests of unfinished pods against every node's allocatable", () => {
    const a = clusterAllocation(
      [pod("Running", ["250m", "128Mi"], ["250m", "128Mi"]), pod("Pending", ["1", "1Gi"]), pod("Succeeded", ["2", "2Gi"]), pod("Failed", ["2", "2Gi"])],
      [node("2", "4Gi"), node("1900m", "4Gi")],
    );
    expect(a?.cpu).toEqual({ requested: 1.5, allocatable: 3.9 });
    expect(a?.memory).toEqual({ requested: 1280 * 2 ** 20, allocatable: 8 * 2 ** 30 });
  });

  it("leaves out pods no node has room for, as kubectl's Allocated resources does", () => {
    const unscheduled = { metadata: { name: "big" }, spec: { containers: [{ name: "c", resources: { requests: { cpu: "64", memory: "1Ti" } } }] }, status: { phase: "Pending" } } as unknown as Pod;
    expect(clusterAllocation([unscheduled, pod("Pending", ["500m", "1Gi"])], [node("4", "8Gi")])?.cpu.requested).toBe(0.5);
  });

  it("counts pods without requests as asking for nothing", () => {
    const a = clusterAllocation([{ metadata: { name: "p" }, spec: { nodeName: "n", containers: [{ name: "c" }] }, status: { phase: "Running" } } as unknown as Pod], [node("4", "8Gi")]);
    expect(a?.cpu.requested).toBe(0);
  });

  it("has nothing to say without nodes", () => {
    expect(clusterAllocation([pod("Running", ["1", "1Gi"])], [])).toBeUndefined();
  });

  it("counts a pod's effective requests: init containers, sidecars and overhead too", () => {
    const withInit = { metadata: { name: "p" }, spec: {
      nodeName: "n",
      containers: [{ name: "app", resources: { requests: { cpu: "100m", memory: "64Mi" } } }],
      initContainers: [{ name: "migrate", resources: { requests: { cpu: "2", memory: "1Gi" } } }],
    }, status: { phase: "Running" } } as unknown as Pod;
    // The one-off init container asks for more than the app, so the pod does.
    expect(clusterAllocation([withInit], [node("4", "8Gi")])?.cpu.requested).toBe(2);
  });

  it("gives a share of allocatable", () => {
    expect(percentOf(1, { requested: 0, allocatable: 4 })).toBe(25);
    expect(percentOf(1, { requested: 0, allocatable: 0 })).toBeUndefined();
  });
});

describe("podRequests", () => {
  const req = (cpu: string, memory = "0") => ({ resources: { requests: { cpu, memory } } });
  it("adds sidecars to the app containers, and counts a one-off init container with the sidecars started before it", () => {
    // kubectl: app 100m + sidecar 200m = 300m; the init after the sidecar runs beside it: 500m + 200m.
    expect(podRequests({ spec: { containers: [{ name: "app", image: "", ...req("100m") }], initContainers: [
      { name: "proxy", restartPolicy: "Always", ...req("200m") },
      { name: "migrate", ...req("500m") },
    ] } }).cpu).toBeCloseTo(0.7);
    // Before the sidecar, the init container runs alone.
    expect(podRequests({ spec: { containers: [{ name: "app", image: "", ...req("100m") }], initContainers: [
      { name: "migrate", ...req("500m") },
      { name: "proxy", restartPolicy: "Always", ...req("200m") },
    ] } }).cpu).toBeCloseTo(0.5);
    // A small init container leaves the sum of the long-running ones.
    expect(podRequests({ spec: { containers: [{ name: "app", image: "", ...req("100m") }], initContainers: [
      { name: "proxy", restartPolicy: "Always", ...req("200m") },
      { name: "wait", ...req("10m") },
    ] } }).cpu).toBeCloseTo(0.3);
  });

  it("puts the pod's overhead on top, and pod-level requests in place of the containers'", () => {
    const spec = { containers: [{ name: "app", image: "", ...req("100m", "64Mi") }], overhead: { cpu: "250m", memory: "120Mi" } };
    expect(podRequests({ spec })).toEqual({ cpu: 0.35, memory: 184 * 2 ** 20 });
    expect(podRequests({ spec: { ...spec, resources: { requests: { cpu: "1" } } } })).toEqual({ cpu: 1.25, memory: 184 * 2 ** 20 });
  });

});
