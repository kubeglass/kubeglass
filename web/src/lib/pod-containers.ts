// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A pod's containers one by one, as the pod lists draw them: one square
 * per container in spec order, the init containers first while they
 * matter, debug containers last. See components/shared/ContainerSquares.
 */
import { t } from "@/i18n";

import type { PodLike } from "./pod-status";

type ContainerStatus = NonNullable<NonNullable<PodLike["status"]>["containerStatuses"]>[number];

/** A pod, with the debug containers kubectl debug (or the Debug button) adds to it. */
export type PodWithDebug = PodLike & {
  spec?: { ephemeralContainers?: readonly { name: string }[] };
  status?: { ephemeralContainerStatuses?: readonly ContainerStatus[] };
};

/**
 * ready: running and ready. notReady: running, its readiness checks not
 * passing. running: an init container doing its work. waiting: not
 * started yet (ContainerCreating, PodInitializing). error: waiting on
 * something that went wrong (CrashLoopBackOff, ImagePullBackOff and the
 * like). done: exited with 0. failed: exited with another code. stopped:
 * exited as expected whatever its code: stopped with its pod (one being
 * deleted, a sidecar of a pod that finished, whether it succeeded or
 * failed) or a debug container that was left. unknown: no status yet.
 */
export type ContainerState = "ready" | "notReady" | "running" | "waiting" | "error" | "done" | "failed" | "stopped" | "unknown";

export type ContainerRole = "init" | "sidecar" | "main" | "debug";

export interface ContainerSquare {
  name: string;
  role: ContainerRole;
  state: ContainerState;
  /** The kubelet's word for it: CrashLoopBackOff, Completed, OOMKilled. */
  reason?: string;
  exitCode?: number;
  restarts: number;
  /** How it stopped the last time, while it waits to start again or runs again. */
  lastExit?: { reason?: string; exitCode?: number };
}

export interface PodContainers {
  /** Init containers, shown while the pod is starting or one has failed, and sidecars. */
  init: ContainerSquare[];
  main: ContainerSquare[];
  /** Ephemeral containers, which aren't in the pod's ready count. */
  debug: ContainerSquare[];
}

/** The groups in the order they show. */
export const GROUPS = ["init", "main", "debug"] as const;

/** Waiting reasons that only mean "not yet"; any other is a problem. */
const WAITING_TO_START = new Set(["ContainerCreating", "PodInitializing"]);

/** States that need someone to look, worst first. */
const ATTENTION: readonly ContainerState[] = ["error", "failed", "notReady", "waiting", "running", "unknown"];

/** What the pod's own state says about how its containers stop. */
interface PodPhase {
  /** Being deleted: its containers are stopped, so their exit codes say nothing (143 is SIGTERM). */
  deleting: boolean;
  /**
   * Finished, Succeeded or Failed: its sidecars were stopped once the
   * others exited, and the kubelet ignores their codes.
   */
  finished: boolean;
}

function stateOf(role: ContainerRole, s: ContainerStatus | undefined, pod: PodPhase): Pick<ContainerSquare, "state" | "reason" | "exitCode"> {
  const st = s?.state;
  if (st?.running) {
    if (s?.ready) return { state: "ready" };
    // A regular init container is never ready: it runs, then exits; nor is a debug container, which has no probes.
    return { state: role === "init" || role === "debug" ? "running" : "notReady" };
  }
  if (st?.terminated) {
    const code = st.terminated.exitCode ?? 0;
    const expected = pod.deleting || role === "debug" || (role === "sidecar" && pod.finished);
    return { state: code === 0 ? "done" : expected ? "stopped" : "failed", reason: st.terminated.reason || undefined, exitCode: code };
  }
  if (st?.waiting) {
    const reason = st.waiting.reason || undefined;
    return { state: !reason || WAITING_TO_START.has(reason) ? "waiting" : "error", reason };
  }
  return { state: "unknown" };
}

function square(role: ContainerRole, name: string, s: ContainerStatus | undefined, pod: PodPhase): ContainerSquare {
  const last = s?.state?.terminated ? undefined : s?.lastState?.terminated;
  return {
    name,
    role,
    ...stateOf(role, s, pod),
    restarts: s?.restartCount ?? 0,
    ...(last && { lastExit: { reason: last.reason || undefined, exitCode: last.exitCode } }),
  };
}

/**
 * The pod's containers in spec order. Its regular init containers are
 * there only while they matter: while one hasn't finished, or one failed.
 * Sidecars (init containers that keep running) are always there, with
 * the init containers, as they run for as long as the pod does. Debug
 * containers come last.
 */
export function podContainers(pod: PodWithDebug): PodContainers {
  const statuses = pod.status?.containerStatuses ?? [];
  const initStatuses = pod.status?.initContainerStatuses ?? [];
  const debugStatuses = pod.status?.ephemeralContainerStatuses ?? [];
  const find = (list: readonly ContainerStatus[], name: string) => list.find((c) => c.name === name);
  const podPhase = pod.status?.phase;
  const phase: PodPhase = { deleting: !!pod.metadata?.deletionTimestamp, finished: podPhase === "Succeeded" || podPhase === "Failed" };

  const initAll = (pod.spec?.initContainers ?? []).map((c) =>
    square(c.restartPolicy === "Always" ? "sidecar" : "init", c.name, find(initStatuses, c.name), phase));
  const starting = initAll.some((c) => c.role === "init" && c.state !== "done");
  const init = starting ? initAll : initAll.filter((c) => c.role === "sidecar");

  const specs = pod.spec?.containers ?? [];
  // A pod without its spec (a summary from elsewhere) still has its statuses.
  const main = specs.length > 0
    ? specs.map((c) => square("main", c.name, find(statuses, c.name), phase))
    : statuses.map((s) => square("main", s.name, s, phase));
  const debugSpecs = pod.spec?.ephemeralContainers ?? [];
  const debug = debugSpecs.length > 0
    ? debugSpecs.map((c) => square("debug", c.name, find(debugStatuses, c.name), phase))
    : debugStatuses.map((s) => square("debug", s.name, s, phase));
  return { init, main, debug };
}

/**
 * Whether a container is as it should be, so a screen reader needn't hear
 * of it: ready, stopped as expected, or an init, sidecar or debug
 * container that finished. One of the pod's own containers that finished
 * is worth a word ("app: Completed"): the pod's count says it isn't ready.
 */
export function containerFine(c: ContainerSquare): boolean {
  return c.state === "ready" || c.state === "stopped" || (c.state === "done" && c.role !== "main");
}

/** The worst state among containers, for what stands in for those the cap leaves out. */
export function worstState(list: readonly ContainerSquare[]): ContainerState | undefined {
  for (const s of ATTENTION) if (list.some((c) => c.state === s)) return s;
  return list[0]?.state;
}

/** "Running, ready", "Waiting: CrashLoopBackOff", "Error, exit code 1". */
export function containerStateText(c: ContainerSquare): string {
  switch (c.state) {
    case "ready": return t("podContainers.state.ready");
    case "notReady": return t("podContainers.state.notReady");
    case "running": return t("containersCard.running");
    case "waiting":
    case "error": return c.reason ? t("podContainers.state.waitingFor", { reason: c.reason }) : t("containersCard.waiting");
    case "done":
    case "failed": return exitText(c.reason, c.exitCode);
    case "stopped": return t("podContainers.state.stopped", { exit: exitText(c.reason, c.exitCode) });
    case "unknown": return t("containersCard.noStatus");
  }
}

/** "OOMKilled, exit code 137", as the Containers card says it. */
export function exitText(reason: string | undefined, exitCode: number | undefined): string {
  return t("containersCard.exited", { reason: reason || t("containersCard.exitedNoReason"), code: exitCode ?? 0 });
}

/** The container's name with its role when it isn't one of the main containers: "istio-init (init)". */
export function containerName(c: ContainerSquare): string {
  return c.role === "main" ? c.name : t(`podContainers.role.${c.role}`, { name: c.name });
}

/** A container's state in the fewest words, for a name read out: its reason when it has one. */
function shortState(c: ContainerSquare): string {
  if (c.reason) return c.reason;
  return containerStateText(c);
}

/**
 * What the squares say, for a screen reader: "2 of 3 ready; sidecar:
 * CrashLoopBackOff, 14 restarts". The containers that are as they should
 * be go without saying; ready and total are the pod's (the list's "2/3").
 */
export function containersLabel(containers: PodContainers, ready: number, total: number): string {
  const parts = [t("podContainers.readyOf", { ready, total })];
  for (const c of [...containers.init, ...containers.main, ...containers.debug]) {
    if (containerFine(c)) continue;
    const state = shortState(c);
    parts.push(c.restarts > 0
      ? t("podContainers.labelRestarts", { name: containerName(c), state, count: c.restarts })
      : t("podContainers.labelState", { name: containerName(c), state }));
  }
  return parts.join(t("podContainers.separator"));
}

/**
 * Which squares the cap keeps first: those in trouble, then those that
 * run, then those yet to start, then those that have finished.
 */
const RANK: Record<ContainerState, number> = { error: 0, failed: 0, notReady: 1, running: 2, ready: 2, waiting: 3, unknown: 3, done: 4, stopped: 4 };

/**
 * Which squares fit: all of them up to max, else max - 1 and a count of
 * the rest. The ones kept are those that most need looking at, in spec
 * order, so a crash-looping sidecar among nine containers keeps its square.
 */
export function capSquares<T extends ContainerSquare>(containers: Record<(typeof GROUPS)[number], readonly T[]>, max: number): Record<(typeof GROUPS)[number], T[]> & { hidden: T[] } {
  const all = GROUPS.flatMap((g) => containers[g]);
  const keep = all.length <= max ? new Set(all) : new Set(all
    .map((c, i) => ({ c, i }))
    .sort((a, b) => RANK[a.c.state] - RANK[b.c.state] || a.i - b.i)
    .slice(0, Math.max(1, max - 1))
    .map(({ c }) => c));
  return {
    init: containers.init.filter((c) => keep.has(c)),
    main: containers.main.filter((c) => keep.has(c)),
    debug: containers.debug.filter((c) => keep.has(c)),
    hidden: all.filter((c) => !keep.has(c)),
  };
}

interface WithInitContainers { initContainers?: readonly { name: string; restartPolicy?: string }[] }

/**
 * Whether name is a native sidecar (an init container with restartPolicy
 * Always) of obj: a pod, or the pods a workload or CronJob makes.
 */
export function isSidecarIn(obj: unknown, name: string): boolean {
  const o = obj as { spec?: WithInitContainers & { template?: { spec?: WithInitContainers }; jobTemplate?: { spec?: { template?: { spec?: WithInitContainers } } } } } | undefined;
  const spec = o?.spec?.jobTemplate?.spec?.template?.spec ?? o?.spec?.template?.spec ?? o?.spec;
  return spec?.initContainers?.some((c) => c.name === name && c.restartPolicy === "Always") ?? false;
}

/** A problem's container as the lists name it: "proxy (sidecar)" for a native sidecar. */
export function problemContainerName(obj: unknown, name: string): string {
  return isSidecarIn(obj, name) ? t("podContainers.role.sidecar", { name }) : name;
}

