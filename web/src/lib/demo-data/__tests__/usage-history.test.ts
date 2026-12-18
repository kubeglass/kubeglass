// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { DEMO_NODE_ALLOCATABLE, DEMO_NODE_USAGE } from "../helpers";
import { demoPodMetrics } from "../top-resources";
import { demoUsageHistory } from "../usage-history";

interface History { pods?: number; state: string; total: { cpu: number[]; memory: number[] } }
const history = (kind: string, namespace: string, name: string, range = "1h") => demoUsageHistory(new URLSearchParams({ kind, namespace, name, range })) as History;

describe("demoUsageHistory", () => {
  it("sums a workload's own pods, not those of workloads whose names start the same", () => {
    // cert-manager-webhook and cert-manager-cainjector run beside cert-manager.
    expect(history("deployment", "cert-manager", "cert-manager").pods).toBe(1);
    expect(history("deployment", "cert-manager", "cert-manager-webhook").pods).toBe(1);
    expect(history("deployment", "production", "api-gateway").pods).toBe(3);
    expect(history("statefulset", "production", "postgres-primary").pods).toBe(1);
  });

  // The node page's Health card reads the top view's percent; its Usage card the series' last point.
  it.each(["1h", "6h", "24h"])("ends a node's %s series at the usage the Health card and the top views show", (range) => {
    for (const [node, use] of Object.entries(DEMO_NODE_USAGE)) {
      const { total } = history("node", "", node, range);
      const alloc = DEMO_NODE_ALLOCATABLE[node]!;
      expect((total.cpu.at(-1)! * 1000 * 100) / alloc.cpuMillis, node).toBeCloseTo(use.cpuPercent, 6);
      expect((total.memory.at(-1)! * 100) / alloc.memoryBytes, node).toBeCloseTo(use.memoryPercent, 6);
    }
  });

  it("ends a pod's series at the usage its Containers card and the pod list show", () => {
    for (const pod of demoPodMetrics()) {
      const { total } = history("pod", pod.namespace, pod.podName);
      expect(total.cpu.at(-1), pod.podName).toBeCloseTo(pod.cpuCores, 6);
      expect(total.memory.at(-1)! / pod.memoryBytes, pod.podName).toBeCloseTo(1, 6);
    }
  });
});
