// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Data shaping for the usage charts on detail pages: what to plot, its scale and its ticks. */
import type { UsageHistory, UsageRange } from "@/hooks/observability/useUsageHistory";
import { formatCores, formatMemory, formatMemoryUsage } from "@/lib/quantity";

export type UsageResource = "cpu" | "memory";

/** One chart's data: a value per step and the reference lines. */
export interface UsageView {
  /** The start of each step, in ms. */
  times: number[];
  stepMs: number;
  values: Array<number | null>;
  /** Requests: a container's or the sum of the pods'. */
  request?: number;
  /** A limit, or a node's allocatable. */
  ceiling?: number;
  /** What the ceiling is. */
  ceilingKind: "limit" | "allocatable";
}

/** "" stands for every container: the pod's total. */
export const ALL_CONTAINERS = "";

const field = (resource: UsageResource) => (resource === "cpu" ? "cpuCores" : "memoryBytes");

/** The chart data for one resource of a history, for a pod's container or its total. */
export function usageView(h: UsageHistory, resource: UsageResource, container = ALL_CONTAINERS): UsageView {
  const c = container ? h.containers?.find((x) => x.name === container) : undefined;
  const line = c ?? h.total;
  const requests = c ? c.requests : h.requests;
  const ceiling = h.kind === "node" ? h.allocatable : c ? c.limits : h.limits;
  return {
    times: h.times.map((s) => s * 1000),
    stepMs: h.stepSeconds * 1000,
    values: line[resource] ?? [],
    request: requests?.[field(resource)],
    ceiling: ceiling?.[field(resource)],
    ceilingKind: h.kind === "node" ? "allocatable" : "limit",
  };
}

export interface UsageStats {
  /** Index and value of the newest point. */
  latest?: { index: number; value: number };
  peak?: { index: number; value: number };
  mean?: number;
  /** How many steps have data. */
  points: number;
}

export function usageStats(values: ReadonlyArray<number | null>): UsageStats {
  let latest: UsageStats["latest"];
  let peak: UsageStats["peak"];
  let sum = 0;
  let points = 0;
  values.forEach((v, index) => {
    if (v == null) return;
    points++;
    sum += v;
    latest = { index, value: v };
    if (!peak || v > peak.value) peak = { index, value: v };
  });
  return { latest, peak, mean: points ? sum / points : undefined, points };
}

const MI = 1024 ** 2;

/**
 * The smallest "nice" top of scale at or above v, whose half is nice too:
 * 1, 2, 3, 4, 5, 6 or 8 times a power of ten for CPU, and 1 or 1.5 times a
 * power of two for memory, so ticks read 128Mi, 192Mi, 1Gi.
 */
export function niceMax(v: number, resource: UsageResource): number {
  if (!(v > 0)) return resource === "cpu" ? 0.01 : 16 * MI;
  if (resource === "memory") {
    let p = 2 ** Math.floor(Math.log2(v));
    for (;;) {
      if (p >= v) return p;
      if (1.5 * p >= v) return 1.5 * p;
      p *= 2;
    }
  }
  const pow = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 3, 4, 5, 6, 8, 10]) {
    // Round away float noise such as 0.30000000000000004.
    const top = Number((m * pow).toPrecision(6));
    if (top >= v * (1 - 1e-9)) return top;
  }
  return 10 * pow;
}

/**
 * The top of the y scale: the data and the request, with some room, and the
 * ceiling when it is near enough not to flatten the line (a node's
 * allocatable always, as how full the node is is the point).
 */
export function yMax(view: UsageView, resource: UsageResource): number {
  let top = Math.max(0, view.request ?? 0, ...view.values.map((v) => v ?? 0));
  if (view.ceiling !== undefined && (view.ceilingKind === "allocatable" || view.ceiling <= 2 * top)) {
    top = Math.max(top, view.ceiling);
  }
  return niceMax(top * 1.05, resource);
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** Clock times to label on the x axis: quarter hours for an hour, hours for six, six hours for a day. */
export function timeTicks(startMs: number, endMs: number, range: UsageRange, widthPx: number): number[] {
  const every = range === "1h" ? 15 * MINUTE : range === "6h" ? (widthPx < 400 ? 2 * HOUR : HOUR) : 6 * HOUR;
  // Tick on local clock times, which differ from UTC by a whole number of quarter hours.
  const offset = new Date(startMs).getTimezoneOffset() * MINUTE;
  const ticks: number[] = [];
  for (let t = Math.ceil((startMs - offset) / every) * every + offset; t <= endMs; t += every) ticks.push(t);
  return ticks;
}

/**
 * SVG paths for a line with gaps where there is no data, the area under
 * it, and the points with no neighbor, which a line can't show.
 */
export function linePaths(
  values: ReadonlyArray<number | null>,
  x: (i: number) => number,
  y: (v: number) => number,
  baseline: number,
): { line: string; area: string; lonely: number[] } {
  let line = "";
  let area = "";
  const lonely: number[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length === 1) lonely.push(run[0]!);
    if (run.length > 1) {
      const pts = run.map((i) => `${x(i).toFixed(1)},${y(values[i]!).toFixed(1)}`);
      line += `M${pts.join("L")}`;
      area += `M${x(run[0]!).toFixed(1)},${baseline.toFixed(1)}L${pts.join("L")}L${x(run[run.length - 1]!).toFixed(1)},${baseline.toFixed(1)}Z`;
    }
    run = [];
  };
  values.forEach((v, i) => {
    if (v == null) flush();
    else run.push(i);
  });
  flush();
  return { line, area, lonely };
}

/** A usage value: CPU as the lists write it (formatCores), memory in whole Mi as kubectl top prints it; a plain 0 for zero. */
export function formatUsage(resource: UsageResource, v: number): string {
  if (v === 0) return "0";
  return resource === "cpu" ? formatCores(v) : formatMemoryUsage(v);
}

/** A tick value: cores from one up without the word, and memory in Gi from 1Gi, to keep the axis narrow (2, 1.5, 1.5Gi). */
export function formatTick(resource: UsageResource, v: number): string {
  if (v === 0) return "0";
  if (resource === "cpu") return v >= 1 ? (Number.isInteger(v) ? String(v) : v.toFixed(1)) : formatCores(v);
  return formatMemory(v);
}
