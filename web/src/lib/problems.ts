// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The problems KubeGlass names, and the workload a pod belongs to, under
 * which pods with the same problem are grouped (ten crashing replicas of
 * one Deployment are one entry).
 */
import type { PodLike, PodProblem } from "@/lib/pod-status";

export type ProblemCode = PodProblem | "NodeNotReady" | "NodePressure" | "RolloutStuck";

interface OwnedPod extends PodLike {
  metadata?: PodLike["metadata"] & {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
    ownerReferences?: readonly { kind?: string; name?: string; controller?: boolean }[];
  };
}

/** The workload that owns a pod: a ReplicaSet's pods belong to its Deployment. */
export function podOwner(pod: OwnedPod): { kind: string; name: string } {
  const ref = pod.metadata?.ownerReferences?.find((r) => r.controller) ?? pod.metadata?.ownerReferences?.[0];
  const name = pod.metadata?.name ?? "";
  if (!ref?.kind || !ref.name) return { kind: "Pod", name };
  if (ref.kind === "ReplicaSet") {
    const hash = pod.metadata?.labels?.["pod-template-hash"];
    if (hash && ref.name.endsWith(`-${hash}`)) return { kind: "Deployment", name: ref.name.slice(0, -hash.length - 1) };
  }
  return { kind: ref.kind, name: ref.name };
}
