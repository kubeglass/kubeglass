// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo answers for /api/v1/objects: the demo lists with the summaries the
 * server would send. The rules here are a small copy of internal/status for
 * the demo's few kinds; real clusters always get the server's.
 */
import type { Summary, Tone } from "@/kinds/types";
import { type PodLike, podStatus, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";

import { eventName } from "./events";

/** apiVersion and kind of the demo's list items, by resource. */
export const DEMO_TYPES: Record<string, { apiVersion: string; kind: string }> = {
  pods: { apiVersion: "v1", kind: "Pod" }, services: { apiVersion: "v1", kind: "Service" },
  configmaps: { apiVersion: "v1", kind: "ConfigMap" }, secrets: { apiVersion: "v1", kind: "Secret" },
  endpoints: { apiVersion: "v1", kind: "Endpoints" }, persistentvolumeclaims: { apiVersion: "v1", kind: "PersistentVolumeClaim" },
  endpointslices: { apiVersion: "discovery.k8s.io/v1", kind: "EndpointSlice" }, leases: { apiVersion: "coordination.k8s.io/v1", kind: "Lease" },
  persistentvolumes: { apiVersion: "v1", kind: "PersistentVolume" }, serviceaccounts: { apiVersion: "v1", kind: "ServiceAccount" },
  nodes: { apiVersion: "v1", kind: "Node" }, namespaces: { apiVersion: "v1", kind: "Namespace" }, events: { apiVersion: "v1", kind: "Event" },
  deployments: { apiVersion: "apps/v1", kind: "Deployment" }, statefulsets: { apiVersion: "apps/v1", kind: "StatefulSet" },
  daemonsets: { apiVersion: "apps/v1", kind: "DaemonSet" }, replicasets: { apiVersion: "apps/v1", kind: "ReplicaSet" },
  jobs: { apiVersion: "batch/v1", kind: "Job" }, cronjobs: { apiVersion: "batch/v1", kind: "CronJob" },
  ingresses: { apiVersion: "networking.k8s.io/v1", kind: "Ingress" }, storageclasses: { apiVersion: "storage.k8s.io/v1", kind: "StorageClass" },
  ingressclasses: { apiVersion: "networking.k8s.io/v1", kind: "IngressClass" },
  networkpolicies: { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" },
  horizontalpodautoscalers: { apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler" },
  poddisruptionbudgets: { apiVersion: "policy/v1", kind: "PodDisruptionBudget" },
  resourcequotas: { apiVersion: "v1", kind: "ResourceQuota" }, limitranges: { apiVersion: "v1", kind: "LimitRange" },
  verticalpodautoscalers: { apiVersion: "autoscaling.k8s.io/v1", kind: "VerticalPodAutoscaler" },
  roles: { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role" }, rolebindings: { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding" },
  clusterroles: { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole" }, clusterrolebindings: { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding" },
  customresourcedefinitions: { apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition" },
};

type Obj = { metadata: { name: string; namespace?: string; uid?: string; creationTimestamp?: string }; spec?: Record<string, unknown>; status?: Record<string, unknown> };

const n = (v: unknown) => (typeof v === "number" ? v : 0);

function replicas(ready: number, desired: number): Summary {
  if (desired === 0) return { tone: "neutral", state: "ScaledDown", ready: "0/0" };
  if (ready >= desired) return { tone: "ok", state: "Available", ready: `${ready}/${desired}` };
  if (ready === 0) return { tone: "error", state: "Degraded", ready: `0/${desired}`, problem: "Unavailable" };
  return { tone: "warn", state: "Degraded", ready: `${ready}/${desired}` };
}

function condition(obj: Obj, type: string): string | undefined {
  const conds = obj.status?.conditions as { type?: string; status?: string }[] | undefined;
  return conds?.find((c) => c.type === type)?.status;
}

/** Problems of a container that keeps failing, which status.Of dates from the pod's start. */
const REPEATING_POD_PROBLEMS = new Set(["CrashLoop", "ImagePull", "ConfigError", "RuntimeError", "InitFailing"]);

/** What the server's status.Of would say about a demo object. */
export function demoSummary(resource: string, obj: Obj, now = Date.now()): Summary | undefined {
  const s = obj.status ?? {};
  switch (resource) {
    case "pods": {
      const st = podStatus(obj as unknown as PodLike, now);
      let tone: Tone = "ok";
      if (st.problem) tone = SEVERE_POD_PROBLEMS.has(st.problem) ? "error" : "warn";
      else if (st.reason === "Completed" || st.reason === "Succeeded") tone = "neutral";
      else if (st.reason !== "Running" || st.ready < st.total) tone = "progress";
      // As internal/status: a container that keeps failing has been at it
      // since the pod started; other problems began when it stopped being ready.
      const readyCond = (obj.status?.conditions as { type?: string; status?: string; lastTransitionTime?: string }[] | undefined)?.find((c) => c.type === "Ready");
      const started = typeof obj.status?.startTime === "string" ? obj.status.startTime : undefined;
      const since = !st.problem ? undefined
        : (REPEATING_POD_PROBLEMS.has(st.problem) && started) || (readyCond?.status !== "True" ? readyCond?.lastTransitionTime : undefined);
      return { tone, state: st.reason, ready: `${st.ready}/${st.total}`, restarts: st.restarts, problem: st.problem || undefined, container: st.container, message: st.message, since };
    }
    case "deployments": {
      // As internal/status: available, or below its minimum, since its
      // Available condition turned. Short of replicas above the minimum the
      // server dates it by its pods, which this doesn't read.
      const summary = replicas(n(s.readyReplicas), n(obj.spec?.replicas ?? 1));
      const available = (s.conditions as { type?: string; status?: string; lastTransitionTime?: string }[] | undefined)?.find((c) => c.type === "Available");
      const dated = (summary.state === "Available" && available?.status === "True") || (summary.problem === "Unavailable" && available?.status === "False");
      return dated && available?.lastTransitionTime ? { ...summary, since: available.lastTransitionTime } : summary;
    }
    case "statefulsets":
    case "replicasets":
      return replicas(n(s.readyReplicas), n(obj.spec?.replicas ?? 1));
    case "daemonsets":
      return replicas(n(s.numberReady), n(s.desiredNumberScheduled));
    case "jobs":
      if (condition(obj, "Failed") === "True") return { tone: "error", state: "Failed", problem: "JobFailed" };
      if (condition(obj, "Complete") === "True") return { tone: "neutral", state: "Complete" };
      return { tone: "progress", state: "Running" };
    case "cronjobs":
      return obj.spec?.suspend ? { tone: "warn", state: "Suspended" } : { tone: "ok", state: "Active" };
    case "nodes": {
      if (condition(obj, "Ready") !== "True") return { tone: "error", state: "NotReady", problem: "NodeNotReady" };
      return obj.spec?.unschedulable ? { tone: "warn", state: "Cordoned" } : { tone: "ok", state: "Ready" };
    }
    case "persistentvolumeclaims":
    case "persistentvolumes": {
      const phase = typeof s.phase === "string" ? s.phase : "Pending";
      if (phase === "Bound" || phase === "Available") return { tone: "ok", state: phase };
      if (phase === "Lost") return { tone: "error", state: "Lost", problem: "PVCLost" };
      if (phase === "Failed") return { tone: "error", state: "Failed", problem: "PVFailed" };
      if (phase === "Released") return { tone: "neutral", state: "Released" };
      return { tone: "progress", state: "Pending" };
    }
    case "namespaces":
      return s.phase === "Terminating" ? { tone: "progress", state: "Terminating" } : { tone: "ok", state: "Active" };
    case "horizontalpodautoscalers": {
      // As internal/status: a condition that says it can't scale is a problem,
      // unless its target was scaled to zero on purpose.
      const stuck = (s.conditions as { type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }[] | undefined)
        ?.find((c) => c.status === "False" && (c.type === "AbleToScale" || c.type === "ScalingActive"));
      if (stuck?.reason === "ScalingDisabled") return { tone: "neutral", state: "ScaledDown", message: stuck.message };
      if (stuck) return { tone: "error", state: "Degraded", problem: "HPAUnable", message: stuck.message, since: stuck.lastTransitionTime };
      // At its maximum while its metrics ask for more.
      const limited = (s.conditions as { type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }[] | undefined)
        ?.find((c) => c.type === "ScalingLimited" && c.status === "True" && c.reason === "TooManyReplicas");
      if (limited && n(s.currentReplicas) >= n(obj.spec?.maxReplicas)) return { tone: "warn", state: "Active", problem: "HPAAtMax", message: limited.message, since: limited.lastTransitionTime };
      return { tone: "ok", state: "Active" };
    }
    case "poddisruptionbudgets": {
      // As internal/status: a budget that allows no disruption of the pods it covers blocks evictions.
      const ready = `${n(s.currentHealthy)}/${n(s.desiredHealthy)}`;
      if (n(s.expectedPods) === 0) return { tone: "neutral", state: "Active", ready };
      // One that wants every pod healthy never allows a disruption.
      if (n(s.disruptionsAllowed) === 0) return { tone: "warn", state: "Active", ready, problem: n(s.desiredHealthy) >= n(s.expectedPods) ? "PDBNeverAllows" : "PDBBlocking" };
      return { tone: "ok", state: "Active", ready };
    }
    default:
      return undefined;
  }
}

/** The demo's deduplicated events, shaped like core v1 Events and named as the API names them. */
export function eventObjects(events: { deduplicationKey: string; type: string; reason: string; message: string; namespace?: string; involvedObject: { apiVersion?: string; kind: string; name: string; namespace?: string }; firstSeen: string; lastSeen: string; count: number; source: string }[]): Obj[] {
  return events.map((e) => ({
    metadata: { name: eventName(e.involvedObject.name, e.deduplicationKey), namespace: e.namespace ?? e.involvedObject.namespace, uid: `demo-ev-${e.deduplicationKey}`, creationTimestamp: e.firstSeen },
    type: e.type,
    reason: e.reason,
    message: e.message,
    involvedObject: e.involvedObject,
    firstTimestamp: e.firstSeen,
    lastTimestamp: e.lastSeen,
    count: e.count,
    source: { component: e.source },
  }));
}

/** An /api/v1/objects response for items of resource. */
export function objectsResponse(resource: string, items: Obj[]) {
  const type = DEMO_TYPES[resource];
  const data = items.map((it, i) => ({
    ...type,
    ...it,
    metadata: { ...it.metadata, uid: it.metadata.uid ?? `demo-${resource}-${it.metadata.namespace ?? ""}-${it.metadata.name}-${i}` },
  }));
  const summaries: Record<string, Summary> = {};
  for (const obj of data) {
    const sum = demoSummary(resource, obj);
    if (sum) summaries[obj.metadata.uid] = sum;
  }
  return { data, summaries };
}

/** The resource behind each kind the demo's problems come from. */
const PROBLEM_SOURCES: { resource: string; group: string; version: string; kind: string }[] = [
  { resource: "pods", group: "", version: "v1", kind: "Pod" },
  { resource: "deployments", group: "apps", version: "v1", kind: "Deployment" },
  { resource: "statefulsets", group: "apps", version: "v1", kind: "StatefulSet" },
  { resource: "daemonsets", group: "apps", version: "v1", kind: "DaemonSet" },
  { resource: "jobs", group: "batch", version: "v1", kind: "Job" },
  { resource: "nodes", group: "", version: "v1", kind: "Node" },
  { resource: "persistentvolumeclaims", group: "", version: "v1", kind: "PersistentVolumeClaim" },
  { resource: "horizontalpodautoscalers", group: "autoscaling", version: "v2", kind: "HorizontalPodAutoscaler" },
];

const OWNER_RESOURCE: Record<string, { resource: string; group: string }> = {
  Deployment: { resource: "deployments", group: "apps" },
  StatefulSet: { resource: "statefulsets", group: "apps" },
  DaemonSet: { resource: "daemonsets", group: "apps" },
  Job: { resource: "jobs", group: "batch" },
};

/** A firing alert as the demo's Alertmanager has it. */
export interface DemoAlert {
  name: string;
  severity: string;
  message: string;
  firingSince: string;
  labels: Record<string, string>;
}

const alertTone = (severity: string) => (severity === "critical" ? "error" : severity === "warning" ? "warn" : undefined);

/** Kinds whose own problem says less than their pods' (internal/problems explainsOwner). */
const EXPLAINS_OWNER = new Set(["Deployment", "StatefulSet", "DaemonSet"]);

type DemoChange = { kind: string; name: string; namespace?: string; resource: string; time: string };
/** The last demo change to one of objects at or before a time, as the server's ChangeFinder. */
export type DemoChangeFinder = (objects: { resource: string; namespace?: string; name: string }[], before: string) => DemoChange | undefined;

/**
 * What /api/v1/problems would say about the demo, as internal/problems
 * does: one row per object (pods rolled up to their workload), its worst
 * problem first and the rest in also, its firing alerts, the Services its
 * pods leave without endpoints, and the change before it began.
 */
export function demoProblems(
  listOf: (resource: string) => Obj[],
  ownerOf: (pod: Obj) => { kind: string; name: string },
  firing: DemoAlert[] = [],
  namespace = "",
  changeBefore?: DemoChangeFinder,
) {
  type Problem = { summary: Summary; count: number; from?: { kind: string; name: string }; owned: boolean };
  type Group = { group: string; version: string; resource: string; kind: string; namespace?: string; name: string; uid: string; problems: Problem[]; alerts: { name: string; tone: "error" | "warn"; severity: string; summary?: string; since?: string }[] };
  const groups = new Map<string, Group>();
  const groupFor = (g: Omit<Group, "problems" | "alerts">) => {
    const key = `${g.resource}/${g.namespace ?? ""}/${g.name}`;
    let found = groups.get(key);
    if (!found) groups.set(key, (found = { ...g, problems: [], alerts: [] }));
    return found;
  };
  const addProblem = (g: Group, summary: Summary, owned: boolean, from?: { kind: string; name: string }) => {
    // By problem, as the server groups them; a summary with no problem by its state.
    const prev = g.problems.find((p) => p.owned === owned && p.summary.problem === summary.problem && (summary.problem || p.summary.state === summary.state));
    if (prev) { prev.count++; return; }
    g.problems.push({ summary, count: 1, from, owned });
  };

  const pods = listOf("pods");
  for (const src of PROBLEM_SOURCES) {
    const { data, summaries } = objectsResponse(src.resource, listOf(src.resource));
    for (const obj of data) {
      const summary = summaries[obj.metadata.uid];
      if (!summary || (summary.tone !== "error" && summary.tone !== "warn")) continue;
      const ns = obj.metadata.namespace;
      const owner = src.resource === "pods" ? ownerOf(obj) : undefined;
      const ownerRes = owner ? OWNER_RESOURCE[owner.kind] : undefined;
      if (owner && ownerRes) {
        const g = groupFor({ group: ownerRes.group, version: "v1", resource: ownerRes.resource, kind: owner.kind, namespace: ns, name: owner.name, uid: `owner-${ownerRes.resource}/${ns}/${owner.name}` });
        addProblem(g, summary, true, { kind: "Pod", name: obj.metadata.name });
        continue;
      }
      addProblem(groupFor({ group: src.group, version: src.version, resource: src.resource, kind: src.kind, namespace: ns, name: obj.metadata.name, uid: obj.metadata.uid }), summary, false);
    }
  }

  // Alerts go on the row of the object they name; the rest name no object.
  const alerts: { name: string; tone: "error" | "warn"; severity: string; namespace?: string; summary?: string; since?: string; labels: Record<string, string> }[] = [];
  for (const a of firing) {
    const tone = alertTone(a.severity);
    const ns = a.labels.namespace;
    if (!tone || (namespace && ns !== namespace)) continue;
    if (!a.labels.pod || !ns) {
      alerts.push({ name: a.name, tone, severity: a.severity, namespace: ns, summary: a.message, since: a.firingSince, labels: a.labels });
      continue;
    }
    const pod = pods.find((p) => p.metadata.namespace === ns && p.metadata.name === a.labels.pod);
    const owner = pod ? ownerOf(pod) : undefined;
    const ownerRes = owner ? OWNER_RESOURCE[owner.kind] : undefined;
    const g = owner && ownerRes
      ? groupFor({ group: ownerRes.group, version: "v1", resource: ownerRes.resource, kind: owner.kind, namespace: ns, name: owner.name, uid: `owner-${ownerRes.resource}/${ns}/${owner.name}` })
      : groupFor({ group: "", version: "v1", resource: "pods", kind: "Pod", namespace: ns, name: a.labels.pod, uid: pod?.metadata.uid ?? "" });
    if (!g.alerts.some((x) => x.name === a.name)) g.alerts.push({ name: a.name, tone, severity: a.severity, summary: a.message, since: a.firingSince });
  }

  const services = listOf("services") as (Obj & { spec?: { selector?: Record<string, string>; type?: string } })[];
  const rows = [...groups.values()].map((g) => {
    const pickFrom = g.problems.some((p) => p.owned) && EXPLAINS_OWNER.has(g.kind) ? g.problems.filter((p) => p.owned) : g.problems;
    const ranked = [...pickFrom].sort((a, b) => (a.summary.tone === "error" ? 0 : 1) - (b.summary.tone === "error" ? 0 : 1) || b.count - a.count);
    const [first, ...rest] = ranked;
    const alertRows = [...g.alerts].sort((a, b) => (a.tone === "error" ? 0 : 1) - (b.tone === "error" ? 0 : 1));
    const primaryAlert = first ? undefined : alertRows.shift();
    const summary: Summary = first?.summary ?? { tone: primaryAlert!.tone, state: primaryAlert!.name, problem: "AlertFiring", message: primaryAlert!.summary, since: primaryAlert!.since };
    const also: { summary: Summary; count: number; object?: { kind: string; name: string } }[] = rest.map((p) => ({ summary: p.summary, count: p.count }));
    // Services whose pods are all on this row and none ready.
    for (const svc of services) {
      const sel = svc.spec?.selector;
      if (!sel || svc.metadata.namespace !== g.namespace || svc.spec?.type === "ExternalName") continue;
      const matched = pods.filter((p) => p.metadata.namespace === g.namespace && Object.entries(sel).every(([k, v]) => (p.metadata as { labels?: Record<string, string> }).labels?.[k] === v));
      const ready = matched.some((p) => (p.status?.conditions as { type?: string; status?: string }[] | undefined)?.some((c) => c.type === "Ready" && c.status === "True"));
      const mine = matched.every((p) => { const o = ownerOf(p); return o.kind === g.kind && o.name === g.name || (g.kind === "Pod" && p.metadata.name === g.name); });
      if (matched.length > 0 && !ready && mine) also.push({ summary: { tone: "error", state: "NoReadyEndpoints", problem: "NoReadyEndpoints" }, count: 1, object: { kind: "Service", name: svc.metadata.name } });
    }
    const change = summary.since && changeBefore
      ? changeBefore([{ resource: g.resource, namespace: g.namespace, name: g.name }], new Date(new Date(summary.since).getTime() + 60_000).toISOString())
      : undefined;
    return {
      group: g.group, version: g.version, resource: g.resource, kind: g.kind, namespace: g.namespace, name: g.name, uid: g.uid,
      summary, count: first?.count ?? 1,
      ...(first?.owned && { owner: { group: g.group, kind: g.kind, name: g.name } }),
      ...(first?.from && { from: first.from }),
      ...(also.length > 0 && { also }),
      ...(alertRows.length > 0 && { alerts: alertRows }),
      ...(change && { change }),
    };
  });
  const rank = (r: { summary: Summary }) => (r.summary.tone === "error" ? 0 : 1);
  // Newest first, rows without a time last, as the server sorts them.
  const bySince = (a?: string, b?: string) => (a === b ? 0 : !a ? 1 : !b ? -1 : a > b ? -1 : 1);
  return { data: rows.sort((a, b) => rank(a) - rank(b) || bySince(a.summary.since, b.summary.since)), alerts, unavailable: [] };
}
