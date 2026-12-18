// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - usage over time (GET /api/v1/metrics/history) and the metrics
 * source (GET /api/v1/metrics/source). The series end at the usage the pod
 * list, a node's Health card and the top views show, so the pages agree.
 */
import { DEMO_NODE_ALLOCATABLE, DEMO_NODE_USAGE, demoPodResources, demoPodRuns, demoPodUsage, envelope } from "./helpers";
import { POD_SPECS } from "./pods";

const RANGES: Record<string, { points: number; step: number }> = {
  "1h": { points: 60, step: 60 },
  "6h": { points: 360, step: 60 },
  "24h": { points: 288, step: 300 },
};

/** A repeatable wobble in [-1, 1] for step i of a series seeded by seed. */
function noise(seed: number, i: number): number {
  const x = Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

function seedOf(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 1000;
}

/** A day-shaped series that ends at base, now: busier in the afternoon, with some jitter. */
function series(base: number, seed: number, times: number[], swing: number, jitter: number): number[] {
  const shape = (t: number, i: number) => {
    const hour = (t / 3600 + seed / 100) % 24;
    return swing * Math.sin(((hour - 8) / 24) * 2 * Math.PI) + jitter * noise(seed, i);
  };
  const last = times.length - 1;
  const now = last >= 0 ? shape(times[last]!, last) : 0;
  return times.map((t, i) => Math.max(0, base * (1 + shape(t, i) - now)));
}

const containerName = (image: string) => (image.split("/").pop() ?? "").split(":")[0] ?? "";

const cores = (millis: number) => millis / 1000;

function podLine(pod: (typeof POD_SPECS)[number], times: number[]) {
  const u = demoPodUsage(pod.name, demoPodRuns(pod));
  const seed = seedOf(pod.name);
  return {
    cpu: series(cores(u.cpuMillis), seed, times, 0.3, 0.12),
    memory: series(u.memoryBytes, seed + 7, times, 0.04, 0.01),
  };
}

function sum(lines: Array<{ cpu: number[]; memory: number[] }>, n: number) {
  const out = { cpu: new Array<number>(n).fill(0), memory: new Array<number>(n).fill(0) };
  for (const l of lines) {
    for (let i = 0; i < n; i++) {
      out.cpu[i]! += l.cpu[i]!;
      out.memory[i]! += l.memory[i]!;
    }
  }
  return out;
}

/**
 * Whether the workload's pods include the pod, by the names Kubernetes gives
 * them: a Deployment's are name-<template hash>-<suffix>, a StatefulSet's
 * name-<ordinal>, a DaemonSet's name-<suffix>. A prefix alone isn't enough:
 * cert-manager's pods aren't cert-manager-webhook's.
 */
function ownedBy(kind: string, name: string, pod: string): boolean {
  if (kind === "pod") return pod === name;
  if (!pod.startsWith(`${name}-`)) return false;
  const rest = pod.slice(name.length + 1).split("-");
  if (kind === "deployment") return rest.length === 2;
  if (kind === "statefulset") return rest.length === 1 && /^\d+$/.test(rest[0]!);
  return rest.length === 1;
}

/** Requests or limits added up, in cores and bytes. */
function sumOf(amounts: { cpuMillis: number; memoryBytes: number }[]) {
  return { cpuCores: cores(amounts.reduce((a, r) => a + r.cpuMillis, 0)), memoryBytes: amounts.reduce((a, r) => a + r.memoryBytes, 0) };
}

/** GET /api/v1/metrics/history?kind=&namespace=&name=&range= */
export function demoUsageHistory(q: URLSearchParams) {
  const kind = q.get("kind") ?? "pod";
  const name = q.get("name") ?? "";
  const namespace = q.get("namespace") ?? "";
  const range = RANGES[q.get("range") ?? "1h"] ? (q.get("range") ?? "1h") : "1h";
  const { points, step } = RANGES[range]!;
  const now = Math.floor(Date.now() / 1000 / step) * step;
  const times = Array.from({ length: points }, (_, i) => now - (points - 1 - i) * step);
  const base = { kind, namespace: namespace || undefined, name, range, stepSeconds: step, times, source: "prometheus" as const };
  const empty = { cpu: times.map(() => null), memory: times.map(() => null) };

  if (kind === "node") {
    const alloc = DEMO_NODE_ALLOCATABLE[name] ?? DEMO_NODE_ALLOCATABLE["node-1.us-east-1a"]!;
    const use = DEMO_NODE_USAGE[name] ?? DEMO_NODE_USAGE["node-1.us-east-1a"]!;
    const seed = seedOf(name);
    const onNode = POD_SPECS.filter((p) => p.node === name && p.phase !== "Succeeded" && p.phase !== "Failed");
    return {
      ...base,
      source: "metrics-server" as const,
      state: "ok",
      total: {
        cpu: series((cores(alloc.cpuMillis) * use.cpuPercent) / 100, seed, times, 0.25, 0.06),
        memory: series((alloc.memoryBytes * use.memoryPercent) / 100, seed + 3, times, 0.05, 0.01),
      },
      requests: sumOf(onNode.map((p) => demoPodResources(p.name).request)),
      limits: {},
      allocatable: { cpuCores: cores(alloc.cpuMillis), memoryBytes: alloc.memoryBytes },
    };
  }

  const owned = POD_SPECS.filter((p) => p.namespace === namespace && ownedBy(kind, name, p.name));
  const running = owned.filter((p) => p.phase === "Running");
  if (running.length === 0) {
    return { ...base, state: "not-running", total: empty, requests: {}, limits: {}, ...(kind === "pod" ? { containers: [] } : { pods: 0 }) };
  }
  const lines = running.map((p) => podLine(p, times));
  const total = sum(lines, points);
  const requests = sumOf(running.map((p) => demoPodResources(p.name).request));
  const limits = sumOf(running.map((p) => demoPodResources(p.name).limit));
  if (kind === "pod") {
    const pod = running[0]!;
    return {
      ...base,
      state: "ok",
      total,
      containers: [{ name: containerName(pod.image), ...lines[0]!, requests, limits }],
      requests,
      limits,
    };
  }
  return { ...base, state: "ok", total, requests, limits, pods: running.length };
}

/** GET /api/v1/metrics/source */
export function demoMetricsSource() {
  return {
    pods: "prometheus",
    nodes: "metrics-server",
    metricsServer: true,
    prometheus: { location: "monitoring/prometheus-server", nodeMetrics: false, containerMetrics: true },
    historyHours: 24,
    historySince: new Date(Date.now() - 26 * 3600_000).toISOString(),
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/metrics/source", () => envelope(demoMetricsSource())],
];
