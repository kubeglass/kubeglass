// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "@/lib/demo-data";

import { demoMetricsSource } from "../usage-history";

interface Rec {
  namespace: string;
  podName: string;
  containerName: string;
  category: string;
  owner?: { apiVersion: string; kind: string; name: string };
  pods: number;
  cpuRequestMillis: number;
  memoryRequestBytes: number;
  usageHours: number;
}
interface Rightsizing { recommendations: Rec[]; summary: { historyHours?: number } }

const rightsizing = () => getDemoResponse<{ data: Rightsizing }>("/api/v1/rightsizing").data;

describe("demo rightsizing", () => {
  it("bases its suggestions on the day of history the demo's Prometheus has, not one reading", () => {
    const data = rightsizing();
    expect(demoMetricsSource().pods).toBe("prometheus");
    expect(data.summary.historyHours).toBe(demoMetricsSource().historyHours);
    expect(data.recommendations.length).toBeGreaterThan(0);
    for (const r of data.recommendations) expect(r.usageHours).toBeGreaterThan(0);
  });

  // As the server: a workload's pods with the same settings are one
  // recommendation, and a ReplicaSet's pods are their Deployment's.
  it("gives a workload's pods with the same settings one recommendation, named by the workload", () => {
    const recs = rightsizing().recommendations;
    const keys = recs.map((r) => [r.namespace, r.owner ? `${r.owner.kind}/${r.owner.name}` : `Pod/${r.podName}`, r.containerName, r.category, r.cpuRequestMillis, r.memoryRequestBytes].join("|"));
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of recs) {
      expect(r.pods).toBeGreaterThanOrEqual(1);
      if (r.owner?.kind === "Deployment") expect(r.podName.startsWith(`${r.owner.name}-`)).toBe(true);
      expect(r.owner?.kind).not.toBe("ReplicaSet");
    }
    expect(recs.some((r) => r.owner?.kind === "Deployment")).toBe(true);
  });
});
