// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Top resource consumers (pods & nodes), plus the pod table the
 * cost, rightsizing, image and metrics demo routes are worked out from.
 */
import {
  DEMO_NODE_USAGE,
  demoPodResources,
  demoPodRuns,
  demoPodUsage,
  envelope,
} from "./helpers";
import { POD_SPECS } from "./pods";

interface DemoPodRow {
  name: string;
  namespace: string;
  /** Node the pod is scheduled on. */
  node: string;
  image: string;
  phase: "Running" | "Pending" | "Succeeded";
  /** Its container waits (CrashLoopBackOff): it runs nothing. */
  waitingReason?: string;
}

/** The pods of the current demo cluster, projected from POD_SPECS. */
export const DEMO_PODS: readonly DemoPodRow[] = POD_SPECS.map((p) => ({
  name: p.name,
  namespace: p.namespace,
  node: p.node,
  image: p.image,
  phase: p.phase === "Failed" ? "Succeeded" : p.phase,
  waitingReason: p.waitingReason,
}));

interface DemoPodMetrics {
  namespace: string;
  podName: string;
  cpuCores: number;
  cpuUsagePercent: number;
  memoryBytes: number;
  memoryUsagePercent: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Per-pod usage the way metrics-server reports it: only running pods have
 * metrics, and the percentages are relative to the pod's requests.
 */
export function demoPodMetrics(namespace?: string): DemoPodMetrics[] {
  return DEMO_PODS
    .filter((p) => demoPodRuns(p) && (!namespace || p.namespace === namespace))
    .map((p) => {
      const u = demoPodUsage(p.name, true);
      const { request } = demoPodResources(p.name);
      return {
        namespace: p.namespace,
        podName: p.name,
        cpuCores: u.cpuMillis / 1000,
        cpuUsagePercent: round1((u.cpuMillis / request.cpuMillis) * 100),
        memoryBytes: u.memoryBytes,
        memoryUsagePercent: round1((u.memoryBytes / request.memoryBytes) * 100),
      };
    });
}

function demoTopPods() {
  // The server sorts by CPU, highest first, by default.
  return demoPodMetrics().sort((a, b) => b.cpuCores - a.cpuCores);
}

function demoTopNodes() {
  // metrics-server has no filesystem metrics, so the server always reports
  // diskUsagePercent as 0.
  return Object.entries(DEMO_NODE_USAGE)
    .map(([nodeName, u]) => ({
      nodeName,
      cpuUsagePercent: u.cpuPercent,
      memoryUsagePercent: u.memoryPercent,
      diskUsagePercent: 0,
    }))
    .sort((a, b) => b.cpuUsagePercent - a.cpuUsagePercent);
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/top/pods", () => envelope(demoTopPods())],
  ["/api/v1/top/nodes", () => envelope(demoTopNodes())],
];
