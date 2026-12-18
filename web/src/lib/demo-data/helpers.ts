// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Demo data helpers: UIDs, timestamps, envelopes. */

let _uidCounter = 1_000;
/** Generate a unique UID string for demo resources. */
export function uid(): string {
  _uidCounter += 1;
  const hex = (n: number) => Math.floor(n).toString(16).padStart(8, "0");
  return `${hex(_uidCounter)}-abcd-4def-8abc-${hex(Date.now() % 1e12)}`;
}

/**
 * When the demo cluster's clock starts. Objects are built when first asked
 * for, so counting from each build's own now would make a pod built first
 * look older than its Deployment built a minute later.
 */
export const DEMO_EPOCH = Date.now();

/**
 * The demo cluster's Kubernetes version: 1.36.6, out in October 2026. The
 * newest minor is 1.38, so it is two behind, as clusters often are, and a
 * couple of patches behind too.
 */
export const DEMO_KUBERNETES_VERSION = "v1.36.6";

/** Return an ISO timestamp for `minutes` before the demo started. */
export function ago(minutes: number): string {
  return new Date(DEMO_EPOCH - minutes * 60_000).toISOString();
}

/** Wrap data in the standard API envelope shape. */
export function envelope<T>(data: T) {
  return { data, meta: {} };
}

/**
 * Node usage for the current demo cluster (shopkube-prod-us-east-1), as a
 * percentage of node allocatable. Metrics, heatmap and top views read these
 * so the numbers agree from page to page.
 */
export const DEMO_NODE_USAGE: Readonly<Record<string, { cpuPercent: number; memoryPercent: number }>> = {
  "node-1.us-east-1a": { cpuPercent: 38, memoryPercent: 46 },
  "node-2.us-east-1b": { cpuPercent: 31, memoryPercent: 41 },
  "node-3.us-east-1c": { cpuPercent: 22, memoryPercent: 27 },
};

/** Allocatable CPU (millicores) and memory (bytes) of the demo nodes. */
export const DEMO_NODE_ALLOCATABLE: Readonly<Record<string, { cpuMillis: number; memoryBytes: number; pods: number }>> = {
  "node-1.us-east-1a": { cpuMillis: 3920, memoryBytes: 15924736 * 1024, pods: 110 },
  "node-2.us-east-1b": { cpuMillis: 3920, memoryBytes: 15924736 * 1024, pods: 110 },
  "node-3.us-east-1c": { cpuMillis: 7900, memoryBytes: 32234496 * 1024, pods: 110 },
};

/** What a demo pod's one container requests and is limited to, unless DEMO_POD_RESOURCES says otherwise. */
export const DEMO_POD_REQUEST = { cpuMillis: 100, memoryBytes: 128 * 1024 * 1024 } as const;
export const DEMO_POD_LIMIT = { cpuMillis: 500, memoryBytes: 512 * 1024 * 1024 } as const;

const MI = 1024 * 1024;

type Amount = { cpuMillis: number; memoryBytes: number };

/**
 * Pods sized by hand, larger than the default, as teams size services they
 * expect to grow: [pod name prefix, request, limit] in millicores and MiB.
 * Several ask for several times what they use, so Rightsizing has savings
 * worth making; the rest keep the default, which leaves little to save.
 */
const DEMO_POD_RESOURCES: ReadonlyArray<readonly [string, readonly [number, number], readonly [number, number]]> = [
  ["argocd-application-controller-", [1000, 1024], [2000, 2048]],
  ["postgres-primary-", [500, 1024], [1000, 2048]],
  ["api-gateway-canary-", [100, 128], [500, 512]],
  ["api-gateway-", [500, 512], [1000, 1024]],
  ["order-processor-", [500, 1024], [1000, 2048]],
  ["search-api-", [250, 1024], [500, 2048]],
];

/** The request and limit of a demo pod's container (buildPod, node allocation, usage and rightsizing all read this). */
export function demoPodResources(name: string): { request: Amount; limit: Amount } {
  const hit = DEMO_POD_RESOURCES.find(([prefix]) => name.startsWith(prefix));
  if (!hit) return { request: DEMO_POD_REQUEST, limit: DEMO_POD_LIMIT };
  const [, [reqCpu, reqMem], [limCpu, limMem]] = hit;
  return { request: { cpuMillis: reqCpu, memoryBytes: reqMem * MI }, limit: { cpuMillis: limCpu, memoryBytes: limMem * MI } };
}

/** "500m", "1" or "1Gi", "512Mi": an amount as a manifest writes it. */
export function demoQuantity(a: Amount): { cpu: string; memory: string } {
  const mi = a.memoryBytes / MI;
  return { cpu: a.cpuMillis % 1000 === 0 ? String(a.cpuMillis / 1000) : `${a.cpuMillis}m`, memory: mi % 1024 === 0 ? `${mi / 1024}Gi` : `${mi}Mi` };
}
const POD_USAGE_OVERRIDES: ReadonlyArray<readonly [string, number, number]> = [
  // [pod name prefix, CPU millicores, memory MiB]
  ["notification-svc-", 4, 38],
  ["postgres-primary-", 182, 412],
  ["prometheus-server-", 214, 486],
  ["redis-master-", 24, 92],
  ["argocd-application-controller-", 118, 296],
  ["api-gateway-canary-", 41, 118],
  ["api-gateway-", 86, 164],
  ["order-processor-", 72, 148],
  ["payment-service-", 38, 121],
  ["search-api-", 64, 172],
];

/**
 * Deterministic CPU and memory usage for a running demo pod. Returns zero
 * usage for pods that are not running.
 */
/** A demo pod whose container runs: in Running and not waiting (crash-looping), as metrics-server has usage only for those. */
export function demoPodRuns(pod: { phase: string; waitingReason?: string }): boolean {
  return pod.phase === "Running" && !pod.waitingReason;
}

export function demoPodUsage(name: string, running = true): { cpuMillis: number; memoryBytes: number } {
  if (!running) return { cpuMillis: 0, memoryBytes: 0 };
  const hit = POD_USAGE_OVERRIDES.find(([prefix]) => name.startsWith(prefix));
  if (hit) return { cpuMillis: hit[1], memoryBytes: hit[2] * MI };
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return { cpuMillis: 6 + (h % 55), memoryBytes: (36 + ((h >>> 8) % 80)) * MI };
}
