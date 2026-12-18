// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * `kubectl get pods`, `deployments` and `nodes` in the demo shell, printed
 * from the demo cluster's objects in kubectl's own layout, so the terminal
 * lists the same pods as the pod list beside it, and `kubectl version` with
 * the cluster's own version.
 */

import { type PodLike, podStatus as podCounts } from "@/lib/pod-status";

/** Reads a demo API path, as getDemoResponse does. */
export type DemoGet = (path: string) => unknown;

interface Meta { name: string; namespace?: string; creationTimestamp?: string; labels?: Record<string, string>; deletionTimestamp?: string }
interface ContainerStatus {
  ready?: boolean;
  restartCount?: number;
  state?: { waiting?: { reason?: string }; terminated?: { reason?: string } };
  lastState?: { terminated?: { finishedAt?: string } };
}
interface Pod {
  metadata: Meta;
  spec?: { nodeName?: string; containers?: unknown[] };
  status?: { phase?: string; podIP?: string; containerStatuses?: ContainerStatus[] };
}
interface Deployment {
  metadata: Meta;
  spec?: { replicas?: number; selector?: { matchLabels?: Record<string, string> }; template?: { spec?: { containers?: { name: string; image: string }[] } } };
  status?: { readyReplicas?: number; updatedReplicas?: number; availableReplicas?: number };
}
interface Node {
  metadata: Meta;
  spec?: { unschedulable?: boolean };
  status?: {
    conditions?: { type: string; status: string }[];
    nodeInfo?: { kubeletVersion?: string; osImage?: string; kernelVersion?: string; containerRuntimeVersion?: string };
    addresses?: { type: string; address: string }[];
  };
}

/** kubectl's ages (duration.HumanDuration in k8s.io/apimachinery). */
export function humanDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < -1) return "<invalid>";
  if (seconds < 0) return "0s";
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return seconds % 60 ? `${minutes}m${seconds % 60}s` : `${minutes}m`;
  if (minutes < 180) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 8) return minutes % 60 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (hours < 24 * 8) return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
  if (hours < 24 * 365 * 2) return `${days}d`;
  const years = Math.floor(days / 365);
  if (hours < 24 * 365 * 8) return days % 365 ? `${years}y${days % 365}d` : `${years}y`;
  return `${years}y`;
}

function since(timestamp: string | undefined, now: number): string {
  return timestamp ? humanDuration(now - Date.parse(timestamp)) : "<unknown>";
}

/**
 * Columns as kubectl's tabwriter lays them out: each at least 10 wide and
 * 3 wider than its longest cell, the last one unpadded.
 */
export function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(10, ...rows.map((r) => (r[i] ?? "").length + 3)));
  return rows.map((r) => r.map((cell, i) => (i < r.length - 1 ? cell.padEnd(widths[i]!) : cell)).join(""));
}

function podRow(pod: Pod, now: number, wide: boolean): string[] {
  const statuses = pod.status?.containerStatuses ?? [];
  // READY and RESTARTS count native sidecars too, as kubectl does since 1.29.
  // STATUS too, as kubectl's printPod works it out.
  const { reason, ready, total, restarts } = podCounts(pod as PodLike, now);
  const last = statuses.map((c) => c.lastState?.terminated?.finishedAt).filter(Boolean).sort().pop();
  const row = [
    pod.metadata.name,
    `${ready}/${total}`,
    reason,
    last && restarts ? `${restarts} (${since(last, now)} ago)` : String(restarts),
    since(pod.metadata.creationTimestamp, now),
  ];
  if (wide) row.push(pod.status?.podIP ?? "<none>", pod.spec?.nodeName ?? "<none>", "<none>", "<none>");
  return row;
}

function deploymentRow(d: Deployment, now: number, wide: boolean): string[] {
  const row = [
    d.metadata.name,
    `${d.status?.readyReplicas ?? 0}/${d.spec?.replicas ?? 0}`,
    String(d.status?.updatedReplicas ?? 0),
    String(d.status?.availableReplicas ?? 0),
    since(d.metadata.creationTimestamp, now),
  ];
  if (wide) {
    const containers = d.spec?.template?.spec?.containers ?? [];
    const selector = Object.entries(d.spec?.selector?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`).join(",");
    row.push(containers.map((c) => c.name).join(","), containers.map((c) => c.image).join(","), selector || "<none>");
  }
  return row;
}

function nodeRow(n: Node, now: number, wide: boolean): string[] {
  const ready = n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True";
  const roles = Object.keys(n.metadata.labels ?? {})
    .filter((k) => k.startsWith("node-role.kubernetes.io/"))
    .map((k) => k.slice("node-role.kubernetes.io/".length))
    .join(",");
  const info = n.status?.nodeInfo;
  const row = [
    n.metadata.name,
    (ready ? "Ready" : "NotReady") + (n.spec?.unschedulable ? ",SchedulingDisabled" : ""),
    roles || "<none>",
    since(n.metadata.creationTimestamp, now),
    info?.kubeletVersion ?? "",
  ];
  if (wide) {
    const address = (type: string) => n.status?.addresses?.find((a) => a.type === type)?.address ?? "<none>";
    row.push(address("InternalIP"), address("ExternalIP"), info?.osImage ?? "", info?.kernelVersion ?? "", info?.containerRuntimeVersion ?? "");
  }
  return row;
}

const KINDS = {
  pods: { path: "/api/v1/pods", namespaced: true, header: ["NAME", "READY", "STATUS", "RESTARTS", "AGE"], wide: ["IP", "NODE", "NOMINATED NODE", "READINESS GATES"], row: podRow },
  deployments: { path: "/api/v1/deployments", namespaced: true, header: ["NAME", "READY", "UP-TO-DATE", "AVAILABLE", "AGE"], wide: ["CONTAINERS", "IMAGES", "SELECTOR"], row: deploymentRow },
  nodes: { path: "/api/v1/nodes", namespaced: false, header: ["NAME", "STATUS", "ROLES", "AGE", "VERSION"], wide: ["INTERNAL-IP", "EXTERNAL-IP", "OS-IMAGE", "KERNEL-VERSION", "CONTAINER-RUNTIME"], row: nodeRow },
} as const;

/** What -o name prints before each name. */
const KIND_NAMES = { pods: "pod", deployments: "deployment.apps", nodes: "node" } as const;

const RESOURCES: Record<string, keyof typeof KINDS> = {
  pods: "pods", pod: "pods", po: "pods",
  deployments: "deployments", deployment: "deployments", deploy: "deployments",
  nodes: "nodes", node: "nodes", no: "nodes",
};

/**
 * The output of a `kubectl get` of pods, deployments or nodes, or null for
 * any other command, which the shell's canned answers then cover.
 * `namespace` is the one kubectl would use without -n: the pod's own.
 */
export function demoKubectl(cmd: string, namespace: string, get: DemoGet, now = Date.now()): string[] | null {
  const words = cmd.trim().split(/\s+/);
  if (words[0] === "kubectl" && words[1] === "version") return demoKubectlVersion(words.slice(2), get);
  if (words[0] !== "kubectl" || words[1] !== "get") return null;
  const resource = RESOURCES[words[2] ?? ""];
  if (!resource) return null;
  const kind = KINDS[resource];

  let ns = namespace;
  let all = false;
  let output = "";
  let selector = "";
  const names: string[] = [];
  for (let i = 3; i < words.length; i++) {
    const w = words[i]!;
    const [flag, inline] = w.startsWith("--") && w.includes("=") ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w, undefined];
    const value = () => inline ?? words[++i] ?? "";
    if (flag === "-A" || flag === "--all-namespaces") all = true;
    else if (flag === "-n" || flag === "--namespace") ns = value() || ns;
    else if (flag === "-o" || flag === "--output") output = value();
    else if (flag.startsWith("-o")) output = flag.slice(2).replace(/^=/, "");
    else if (flag === "-l" || flag === "--selector") selector = value();
    // Anything else (-w, --show-labels, --sort-by=…) prints the plain table.
    else if (!flag.startsWith("-")) names.push(w);
  }
  if (output && output !== "wide" && output !== "name") {
    return [`\x1b[90mThe demo shell prints tables only. The YAML tab on a ${KIND_NAMES[resource].split(".")[0]}'s page shows the whole object.\x1b[0m`];
  }
  const wide = output === "wide";
  if (!kind.namespaced) all = true;

  const res = get(kind.path) as { data?: (Pod & Deployment & Node)[] } | undefined;
  const wanted = selector.split(",").filter(Boolean).map((s) => s.split("=") as [string, string?]);
  let items = (res?.data ?? []).filter((o) =>
    (all || o.metadata.namespace === ns) && wanted.every(([k, v]) => o.metadata.labels?.[k] === v));
  if (names.length) {
    const missing = names.filter((n) => !items.some((o) => o.metadata.name === n));
    if (missing.length) return missing.map((n) => `Error from server (NotFound): ${resource} "${n}" not found`);
    items = names.map((n) => items.find((o) => o.metadata.name === n)!);
  }
  if (!items.length) return [kind.namespaced && !all ? `No resources found in ${ns} namespace.` : "No resources found"];
  if (output === "name") return items.map((o) => `${KIND_NAMES[resource]}/${o.metadata.name}`);

  const withNamespace = kind.namespaced && all;
  const header: string[] = [...(withNamespace ? ["NAMESPACE"] : []), ...kind.header, ...(wide ? kind.wide : [])];
  const rows = items.map((o) => [...(withNamespace ? [o.metadata.namespace ?? ""] : []), ...kind.row(o, now, wide)]);
  return table([header, ...rows]);
}

/**
 * The Kustomize version kubectl 1.36 reports: kustomizeVersion in
 * staging/src/k8s.io/kubectl/pkg/cmd/version/version.go at v1.36.6.
 */
const KUSTOMIZE_VERSION = "v5.8.1";

/**
 * `kubectl version` against the demo cluster: a kubectl of the cluster's own
 * release, and the API server's version as cluster info has it. `--short`,
 * which kubectl 1.28 removed, fails as kubectl's unknown flags do. Null for
 * other flags, which the shell's canned answers then cover.
 */
function demoKubectlVersion(args: string[], get: DemoGet): string[] | null {
  const info = (get("/api/v1/cluster/info") as { data?: { kubernetesVersion?: string; gitVersion?: string } } | undefined)?.data;
  const client = info?.kubernetesVersion;
  if (!client) return null;
  const server = info.gitVersion ?? client;
  if (args.length === 0) return [`Client Version: ${client}`, `Kustomize Version: ${KUSTOMIZE_VERSION}`, `Server Version: ${server}`];
  if (args.length === 1 && args[0] === "--client") return [`Client Version: ${client}`, `Kustomize Version: ${KUSTOMIZE_VERSION}`];
  if (args.some((a) => a === "--short" || a.startsWith("--short="))) return ["error: unknown flag: --short", "See 'kubectl version --help' for usage."];
  return null;
}
