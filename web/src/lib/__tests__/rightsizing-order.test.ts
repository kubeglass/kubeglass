// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { RightsizingRecommendation } from "@/hooks/operations/useRightsizing";
import { rightsizingOrder } from "@/lib/rightsizing-order";

const MI = 1024 * 1024;
const rec = (podName: string, category: RightsizingRecommendation["category"], cpu = 0, mem = 0): RightsizingRecommendation => ({
  namespace: "shop", podName, containerName: "app", severity: category === "under-provisioned" ? "critical" : "info", category, message: "",
  cpuRequestMillis: 0, cpuLimitMillis: 0, memoryRequestBytes: 0, memoryLimitBytes: 0, cpuUsageCores: 0, memoryUsageBytes: 0,
  ...(cpu && { cpuSavingsMillis: cpu }), ...(mem && { memorySavingsBytes: mem * MI }),
});

describe("rightsizingOrder", () => {
  // CPU to free: 1000m in all; memory: 2000Mi.
  const recs = [
    rec("no-limit", "no-limits"),
    rec("cpu-heavy", "over-provisioned", 800, 0),
    rec("both", "over-provisioned", 200, 400),
    rec("mem-heavy", "over-provisioned", 0, 1600),
    rec("hot", "under-provisioned"),
    rec("bare", "no-requests"),
  ];
  const names = (s: Parameters<typeof rightsizingOrder>[1]) => rightsizingOrder(recs, s).map((r) => r.podName);

  it("puts what needs doing first, then the biggest savings by their share of the total", () => {
    // mem-heavy frees 0.8 of the memory, cpu-heavy 0.8 of the CPU, both 0.2 + 0.2.
    expect(names({ key: "saving", desc: true })).toEqual(["hot", "bare", "cpu-heavy", "mem-heavy", "both", "no-limit"]);
  });

  it("sorts by what a column frees, with the rows that free none of it last", () => {
    expect(names({ key: "cpu", desc: true })).toEqual(["cpu-heavy", "both", "hot", "bare", "mem-heavy", "no-limit"]);
    expect(names({ key: "cpu", desc: false }).slice(0, 2)).toEqual(["both", "cpu-heavy"]);
    expect(names({ key: "memory", desc: true }).slice(0, 2)).toEqual(["mem-heavy", "both"]);
  });

  it("sorts by name", () => {
    expect(names({ key: "container", desc: false })).toEqual(["bare", "both", "cpu-heavy", "hot", "mem-heavy", "no-limit"]);
  });
});
