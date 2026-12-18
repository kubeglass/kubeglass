// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Scales and restarts KubeGlass asked for, until the workload's status says
 * they are done: the Rollout card shows "Scaling to 5 · 3 of 5 ready" or
 * "Replacing pods · 1 of 3" in between, instead of the old numbers until
 * the next watch event.
 */
import { useEffect, useSyncExternalStore } from "react";

import { t } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

export interface PendingRollout {
  action: "scale" | "restart";
  /** The replica count asked for. */
  replicas: number;
  /** metadata.generation before the change: the controller has to report a later one. */
  generation: number;
  at: number;
}

/** A change no status confirms in this long is dropped (the page shows what the status says). */
const GIVE_UP_MS = 15 * 60_000;

const pending = new Map<string, PendingRollout>();
const listeners = new Set<() => void>();
// By cluster too: a list of several can scale a same-named workload on another one.
const keyOf = (cluster: string, kind: string, namespace: string, name: string) => `${cluster}\u0000${kind}/${namespace}/${name}`;

function emit() {
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Notes a change asked for on a workload of cluster (the current one without). */
export function markPending(kind: string, namespace: string, name: string, p: Omit<PendingRollout, "at">, cluster?: string): void {
  pending.set(keyOf(cluster ?? useAppStore.getState().currentContext, kind, namespace, name), { ...p, at: Date.now() });
  emit();
}

function clearPending(key: string, entry: PendingRollout): void {
  if (pending.get(key) !== entry) return;
  pending.delete(key);
  emit();
}

interface WorkloadLike {
  metadata?: { generation?: number };
  spec?: { replicas?: number; paused?: boolean; updateStrategy?: { type?: string } };
  status?: {
    observedGeneration?: number;
    replicas?: number;
    readyReplicas?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
  };
}

export interface RolloutProgress {
  /** "Scaling to 5 · 3 of 5 ready" */
  text: string;
  done: number;
  total: number;
}

/**
 * How far a scale or restart has come, or undefined once the status shows
 * it finished: the controller saw the new generation and every pod is
 * there and ready (for a restart, every pod is of the new template).
 */
export function rolloutProgress(obj: WorkloadLike | undefined, p: PendingRollout, now = Date.now()): RolloutProgress | undefined {
  if (!obj || now - p.at > GIVE_UP_MS) return undefined;
  const generation = obj.metadata?.generation ?? 0;
  const seen = generation > p.generation && (obj.status?.observedGeneration ?? 0) >= generation;
  const st = obj.status ?? {};
  const ready = st.readyReplicas ?? 0;
  const total = st.replicas ?? 0;
  if (p.action === "scale") {
    if (seen && ready === p.replicas && total === p.replicas) return undefined;
    // A later change of the count (an autoscaler reverting it, someone
    // else's scale) replaced the one asked for: the status is what counts now.
    if (generation > p.generation && obj.spec?.replicas !== undefined && obj.spec.replicas !== p.replicas) return undefined;
    // Scaling down: the pods still to stop.
    if (total > p.replicas) return { text: t("rolloutPending.scalingDown", { replicas: p.replicas, running: total }), done: p.replicas, total };
    const up = Math.min(ready, p.replicas);
    return { text: t("rolloutPending.scaling", { replicas: p.replicas, ready: up }), done: up, total: p.replicas };
  }
  // A paused Deployment makes no new ReplicaSet, and an OnDelete
  // StatefulSet replaces a pod only when it is deleted: neither rolls the
  // restart out by itself, and their pages say so.
  if (obj.spec?.paused || obj.spec?.updateStrategy?.type === "OnDelete") return undefined;
  const desired = obj.spec?.replicas ?? p.replicas;
  const updated = st.updatedReplicas ?? 0;
  const available = st.availableReplicas ?? ready;
  const replaced = seen ? Math.min(updated, available, desired) : 0;
  if (seen && updated === desired && available >= desired && total === desired) return undefined;
  return { text: t("rolloutPending.replacing", { done: replaced, total: desired }), done: replaced, total: desired };
}

/** The progress of the change asked for on this workload of the current cluster, if one is under way; dropped once done. */
export function usePendingRollout(kind: string, namespace: string, name: string, obj: object | undefined): RolloutProgress | undefined {
  const cluster = useAppStore((s) => s.currentContext);
  const key = keyOf(cluster, kind, namespace, name);
  const entry = useSyncExternalStore(subscribe, () => pending.get(key));
  const progress = entry ? rolloutProgress(obj, entry) : undefined;
  const finished = !!entry && !progress;
  useEffect(() => {
    if (finished && entry) clearPending(key, entry);
  }, [finished, entry, key]);
  return progress;
}
