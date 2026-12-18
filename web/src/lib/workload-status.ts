// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Status and health of workloads, shared by the lists and the detail page
 * so both say the same thing about the same object.
 */
import { type PodProblem, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";

interface DeploymentLike {
  spec?: { replicas?: number };
  status?: {
    readyReplicas?: number;
    updatedReplicas?: number;
    conditions?: { type?: string; reason?: string }[];
  };
}

/**
 * A Deployment's state: "Available", "Progressing" while a rollout replaces
 * or starts pods, "NotReady" when the pods of a finished rollout aren't
 * ready, and "Degraded" when the rollout passed its progress deadline.
 */
export function deploymentStatus(d: DeploymentLike): string {
  const desired = d.spec?.replicas ?? 1;
  const ready = d.status?.readyReplicas ?? 0;
  const updated = d.status?.updatedReplicas ?? 0;
  const conditions = d.status?.conditions ?? [];
  if (conditions.some((c) => c.type === "Progressing" && c.reason === "ProgressDeadlineExceeded")) return "Degraded";
  if (ready >= desired && updated >= desired) return "Available";
  if (updated < desired) return "Progressing";
  // Every pod has the new template; until the rollout is done they may just be starting.
  if (conditions.some((c) => c.type === "Progressing" && c.reason === "ReplicaSetUpdated")) return "Progressing";
  return "NotReady";
}

/** A StatefulSet's state. One scaled to zero is Ready: nothing is meant to run. */
export function statefulSetStatus(s: { spec?: { replicas?: number }; status?: { readyReplicas?: number } }): string {
  const desired = s.spec?.replicas ?? 1;
  const ready = s.status?.readyReplicas ?? 0;
  if (ready >= desired) return "Ready";
  return ready > 0 ? "Progressing" : "NotReady";
}

/** A DaemonSet's state. One no node matches is Ready: nothing is meant to run. */
export function daemonSetStatus(d: { status?: { desiredNumberScheduled?: number; numberReady?: number } }): string {
  const desired = d.status?.desiredNumberScheduled ?? 0;
  const ready = d.status?.numberReady ?? 0;
  if (ready >= desired) return "Ready";
  return ready > 0 ? "Progressing" : "NotReady";
}

export type Health = "ok" | "warning" | "error";

const OK = new Set(["running", "available", "ready", "active", "inactive", "complete", "completed", "succeeded", "suspended", "new", "empty"]);
const ERROR = new Set(["failed", "degraded", "notready", "error"]);

/**
 * Whether a list row needs attention. Pods go by their problem (see
 * lib/pod-status), so a pod that is starting normally is fine; other kinds
 * go by the status their list shows.
 */
export function workloadHealth(row: { kind: string; status: string; problem?: PodProblem | "" }): Health {
  if (row.kind === "Pod") {
    if (!row.problem) return "ok";
    return SEVERE_POD_PROBLEMS.has(row.problem) ? "error" : "warning";
  }
  const s = row.status.toLowerCase();
  if (OK.has(s)) return "ok";
  if (ERROR.has(s)) return "error";
  return "warning";
}
