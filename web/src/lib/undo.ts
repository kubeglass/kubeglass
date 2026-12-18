// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Undoing a delete or a scale from an object's page (UndoToast). A delete
 * is undone by creating the object again from its YAML, which works only
 * for kinds whose YAML is all there is to them, and only once the object
 * is gone: one still being deleted (its grace period, a finalizer) would
 * take an apply as a change to itself and go anyway. A scale is undone by
 * setting the replicas back through the scale subresource, without
 * touching the rest of the object.
 */
import { load } from "js-yaml";

import { currentRegistry } from "@/kinds/registry";
import { apiClient, ApiError } from "@/lib/api";
import { holdingFinalizers } from "@/lib/kube-objects";
import { dockObjectPath } from "@/lib/terminal/dock";
import { objectYaml } from "@/lib/yaml-edit";

interface OwnerRef {
  apiVersion?: string;
  kind?: string;
  name?: string;
  uid?: string;
  controller?: boolean;
}

export interface UndoObject {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: OwnerRef[];
    deletionTimestamp?: string;
    [key: string]: unknown;
  };
  spec?: Record<string, unknown>;
  data?: Record<string, unknown>;
  stringData?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Kinds that are more than their YAML: a Namespace takes everything in it along, a PVC its volume's data. */
const NOT_RECREATABLE = new Set(["Namespace", "PersistentVolumeClaim"]);

/**
 * Whether a deleted obj of kind can come back from its YAML: not a
 * Namespace or a PVC, not an object a controller owns (a Deployment's
 * pods, a CronJob's Jobs: the controller makes new ones), not one with
 * finalizers that may hold it for good, and not a Secret unless the page has every value (the YAML
 * tab shows them REDACTED).
 */
export function recreatable(kind: string, obj: UndoObject | undefined): boolean {
  if (!obj || NOT_RECREATABLE.has(kind)) return false;
  if (obj.metadata?.ownerReferences?.some((o) => o.controller)) return false;
  // It stays until whatever added them removes them, which may be never; the
  // finalizers Kubernetes removes itself are what restoreDeleted waits out.
  if (holdingFinalizers(obj).length > 0) return false;
  if (kind === "Secret") {
    const values = [...Object.values(obj.data ?? {}), ...Object.values(obj.stringData ?? {})];
    if (values.some((v) => v === "REDACTED" || v === "")) return false;
    if (obj.metadata?.annotations?.["kubectl.kubernetes.io/last-applied-configuration"]?.includes("REDACTED")) return false;
  }
  return true;
}

/** Labels the Job controller gives a Job's pods from the Job's uid. */
const JOB_UID_LABELS = ["controller-uid", "batch.kubernetes.io/controller-uid"];

/**
 * obj as it can be created again: without what the API server set on the
 * object that was (uid, resourceVersion, timestamps, managedFields, status),
 * a Job without the selector of the old Job's uid, a Service without its
 * old cluster IP (someone may have it now) and a pod without debug
 * containers (they can't be set on create).
 */
export function forRecreate(obj: UndoObject): UndoObject {
  const out = structuredClone(obj);
  delete out.status;
  if (out.metadata) {
    for (const k of ["uid", "resourceVersion", "creationTimestamp", "managedFields", "generation", "deletionTimestamp", "deletionGracePeriodSeconds", "selfLink"]) {
      delete out.metadata[k];
    }
  }
  const spec = out.spec as { manualSelector?: boolean; selector?: unknown; template?: { metadata?: { labels?: Record<string, string> } }; clusterIP?: string; clusterIPs?: unknown; ephemeralContainers?: unknown } | undefined;
  if (out.kind === "Job" && spec && !spec.manualSelector) {
    delete spec.selector;
    const labels = spec.template?.metadata?.labels;
    if (labels) for (const l of JOB_UID_LABELS) delete labels[l];
  }
  if (out.kind === "Service" && spec && spec.clusterIP !== "None") {
    delete spec.clusterIP;
    delete spec.clusterIPs;
  }
  if (out.kind === "Pod" && spec) delete spec.ephemeralContainers;
  return out;
}

/** The YAML to keep for undoing the delete of obj, or undefined when it can't be undone. */
export function deleteUndoSnapshot(kind: string, obj: UndoObject | undefined): string | undefined {
  return obj && recreatable(kind, obj) ? objectYaml(forRecreate(obj)) : undefined;
}

/** How long an undo waits for an object still being deleted to go. */
export const WAIT_FOR_GONE_MS = 90_000;
const POLL_MS = 1000;

export type RestoreOutcome =
  | { kind: "restored" }
  /** It is there again, made by someone or something else: nothing was changed. */
  | { kind: "exists" }
  /** Still being deleted when the wait ran out. */
  | { kind: "stillDeleting"; seconds: number }
  /** Created, but not there afterward (or being deleted again). */
  | { kind: "notThere" }
  | { kind: "canceled" };

/** The object at path, or null when there is none. */
async function readObject(path: string, cluster: string, signal?: AbortSignal): Promise<UndoObject | null> {
  try {
    const res = await apiClient.get<{ data?: UndoObject }>(path, { cluster, signal });
    return res?.data ?? null;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** obj without the owner references whose owner is gone: the garbage collector would delete it again at once. */
async function withLiveOwners(obj: UndoObject, cluster: string, signal?: AbortSignal): Promise<UndoObject> {
  const refs = obj.metadata?.ownerReferences;
  if (!refs?.length) return obj;
  const kept: OwnerRef[] = [];
  for (const ref of refs) {
    const k = ref.kind ? currentRegistry().forObject(ref.apiVersion, ref.kind) : undefined;
    // An owner of a kind this cluster doesn't list here is left as it is.
    if (!k || !ref.name) {
      kept.push(ref);
      continue;
    }
    const path = dockObjectPath({ plural: k.resource, group: k.group, namespace: k.namespaced ? obj.metadata?.namespace : undefined, name: ref.name, kind: ref.kind ?? "" });
    const owner = await readObject(path, cluster, signal).catch(() => undefined);
    if (owner === undefined || (owner && (!ref.uid || owner.metadata?.uid === ref.uid))) kept.push(ref);
  }
  const out = structuredClone(obj);
  if (out.metadata) {
    if (kept.length) out.metadata.ownerReferences = kept;
    else delete out.metadata.ownerReferences;
  }
  return out;
}

/**
 * Creates the deleted object again from snapshot (deleteUndoSnapshot), on
 * cluster, once the object at path is gone. While it is still being
 * deleted, onWaiting is called and the undo waits, up to
 * WAIT_FOR_GONE_MS, or until signal aborts. Restored means the object is
 * there afterward and not being deleted.
 */
export async function restoreDeleted(path: string, snapshot: string, cluster: string, opts: { signal?: AbortSignal; onWaiting?: () => void; now?: () => number } = {}): Promise<RestoreOutcome> {
  const { signal, onWaiting } = opts;
  const now = opts.now ?? Date.now;
  const started = now();
  for (;;) {
    const current = await readObject(path, cluster, signal);
    if (signal?.aborted) return { kind: "canceled" };
    if (!current) break;
    if (!current.metadata?.deletionTimestamp) return { kind: "exists" };
    if (now() - started >= WAIT_FOR_GONE_MS) return { kind: "stillDeleting", seconds: Math.round(WAIT_FOR_GONE_MS / 1000) };
    onWaiting?.();
    await sleep(POLL_MS, signal);
    if (signal?.aborted) return { kind: "canceled" };
  }
  const obj = await withLiveOwners(load(snapshot) as UndoObject, cluster, signal);
  if (signal?.aborted) return { kind: "canceled" };
  await apiClient.post("/api/v1/apply", { yaml: objectYaml(obj) }, { retries: 0, cluster });
  const after = await readObject(path, cluster);
  return after && !after.metadata?.deletionTimestamp ? { kind: "restored" } : { kind: "notThere" };
}

/** Sets a workload's replicas back through its scale subresource (path: its .../scale). */
export async function scaleBack(path: string, replicas: number, cluster: string): Promise<void> {
  await apiClient.put(path, { replicas }, { retries: 0, cluster });
}
