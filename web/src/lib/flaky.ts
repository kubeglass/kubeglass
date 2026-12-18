// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Flaky workloads: pods that keep restarting or failing health checks, even
 * when they look fine right now. Read from what the cluster keeps: each
 * container's restart count and last termination, and the kubelet's probe
 * failure events. Pods are grouped under the workload that owns them.
 */
import { type PodLike, podStatus, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";
import { podOwner } from "@/lib/problems";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A restart this recent counts. */
const RECENT_RESTART = DAY;
/** Probe failures last seen this recently count. Events last about an hour. */
const RECENT_PROBE_FAILURE = HOUR;
/**
 * Pods of this many workloads on one node stopping in the same minute mean
 * the node restarted. Replicas of one workload that crash together don't:
 * that is the workload.
 */
const NODE_RESTART_WORKLOADS = 3;

interface FlakyPodInput extends PodLike {
  metadata?: PodLike["metadata"] & {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    ownerReferences?: readonly { kind?: string; name?: string; controller?: boolean }[];
  };
  spec?: PodLike["spec"] & { nodeName?: string };
}

interface EventInput {
  reason: string;
  message: string;
  count: number;
  lastSeen: string;
  involvedObject: { kind: string; name: string; namespace?: string };
  namespace?: string;
}

/** How a container last stopped. */
export interface LastExit {
  container: string;
  /** "OOMKilled", "Error", "Completed"… as the kubelet reports it. */
  reason?: string;
  exitCode?: number;
  finishedAt: string;
}

export interface FlakyPod {
  name: string;
  restarts: number;
  /** Restarts per day over the pod's life. */
  perDay: number;
  /** When the pod was made; a rate over less than a day is no rate. */
  created?: string;
  lastExit?: LastExit;
  probeFailures: number;
  lastProbeFailure?: string;
  /** The kubelet's message, e.g. "Readiness probe failed: HTTP probe failed with statuscode: 503". */
  probeMessage?: string;
  /** Its current state is also a problem (see lib/problems), such as a crash loop or a recent OOM kill. */
  inProblems: boolean;
}

export interface FlakyWorkload {
  id: string;
  kind: string;
  name: string;
  namespace: string;
  pods: FlakyPod[];
  restarts: number;
  /** The flakiest pod's restarts per day. */
  perDay: number;
  /** When its oldest pod was made: its restarts all happened since. */
  oldest?: string;
  /** The most recent exit among its pods. */
  lastExit?: LastExit;
  probeFailures: number;
  lastProbeFailure?: string;
  probeMessage?: string;
  inProblems: boolean;
}

const later = (a: string | undefined, b: string | undefined) => (!a ? b : !b ? a : a > b ? a : b);

interface FlakyResult {
  /** Workloads whose pods restart or fail probes, the flakiest first. */
  workloads: FlakyWorkload[];
  /** Pods left out because they restarted only when their node did. */
  nodeRestartOnly: number;
}

/** The latest exit of a container that has restarted. */
function lastExitOf(pod: FlakyPodInput): LastExit | undefined {
  let last: LastExit | undefined;
  for (const c of [...(pod.status?.containerStatuses ?? []), ...(pod.status?.initContainerStatuses ?? [])]) {
    const t = c.lastState?.terminated;
    if (!t?.finishedAt || !c.restartCount) continue;
    if (!last || t.finishedAt > last.finishedAt) {
      last = { container: c.name, finishedAt: t.finishedAt, ...(t.reason ? { reason: t.reason } : {}), ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}) };
    }
  }
  return last;
}

/** What made the pod (its ReplicaSet, Job, StatefulSet...), or the pod itself. */
const controllerOf = (pod: FlakyPodInput) => {
  const owner = pod.metadata?.ownerReferences?.find((o) => o.controller) ?? pod.metadata?.ownerReferences?.[0];
  return owner ? `${owner.kind ?? ""}/${owner.name ?? ""}` : `Pod/${pod.metadata?.namespace ?? ""}/${pod.metadata?.name ?? ""}`;
};

const exitMinute = (pod: FlakyPodInput, exit: LastExit) => `${pod.spec?.nodeName ?? ""}|${exit.finishedAt.slice(0, 16)}`;

export function findFlaky(pods: readonly FlakyPodInput[], events: readonly EventInput[], now: number = Date.now()): FlakyResult {
  // Probe failures by pod, from the kubelet's "Unhealthy" events.
  const probes = new Map<string, { count: number; lastSeen: string; message: string }>();
  for (const e of events) {
    if (e.reason !== "Unhealthy" || e.involvedObject.kind !== "Pod") continue;
    if (now - Date.parse(e.lastSeen) > RECENT_PROBE_FAILURE) continue;
    const key = `${e.involvedObject.namespace ?? e.namespace ?? ""}/${e.involvedObject.name}`;
    const prev = probes.get(key);
    probes.set(key, {
      count: (prev?.count ?? 0) + e.count,
      lastSeen: later(prev?.lastSeen, e.lastSeen)!,
      message: prev && prev.lastSeen > e.lastSeen ? prev.message : e.message,
    });
  }

  // When a node restarts, every container on it stops in the same minute
  // and comes back; that says nothing about the pods.
  const stoppedTogether = new Map<string, Set<string>>();
  for (const pod of pods) {
    const exit = lastExitOf(pod);
    if (!exit) continue;
    const key = exitMinute(pod, exit);
    const workloads = stoppedTogether.get(key) ?? new Set<string>();
    workloads.add(controllerOf(pod));
    stoppedTogether.set(key, workloads);
  }

  const byWorkload = new Map<string, FlakyWorkload>();
  let nodeRestartOnly = 0;
  for (const pod of pods) {
    const namespace = pod.metadata?.namespace ?? "";
    const name = pod.metadata?.name ?? "";
    const lastExit = lastExitOf(pod);
    const probe = probes.get(`${namespace}/${name}`);
    let restartedRecently = !!lastExit && now - Date.parse(lastExit.finishedAt) <= RECENT_RESTART;
    if (restartedRecently && lastExit && (stoppedTogether.get(exitMinute(pod, lastExit))?.size ?? 0) >= NODE_RESTART_WORKLOADS) {
      restartedRecently = false;
      if (!probe) nodeRestartOnly += 1;
    }
    if (!restartedRecently && !probe) continue;

    const st = podStatus(pod, now);
    const created = Date.parse(pod.metadata?.creationTimestamp ?? "");
    const ageDays = Number.isFinite(created) ? Math.max((now - created) / DAY, 1 / 24) : 1;
    const flakyPod: FlakyPod = {
      name,
      restarts: st.restarts,
      perDay: st.restarts / ageDays,
      ...(pod.metadata?.creationTimestamp ? { created: pod.metadata.creationTimestamp } : {}),
      ...(restartedRecently && lastExit ? { lastExit } : {}),
      probeFailures: probe?.count ?? 0,
      ...(probe ? { lastProbeFailure: probe.lastSeen, probeMessage: probe.message } : {}),
      inProblems: !!st.problem && SEVERE_POD_PROBLEMS.has(st.problem),
    };

    const owner = podOwner(pod);
    const id = `${namespace}/${owner.kind}/${owner.name}`;
    let w = byWorkload.get(id);
    if (!w) {
      w = { id, kind: owner.kind, name: owner.name, namespace, pods: [], restarts: 0, perDay: 0, probeFailures: 0, inProblems: false };
      byWorkload.set(id, w);
    }
    w.pods.push(flakyPod);
    w.restarts += flakyPod.restarts;
    w.perDay = Math.max(w.perDay, flakyPod.perDay);
    if (flakyPod.created && (!w.oldest || flakyPod.created < w.oldest)) w.oldest = flakyPod.created;
    if (flakyPod.lastExit && (!w.lastExit || flakyPod.lastExit.finishedAt > w.lastExit.finishedAt)) w.lastExit = flakyPod.lastExit;
    w.probeFailures += flakyPod.probeFailures;
    if (probe && (!w.lastProbeFailure || probe.lastSeen > w.lastProbeFailure)) {
      w.lastProbeFailure = probe.lastSeen;
      w.probeMessage = probe.message;
    }
    w.inProblems ||= flakyPod.inProblems;
  }

  for (const w of byWorkload.values()) w.pods.sort((a, b) => b.perDay - a.perDay || b.probeFailures - a.probeFailures);
  const workloads = [...byWorkload.values()].sort((a, b) =>
    b.perDay - a.perDay || b.probeFailures - a.probeFailures || a.id.localeCompare(b.id));
  return { workloads, nodeRestartOnly };
}
