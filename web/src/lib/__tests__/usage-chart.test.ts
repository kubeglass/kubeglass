// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { UsageHistory } from "@/hooks/observability/useUsageHistory";
import {
  formatTick,
  formatUsage,
  linePaths,
  niceMax,
  timeTicks,
  usageStats,
  usageView,
  yMax,
} from "@/lib/usage-chart";

const MI = 1024 ** 2;
const GI = 1024 * MI;

const podHistory: UsageHistory = {
  kind: "pod",
  namespace: "shop",
  name: "web-1",
  range: "1h",
  stepSeconds: 60,
  times: [1_000_000, 1_000_060, 1_000_120],
  source: "metrics-server",
  state: "ok",
  total: { cpu: [0.05, null, 0.07], memory: [120 * MI, null, 130 * MI] },
  containers: [
    { name: "app", cpu: [0.04, null, 0.06], memory: [100 * MI, null, 110 * MI], requests: { cpuCores: 0.1, memoryBytes: 128 * MI }, limits: { cpuCores: 0.5 } },
    { name: "proxy", cpu: [0.01, null, 0.01], memory: [20 * MI, null, 20 * MI], requests: { cpuCores: 0.05 }, limits: {} },
  ],
  requests: { cpuCores: 0.15, memoryBytes: 128 * MI },
  limits: {},
};

describe("usageView", () => {
  it("shows the pod's total against the summed requests", () => {
    const v = usageView(podHistory, "cpu");
    expect(v.times).toEqual([1_000_000_000, 1_000_060_000, 1_000_120_000]);
    expect(v.stepMs).toBe(60_000);
    expect(v.values).toEqual([0.05, null, 0.07]);
    expect(v.request).toBe(0.15);
    expect(v.ceiling).toBeUndefined();
    expect(v.ceilingKind).toBe("limit");
  });

  it("shows one container against its own request and limit", () => {
    const v = usageView(podHistory, "cpu", "app");
    expect(v.values).toEqual([0.04, null, 0.06]);
    expect(v.request).toBe(0.1);
    expect(v.ceiling).toBe(0.5);
    expect(usageView(podHistory, "memory", "proxy").request).toBeUndefined();
  });

  it("falls back to the total for a container it doesn't know", () => {
    expect(usageView(podHistory, "cpu", "gone").values).toEqual([0.05, null, 0.07]);
  });

  it("puts a node against its allocatable", () => {
    const node: UsageHistory = {
      ...podHistory, kind: "node", containers: undefined, namespace: undefined,
      requests: { cpuCores: 0.75 }, limits: {}, allocatable: { cpuCores: 4, memoryBytes: 8 * GI },
    };
    const v = usageView(node, "memory");
    expect(v.ceiling).toBe(8 * GI);
    expect(v.ceilingKind).toBe("allocatable");
    expect(usageView(node, "cpu").request).toBe(0.75);
  });
});

describe("usageStats", () => {
  it("finds the latest point, the peak and the mean, skipping gaps", () => {
    expect(usageStats([0.2, null, 0.5, 0.3, null])).toEqual({
      latest: { index: 3, value: 0.3 },
      peak: { index: 2, value: 0.5 },
      mean: (0.2 + 0.5 + 0.3) / 3,
      points: 3,
    });
    expect(usageStats([null, null])).toEqual({ latest: undefined, peak: undefined, mean: undefined, points: 0 });
  });
});

describe("scales", () => {
  it("rounds CPU up to a top whose half is clean", () => {
    expect(niceMax(0.048, "cpu")).toBe(0.05);
    expect(niceMax(0.071, "cpu")).toBe(0.08);
    expect(niceMax(0.29, "cpu")).toBe(0.3);
    expect(niceMax(1.2, "cpu")).toBe(2);
    expect(niceMax(8.5, "cpu")).toBe(10);
    expect(niceMax(0, "cpu")).toBe(0.01);
  });

  it("rounds memory up to a power of two or one and a half times one", () => {
    expect(niceMax(100 * MI, "memory")).toBe(128 * MI);
    expect(niceMax(130 * MI, "memory")).toBe(192 * MI);
    expect(niceMax(200 * MI, "memory")).toBe(256 * MI);
    expect(niceMax(3 * GI, "memory")).toBe(3 * GI);
    expect(niceMax(0, "memory")).toBe(16 * MI);
  });

  it("includes the request, and a limit only when it doesn't flatten the line", () => {
    const base = { times: [0, 1], stepMs: 60_000, ceilingKind: "limit" as const };
    expect(yMax({ ...base, values: [0.02, 0.03], request: 0.1 }, "cpu")).toBe(0.2);
    expect(yMax({ ...base, values: [0.04, 0.05], request: 0.05, ceiling: 0.08 }, "cpu")).toBe(0.1);
    // A limit forty times the usage stays off the chart.
    expect(yMax({ ...base, values: [0.04, 0.05], ceiling: 2 }, "cpu")).toBe(0.06);
    // A node's allocatable is always on it.
    expect(yMax({ ...base, ceilingKind: "allocatable", values: [0.3], ceiling: 4 }, "cpu")).toBe(5);
  });
});

describe("timeTicks", () => {
  // Local midnight, so the expectations hold in any time zone.
  const midnight = new Date(2026, 9, 6, 0, 0, 0).getTime();
  const HOUR = 3_600_000;

  it("ticks quarter hours over an hour", () => {
    const ticks = timeTicks(midnight + 5 * 60_000, midnight + 65 * 60_000, "1h", 600);
    expect(ticks.map((t) => new Date(t).getMinutes())).toEqual([15, 30, 45, 0]);
  });

  it("ticks hours over six, every other hour when narrow", () => {
    expect(timeTicks(midnight + 1, midnight + 6 * HOUR, "6h", 600)).toHaveLength(6);
    expect(timeTicks(midnight + 1, midnight + 6 * HOUR, "6h", 300).map((t) => new Date(t).getHours())).toEqual([2, 4, 6]);
  });

  it("ticks every six hours over a day", () => {
    expect(timeTicks(midnight - 1, midnight + 24 * HOUR - 1, "24h", 600).map((t) => new Date(t).getHours())).toEqual([0, 6, 12, 18]);
  });
});

describe("linePaths", () => {
  it("breaks the line at gaps and returns points with no neighbor", () => {
    const { line, area, lonely } = linePaths([1, 2, null, 3, null, 4, 5], (i) => i * 10, (v) => 100 - v, 100);
    expect(line).toBe("M0.0,99.0L10.0,98.0M50.0,96.0L60.0,95.0");
    expect(area).toBe("M0.0,100.0L0.0,99.0L10.0,98.0L10.0,100.0ZM50.0,100.0L50.0,96.0L60.0,95.0L60.0,100.0Z");
    expect(lonely).toEqual([3]);
  });
});

describe("formatting", () => {
  it("prints CPU with its unit and memory as Kubernetes writes it", () => {
    expect(formatUsage("cpu", 0.048)).toBe("48m");
    expect(formatUsage("cpu", 1.5)).toBe("1.5 cores");
    expect(formatUsage("memory", 130 * MI)).toBe("130Mi");
    expect(formatUsage("cpu", 0)).toBe("0");
  });

  it("prints whole Gi ticks without decimals", () => {
    expect(formatTick("memory", 2 * GI)).toBe("2Gi");
    expect(formatTick("memory", 1.5 * GI)).toBe("1.5Gi");
    expect(formatTick("memory", 192 * MI)).toBe("192Mi");
    expect(formatTick("cpu", 0.15)).toBe("150m");
    expect(formatTick("cpu", 2)).toBe("2");
    expect(formatTick("cpu", 2.5)).toBe("2.5");
  });

  it("keeps a tenth of a millicore under 10m, so small scales don't read 0m and 1m", () => {
    const max = niceMax(0.0007 * 1.05, "cpu");
    expect([max / 2, max].map((v) => formatTick("cpu", v))).toEqual(["0.4m", "0.8m"]);
    expect(formatTick("cpu", 0.0015)).toBe("1.5m");
    expect(formatUsage("cpu", 0.00025)).toBe("0.25m");
    expect(formatUsage("cpu", 0.012)).toBe("12m");
  });
});
