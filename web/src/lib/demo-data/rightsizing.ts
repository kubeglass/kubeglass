// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Rightsizing recommendations, produced with the same rules as
 * HandleRightsizing in internal/api/rightsizing_handlers.go (default 50%
 * threshold, the same smallest savings) applied to the demo pods, their
 * requests (demoPodResources) and their usage. Every demo pod has one
 * container, so the pod's usage is the container's. The demo's metrics
 * come from Prometheus with a day of history (demoMetricsSource), so each
 * suggestion is based on the pod's last 24 hours, or its age when younger,
 * as the server says when it has history. As there, a workload's pods with
 * the same requests and limits are one recommendation, for the most any of
 * them uses, with savings for all of them.
 */
import { demoPodResources, demoPodRuns, demoPodUsage, envelope } from "./helpers";
import { POD_SPECS } from "./pods";
import { DEMO_PODS } from "./top-resources";

type Severity = "critical" | "warning" | "info";
type Category = "over-provisioned" | "under-provisioned" | "no-requests" | "no-limits";

/** The workload a pod belongs to, as the server's podWorkload names it. */
export interface DemoWorkload {
  apiVersion: string;
  kind: string;
  name: string;
}

interface Recommendation {
  namespace: string;
  podName: string;
  containerName: string;
  owner?: DemoWorkload;
  pods: number;
  podsWithUsage: number;
  severity: Severity;
  category: Category;
  message: string;
  cpuRequestMillis: number;
  cpuLimitMillis: number;
  memoryRequestBytes: number;
  memoryLimitBytes: number;
  cpuUsageCores: number;
  memoryUsageBytes: number;
  suggestedCpuMillis?: number;
  suggestedMemoryBytes?: number;
  cpuSavingsMillis?: number;
  memorySavingsBytes?: number;
  /** Hours of usage history the suggestion is based on. */
  usageHours: number;
}

/** A day of history, or the pod's age in hours to a tenth, as the server rounds it. */
const HISTORY_HOURS = 24;
function historyHours(pod: string): number {
  const minutes = POD_SPECS.find((p) => p.name === pod)?.ageMinutes ?? HISTORY_HOURS * 60;
  return Math.min(HISTORY_HOURS, Math.round(minutes / 6) / 10);
}

const MI = 1024 * 1024;
const GI = 1024 * MI;
const THRESHOLD = 50;
const REQUEST_HEADROOM = 1.3;
const LIMIT_HEADROOM = 1.5;

/** suggestResources in rightsizing_handlers.go: headroom, floors of 10m and 64 Mi, rounded up. */
function suggest(cpuMillis: number, memoryBytes: number, headroom: number): { cpu: number; memory: number } {
  const up = (v: number, step: number) => Math.ceil(v / step) * step;
  const cpu = cpuMillis * headroom;
  const memory = memoryBytes * headroom;
  return {
    cpu: Math.max(10, cpu < 1000 ? up(cpu, 10) : up(cpu, 100)),
    memory: Math.max(64 * MI, memory < GI ? up(memory, MI) : up(memory, 64 * MI)),
  };
}

const bytesShort = (b: number) => (b >= GI ? `${(b / GI).toFixed(1)}Gi` : `${Math.floor(b / MI)}Mi`);

/** minListedCPUSavingsMillis and minListedMemSavingsBytes in rightsizing_handlers.go. */
const MIN_CPU_SAVING = 100;
const MIN_MEMORY_SAVING = 128 * MI;

/** Container name as buildPod in demo-data.ts derives it from the image. */
const containerName = (image: string) => (image.split("/").pop() ?? "").split(":")[0] ?? "";

const overMessage = (resource: string, pct: number, current: string, suggested: string) => `${resource} usage is ${Math.round(pct)}% of the request (${current}); suggest ${suggested}`;

/** A workload's pods with the same settings: the first by name, how many, and the most any of the withUse with usage uses. */
interface Group {
  pod: (typeof DEMO_PODS)[number];
  owner?: DemoWorkload;
  pods: number;
  withUse: number;
  cpuMillis: number;
  memoryBytes: number;
  usageHours: number;
}

/** Rightsizing for the demo pods, whose workloads ownerOf names. */
export function demoRightsizing(ownerOf: (namespace: string, pod: string) => DemoWorkload | undefined) {
  // Completed and failed pods are skipped; Pending pods count but have no usage.
  const pods = DEMO_PODS.filter((p) => p.phase !== "Succeeded");
  const recs: Recommendation[] = [];
  const summary = {
    totalPods: pods.length,
    podsAnalyzed: 0,
    overProvisioned: 0,
    underProvisioned: 0,
    noRequests: 0,
    noLimits: 0,
    totalCpuSavingsMillis: 0,
    totalMemorySavingsBytes: 0,
    historyHours: 0,
    minCpuSavingsMillis: MIN_CPU_SAVING,
    minMemorySavingsBytes: MIN_MEMORY_SAVING,
    smallSavings: 0,
  };

  // newRightsizingKey: the namespace, the workload (or the pod), the container and its settings.
  const groups = new Map<string, Group>();
  for (const pod of pods) {
    const u = demoPodUsage(pod.name, demoPodRuns(pod));
    const known = u.cpuMillis > 0 || u.memoryBytes > 0;
    const usageHours = historyHours(pod.name);
    if (known) {
      summary.podsAnalyzed++;
      summary.historyHours = Math.max(summary.historyHours, usageHours);
    }
    const { request: req, limit: lim } = demoPodResources(pod.name);
    const owner = ownerOf(pod.namespace, pod.name);
    const workload = owner ? `${owner.apiVersion}/${owner.kind}/${owner.name}` : `Pod/${pod.name}`;
    const key = [pod.namespace, workload, containerName(pod.image), req.cpuMillis, lim.cpuMillis, req.memoryBytes, lim.memoryBytes].join("|");
    let g = groups.get(key);
    if (!g) {
      g = { pod, owner, pods: 0, withUse: 0, cpuMillis: 0, memoryBytes: 0, usageHours: 0 };
      groups.set(key, g);
    }
    // A pod without usage yet is one of the workload's pods all the same.
    g.pods++;
    if (pod.name < g.pod.name) g.pod = pod;
    if (!known) continue;
    g.usageHours = g.withUse === 0 ? usageHours : Math.min(g.usageHours, usageHours);
    g.withUse++;
    g.cpuMillis = Math.max(g.cpuMillis, u.cpuMillis);
    g.memoryBytes = Math.max(g.memoryBytes, u.memoryBytes);
  }

  for (const { pod, owner, pods: count, withUse, cpuMillis, memoryBytes, usageHours } of groups.values()) {
    // Every demo pod sets requests and limits, so without usage there is nothing to compare them with.
    if (withUse === 0) continue;
    const u = { cpuMillis, memoryBytes };
    const { request: req, limit: lim } = demoPodResources(pod.name);

    const base = {
      namespace: pod.namespace,
      podName: pod.name,
      containerName: containerName(pod.image),
      ...(owner && { owner }),
      pods: count,
      podsWithUsage: withUse,
      cpuRequestMillis: req.cpuMillis,
      cpuLimitMillis: lim.cpuMillis,
      memoryRequestBytes: req.memoryBytes,
      memoryLimitBytes: lim.memoryBytes,
      cpuUsageCores: u.cpuMillis / 1000,
      memoryUsageBytes: u.memoryBytes,
      usageHours,
    };

    // Over-provisioned: one row with CPU and memory, listed when either saves enough on all the pods.
    const request = suggest(u.cpuMillis, u.memoryBytes, REQUEST_HEADROOM);
    const over: Recommendation = { ...base, severity: "info", category: "over-provisioned", message: "" };
    const parts: string[] = [];
    const cpuPct = (u.cpuMillis / req.cpuMillis) * 100;
    if (cpuPct < THRESHOLD && req.cpuMillis - request.cpu > 0) {
      over.suggestedCpuMillis = request.cpu;
      over.cpuSavingsMillis = (req.cpuMillis - request.cpu) * count;
      parts.push(overMessage("CPU", cpuPct, `${req.cpuMillis}m`, `${request.cpu}m`));
    }
    const memPct = (u.memoryBytes / req.memoryBytes) * 100;
    if (memPct < THRESHOLD && req.memoryBytes - request.memory > 0) {
      over.suggestedMemoryBytes = request.memory;
      over.memorySavingsBytes = (req.memoryBytes - request.memory) * count;
      parts.push(overMessage("Memory", memPct, bytesShort(req.memoryBytes), bytesShort(request.memory)));
    }
    if (parts.length > 0) {
      if ((over.cpuSavingsMillis ?? 0) < MIN_CPU_SAVING && (over.memorySavingsBytes ?? 0) < MIN_MEMORY_SAVING) {
        summary.smallSavings++;
      } else {
        summary.overProvisioned++;
        summary.totalCpuSavingsMillis += over.cpuSavingsMillis ?? 0;
        summary.totalMemorySavingsBytes += over.memorySavingsBytes ?? 0;
        recs.push({ ...over, message: parts.join("; ") });
      }
    }

    // Under-provisioned: use near the limit, CPU and memory in one row.
    const limit = suggest(u.cpuMillis, u.memoryBytes, LIMIT_HEADROOM);
    const under: Recommendation = { ...base, severity: "critical", category: "under-provisioned", message: "" };
    const why: string[] = [];
    if (u.cpuMillis > lim.cpuMillis * 0.9) {
      under.suggestedCpuMillis = limit.cpu;
      why.push("CPU usage at >90% of limit - risk of throttling");
    }
    if (u.memoryBytes > lim.memoryBytes * 0.9) {
      under.suggestedMemoryBytes = limit.memory;
      why.push("Memory usage at >90% of limit - risk of OOMKill");
    }
    if (why.length > 0) {
      summary.underProvisioned++;
      recs.push({ ...under, message: why.join("; ") });
    }
  }

  // As the server: critical first; the over-provisioned by their share of the CPU and memory to save.
  const order: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
  const share = (part: number | undefined, total: number) => (total > 0 ? (part ?? 0) / total : 0);
  const saving = (r: Recommendation) => share(r.cpuSavingsMillis, summary.totalCpuSavingsMillis) + share(r.memorySavingsBytes, summary.totalMemorySavingsBytes);
  recs.sort((a, b) => order[a.severity] - order[b.severity] || saving(b) - saving(a) || a.podName.localeCompare(b.podName));

  return envelope({ recommendations: recs, summary });
}
