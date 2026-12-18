// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a delete takes with it: the objects the garbage collector removes
 * after their owner, found by owner reference. A Deployment's ReplicaSets
 * and their pods, a CronJob's Jobs and their pods, a StatefulSet's pods
 * (and its claims, which it owns only when its retention policy deletes
 * them with it).
 */
import { apiClient } from "@/lib/api";

/** The object being deleted, as the delete dialog needs it. */
export interface OwnerTarget {
  kind: string;
  group: string;
  namespace: string;
  name: string;
  uid: string;
  /** spec.selector.matchLabels: narrows the pod list to the owner's. */
  selector?: Record<string, string>;
  /** The cluster it is on, in a list of several; the current one without. */
  cluster?: string;
}

export interface Dependents {
  kind: string;
  names: string[];
}

interface Owned {
  metadata: { name: string; uid?: string; ownerReferences?: { uid?: string; kind?: string; name?: string }[] };
}

interface OwnerKey { uid?: string; kind: string; name: string }

/** Whether a reference points at one of the owners: by UID, or by kind and name in the namespace. */
function ownedBy(o: Owned, owners: readonly OwnerKey[]): boolean {
  return !!o.metadata.ownerReferences?.some((r) => owners.some((w) => (r.uid && r.uid === w.uid) || (r.kind === w.kind && r.name === w.name)));
}

/** The resources owned directly, then those owned by them. */
const CHAINS: Record<string, { group: string; version: string; resource: string; kind: string }[]> = {
  "apps/Deployment": [{ group: "apps", version: "v1", resource: "replicasets", kind: "ReplicaSet" }, { group: "", version: "v1", resource: "pods", kind: "Pod" }],
  "apps/StatefulSet": [{ group: "", version: "v1", resource: "pods", kind: "Pod" }],
  "apps/DaemonSet": [{ group: "", version: "v1", resource: "pods", kind: "Pod" }],
  "apps/ReplicaSet": [{ group: "", version: "v1", resource: "pods", kind: "Pod" }],
  "batch/Job": [{ group: "", version: "v1", resource: "pods", kind: "Pod" }],
  "batch/CronJob": [{ group: "batch", version: "v1", resource: "jobs", kind: "Job" }, { group: "", version: "v1", resource: "pods", kind: "Pod" }],
};

/** Whether deleting an object of this kind takes other objects with it. */
export function ownsObjects(kind: string, group: string): boolean {
  return !!CHAINS[`${group}/${kind}`];
}

const selectorText = (s: Record<string, string> | undefined) => Object.entries(s ?? {}).map(([k, v]) => `${k}=${v}`).join(",");

/**
 * Walks the owner references down from the target, one list per step.
 * Pods are listed with the owner's selector, so only its own come back.
 */
export async function findDependents(target: OwnerTarget, signal?: AbortSignal): Promise<Dependents[]> {
  const chain = CHAINS[`${target.group}/${target.kind}`] ?? [];
  const found: Dependents[] = [];
  let owners: OwnerKey[] = [{ uid: target.uid, kind: target.kind, name: target.name }];
  for (const step of chain) {
    if (owners.length === 0) break;
    const q = new URLSearchParams({ namespace: target.namespace });
    if (step.resource === "pods" && target.selector && target.kind !== "CronJob") q.set("labelSelector", selectorText(target.selector));
    const res = await apiClient.get<{ data?: Owned[] }>(`/api/v1/objects/${step.group || "_core"}/${step.version}/${step.resource}?${q}`, { signal, cluster: target.cluster });
    const owned = (res?.data ?? []).filter((o) => ownedBy(o, owners));
    if (owned.length > 0) found.push({ kind: step.kind, names: owned.map((o) => o.metadata.name).sort() });
    owners = owned.map((o) => ({ uid: o.metadata.uid, kind: step.kind, name: o.metadata.name }));
  }
  if (target.kind === "StatefulSet") {
    const res = await apiClient.get<{ data?: Owned[] }>(`/api/v1/objects/_core/v1/persistentvolumeclaims?namespace=${encodeURIComponent(target.namespace)}`, { signal, cluster: target.cluster });
    const claims = (res?.data ?? []).filter((o) => ownedBy(o, [{ uid: target.uid, kind: target.kind, name: target.name }]));
    if (claims.length > 0) found.push({ kind: "PersistentVolumeClaim", names: claims.map((o) => o.metadata.name).sort() });
  }
  return found;
}
