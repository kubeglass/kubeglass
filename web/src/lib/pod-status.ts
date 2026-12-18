// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What state a pod is in and whether it needs attention. `reason` matches the
 * STATUS column of `kubectl get pods`; `problem` says what is wrong.
 *
 * internal/podstatus implements the same rules on the server. Both are tested
 * against internal/podstatus/testdata/cases.json, so change them together.
 */
import type { Summary } from "@/kinds/types";
import { holdingFinalizers } from "@/lib/kube-objects";

export type PodProblem =
  | "CrashLoop"
  | "ImagePull"
  | "ConfigError"
  | "RuntimeError"
  | "OOMKilled"
  | "Unschedulable"
  | "InitFailing"
  | "Failed"
  | "Evicted"
  | "NotReady"
  | "StuckStarting"
  | "StuckDeleting";

export interface PodStatusSummary {
  /** What kubectl get pods shows in STATUS, e.g. "Running", "CrashLoopBackOff", "Init:0/2". */
  reason: string;
  ready: number;
  total: number;
  restarts: number;
  /** Empty when the pod is fine. */
  problem: PodProblem | "";
  /** The container the problem is about, if any. */
  container?: string;
  /** The cluster's own explanation, e.g. "0/3 nodes are available: 3 Insufficient cpu." */
  message?: string;
}

interface ContainerStateLike {
  running?: { startedAt?: string };
  waiting?: { reason?: string; message?: string };
  terminated?: { reason?: string; message?: string; exitCode?: number; signal?: number; startedAt?: string; finishedAt?: string };
}

interface ContainerStatusLike {
  name: string;
  ready?: boolean;
  restartCount?: number;
  started?: boolean;
  state?: ContainerStateLike;
  lastState?: ContainerStateLike;
}

interface ConditionLike {
  type: string;
  status: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

/** The parts of a Pod these rules read. Accepts full Pod objects. */
export interface PodLike {
  metadata?: { deletionTimestamp?: string; deletionGracePeriodSeconds?: number; finalizers?: readonly string[] };
  spec?: {
    restartPolicy?: string;
    containers?: readonly { name: string }[];
    initContainers?: readonly { name: string; restartPolicy?: string }[];
  };
  status?: {
    phase?: string;
    reason?: string;
    message?: string;
    conditions?: readonly ConditionLike[];
    containerStatuses?: readonly ContainerStatusLike[];
    initContainerStatuses?: readonly ContainerStatusLike[];
  };
}

const MINUTE = 60_000;
const NOT_READY_AFTER = 2 * MINUTE;
const STUCK_STARTING_AFTER = 10 * MINUTE;
const STUCK_DELETING_AFTER = 5 * MINUTE;
const RECENT_OOM = 60 * MINUTE;
// A container that has crashed this often, last within RECENT_CRASH after a
// run shorter than CRASH_LOOP_RUN, is crash-looping even while it is up
// between crashes. The kubelet resets its back-off once a container has run
// for 10 minutes, so a longer run, as before a node restart, isn't part of
// a crash loop.
const CRASH_LOOP_RESTARTS = 3;
const RECENT_CRASH = 10 * MINUTE;
const CRASH_LOOP_RUN = 10 * MINUTE;

const IMAGE_PULL_REASONS = new Set(["ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull"]);
// The kubelet built the container's config for the runtime ones; the runtime failed to create or to start it.
const RUNTIME_REASONS = new Set(["CreateContainerError", "RunContainerError"]);

/** Problems that mean the pod isn't doing its job, as opposed to warnings. */
export const SEVERE_POD_PROBLEMS: ReadonlySet<PodProblem> = new Set<PodProblem>([
  "CrashLoop", "ImagePull", "ConfigError", "RuntimeError", "OOMKilled", "Unschedulable", "InitFailing", "Failed",
]);

/**
 * How a container last stopped: its current state when it has stopped,
 * else its last state (a crash-looping container waits to restart, and its
 * exit code is in lastState). The Checks and the Containers card both read it.
 */
export function lastTermination(cs: { state?: ContainerStateLike; lastState?: ContainerStateLike } | undefined): ContainerStateLike["terminated"] {
  return cs?.state?.terminated ?? cs?.lastState?.terminated;
}

/**
 * The server's Summary for a pod (internal/status pod), worked out with the
 * same rules, for a copy of the pod that came without one (from a list
 * loaded earlier). Leaves out since, which only the server works out.
 */
export function podSummary(pod: PodLike, now: number = Date.now()): Summary {
  const s = podStatus(pod, now);
  const phase = pod.status?.phase;
  // A finished pod being deleted keeps the tone of how it finished.
  const tone: Summary["tone"] = s.problem ? (SEVERE_POD_PROBLEMS.has(s.problem) ? "error" : "warn")
    : phase === "Succeeded" ? "neutral"
    : pod.metadata?.deletionTimestamp ? "progress"
    : phase === "Running" && s.total > 0 && s.ready === s.total ? "ok"
    : phase === "Running" || phase === "Pending" ? "progress"
    : "warn";
  return {
    tone,
    state: s.reason,
    ready: `${s.ready}/${s.total}`,
    restarts: s.restarts,
    ...(s.problem ? { problem: s.problem } : {}),
    ...(s.container ? { container: s.container } : {}),
    ...(s.message ? { message: s.message } : {}),
  };
}

/**
 * Returns the status of `pod` at time `now` (milliseconds since the epoch).
 * ready, total and restarts follow kubectl get pods (printPod, 1.29 and
 * later): native sidecars (init containers with restartPolicy Always)
 * count with the pod's own containers, a sidecar that started and is ready
 * as ready; while the pod initializes its restarts are its init
 * containers', and once it has initialized, its sidecars' and its own
 * containers'.
 */
export function podStatus(pod: PodLike, now: number = Date.now()): PodStatusSummary {
  const statuses = pod.status?.containerStatuses ?? [];
  const initStatuses = pod.status?.initContainerStatuses ?? [];
  const sidecars = new Set((pod.spec?.initContainers ?? []).filter((c) => c.restartPolicy === "Always").map((c) => c.name));
  // The init containers in order, as kubectl reads them, up to the first
  // that hasn't finished (or, for a sidecar, started).
  let restarts = 0;
  let sidecarRestarts = 0;
  let readySidecars = 0;
  let initializing = false;
  for (const c of initStatuses) {
    restarts += c.restartCount ?? 0;
    const sidecar = sidecars.has(c.name);
    if (sidecar) sidecarRestarts += c.restartCount ?? 0;
    if (c.state?.terminated && (c.state.terminated.exitCode ?? 0) === 0) continue;
    if (sidecar && c.started) {
      if (c.ready) readySidecars++;
      continue;
    }
    initializing = true;
    break;
  }
  if (!initializing || conditionTrue(pod, "Initialized")) {
    restarts = statuses.reduce((n, c) => n + (c.restartCount ?? 0), sidecarRestarts);
  }
  const { problem, container, message } = findProblem(pod, now);
  return {
    reason: kubectlReason(pod),
    ready: statuses.filter((c) => c.ready).length + readySidecars,
    total: (pod.spec?.containers?.length ?? statuses.length) + sidecars.size,
    restarts,
    problem,
    ...(container ? { container } : {}),
    ...(message ? { message } : {}),
  };
}

function kubectlReason(pod: PodLike): string {
  const status = pod.status ?? {};
  let reason = status.reason || status.phase || "Unknown";
  for (const c of status.conditions ?? []) {
    if (c.type === "PodScheduled" && c.reason === "SchedulingGated") reason = "SchedulingGated";
  }

  let initializing = false;
  const initStatuses = status.initContainerStatuses ?? [];
  for (const [i, c] of initStatuses.entries()) {
    const terminated = c.state?.terminated;
    const waiting = c.state?.waiting;
    if (terminated && (terminated.exitCode ?? 0) === 0) continue;
    if (isSidecar(pod, c.name) && c.started) continue;
    if (terminated) reason = `Init:${terminatedReason(terminated)}`;
    else if (waiting?.reason && waiting.reason !== "PodInitializing") reason = `Init:${waiting.reason}`;
    else reason = `Init:${i}/${pod.spec?.initContainers?.length ?? initStatuses.length}`;
    initializing = true;
    break;
  }

  if (!initializing || conditionTrue(pod, "Initialized")) {
    let hasRunning = false;
    // A container that exited with an error names the pod's state in place
    // of one that completed (kubectl 1.35 and later).
    let errorReason = "";
    // Last container first, so the first container's state wins, as in kubectl.
    for (const c of [...(status.containerStatuses ?? [])].reverse()) {
      if (c.state?.waiting?.reason) reason = c.state.waiting.reason;
      else if (c.state?.terminated) {
        reason = terminatedReason(c.state.terminated);
        if ((c.state.terminated.exitCode ?? 0) !== 0) errorReason = reason;
      } else if (c.ready && c.state?.running) hasRunning = true;
    }
    if (reason === "Completed") {
      if (hasRunning && conditionTrue(pod, "Ready")) reason = "Running";
      else if (errorReason) reason = errorReason;
      else if (hasRunning) reason = "NotReady";
    }
  }

  // A pod that has finished keeps its state while it is deleted (kubectl 1.31 and later).
  if (pod.metadata?.deletionTimestamp) {
    if (status.reason === "NodeLost") return "Unknown";
    if (!finished(pod)) return "Terminating";
  }
  return reason;
}

/** Whether the pod's phase is one it never leaves. */
function finished(pod: PodLike): boolean {
  return pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed";
}

function terminatedReason(t: NonNullable<ContainerStateLike["terminated"]>): string {
  if (t.reason) return t.reason;
  if (t.signal) return `Signal:${t.signal}`;
  return `ExitCode:${t.exitCode ?? 0}`;
}

type Found = { problem: PodProblem | ""; container?: string; message?: string };

function findProblem(pod: PodLike, now: number): Found {
  const status = pod.status ?? {};
  const deletedAt = pod.metadata?.deletionTimestamp;
  if (deletedAt) {
    // A pod's deletionTimestamp is already the end of its grace period.
    if (now - Date.parse(deletedAt) > STUCK_DELETING_AFTER) {
      // What may hold it for good, of its finalizers, as its page's header
      // names them: those Kubernetes removes by itself aren't the cause.
      const finalizers = holdingFinalizers(pod);
      return { problem: "StuckDeleting", ...(finalizers.length ? { message: `Finalizers: ${finalizers.join(", ")}` } : {}) };
    }
    // A pod being deleted that still runs is going away; one that has finished is as it finished.
    if (!finished(pod)) return { problem: "" };
  }
  if (status.phase === "Succeeded") return { problem: "" };
  if (status.reason === "Evicted") return { problem: "Evicted", message: status.message };
  for (const c of status.conditions ?? []) {
    if (c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable") {
      return { problem: "Unschedulable", message: c.message };
    }
  }

  for (const c of status.initContainerStatuses ?? []) {
    const found = containerProblem(pod, c, now);
    // A sidecar of a pod that has started fails as the pod's own containers
    // do; before it started it keeps the pod from starting.
    if (found && isSidecar(pod, c.name) && conditionTrue(pod, "Initialized")) return { problem: found.problem, container: c.name, message: found.message };
    if (found) return { problem: "InitFailing", container: c.name, message: found.message };
    const terminated = c.state?.terminated;
    if (terminated && (terminated.exitCode ?? 0) !== 0 && !isSidecar(pod, c.name)) {
      return { problem: "InitFailing", container: c.name, message: terminated.message };
    }
  }
  for (const c of status.containerStatuses ?? []) {
    const found = containerProblem(pod, c, now);
    if (found) return { problem: found.problem, container: c.name, message: found.message };
  }

  if (status.phase === "Failed") {
    for (const c of status.containerStatuses ?? []) {
      const terminated = c.state?.terminated;
      if (terminated && (terminated.exitCode ?? 0) !== 0) return { problem: "Failed", container: c.name, message: terminated.message };
    }
    return { problem: "Failed", message: status.message };
  }

  if (status.phase === "Running") {
    for (const c of status.conditions ?? []) {
      if (c.type === "Ready" && c.status === "False" && since(c.lastTransitionTime, now) > NOT_READY_AFTER) {
        const unready = (status.containerStatuses ?? []).find((cs) => !cs.ready);
        return { problem: "NotReady", container: unready?.name, message: c.message };
      }
    }
  }

  if (status.phase === "Pending" && conditionTrue(pod, "PodScheduled")) {
    for (const c of status.conditions ?? []) {
      if (c.type === "PodScheduled" && since(c.lastTransitionTime, now) > STUCK_STARTING_AFTER) return { problem: "StuckStarting" };
    }
  }
  return { problem: "" };
}

function containerProblem(pod: PodLike, c: ContainerStatusLike, now: number): { problem: PodProblem; message?: string } | null {
  const waiting = c.state?.waiting;
  if (waiting?.reason === "CrashLoopBackOff") {
    return { problem: c.lastState?.terminated?.reason === "OOMKilled" ? "OOMKilled" : "CrashLoop", message: waiting.message };
  }
  if (waiting?.reason && IMAGE_PULL_REASONS.has(waiting.reason)) return { problem: "ImagePull", message: waiting.message };
  if (waiting?.reason === "CreateContainerConfigError") return { problem: "ConfigError", message: waiting.message };
  if (waiting?.reason && RUNTIME_REASONS.has(waiting.reason)) return { problem: "RuntimeError", message: waiting.message };
  const terminated = c.state?.terminated;
  if (terminated?.reason === "OOMKilled") return { problem: "OOMKilled", message: terminated.message };
  // Exited with an error in a pod that is still running: the kubelet restarts
  // it, and between restarts kubectl shows "Error". Under restartPolicy Never
  // it stays stopped, though the pod's other containers run on.
  if (terminated && (terminated.exitCode ?? 0) !== 0 && pod.status?.phase === "Running") {
    return { problem: restartedOnFailure(pod, c.name) ? "CrashLoop" : "Failed", message: terminated.message };
  }
  const last = c.lastState?.terminated;
  if (last?.reason === "OOMKilled" && sinceFinished(last.finishedAt, now) < RECENT_OOM) return { problem: "OOMKilled", message: last.message };
  // Up again between crashes, as a crash-looping container is for a while after each restart.
  if (c.state?.running && (c.restartCount ?? 0) >= CRASH_LOOP_RESTARTS && last && (last.exitCode ?? 0) !== 0 &&
    sinceFinished(last.finishedAt, now) < RECENT_CRASH && shortRun(last)) {
    return { problem: "CrashLoop", message: last.message };
  }
  return null;
}

/** Whether the run that ended in t was short enough to be part of a crash loop. A run whose start isn't known counts as short. */
function shortRun(t: NonNullable<ContainerStateLike["terminated"]>): boolean {
  const started = t.startedAt ? Date.parse(t.startedAt) : NaN;
  const finished = t.finishedAt ? Date.parse(t.finishedAt) : NaN;
  return Number.isNaN(started) || Number.isNaN(finished) || finished - started < CRASH_LOOP_RUN;
}

/** Whether the kubelet restarts the container after it exits with an error: a native sidecar always, the pod's other containers unless its restartPolicy is Never. */
function restartedOnFailure(pod: PodLike, name: string): boolean {
  return isSidecar(pod, name) || pod.spec?.restartPolicy !== "Never";
}

/** How long ago a container stopped; Infinity when that isn't known, so it is never recent (as in podstatus.go). */
function sinceFinished(time: string | undefined, now: number): number {
  const at = time ? Date.parse(time) : NaN;
  return Number.isNaN(at) ? Infinity : now - at;
}

function since(time: string | undefined, now: number): number {
  const at = time ? Date.parse(time) : NaN;
  return Number.isNaN(at) ? 0 : now - at;
}

function isSidecar(pod: PodLike, name: string): boolean {
  return pod.spec?.initContainers?.find((c) => c.name === name)?.restartPolicy === "Always";
}

function conditionTrue(pod: PodLike, type: string): boolean {
  return pod.status?.conditions?.find((c) => c.type === type)?.status === "True";
}
