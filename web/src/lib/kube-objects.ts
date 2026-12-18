// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";

/**
 * Annotations removed from cached list items. They can be large and are never
 * shown in lists; the detail and YAML views fetch the full object.
 */
const HEAVY_ANNOTATIONS = [
  "kubectl.kubernetes.io/last-applied-configuration",
  "control-plane.alpha.kubernetes.io/leader",
];

interface HasMetadata {
  metadata?: unknown;
}

interface SlimmableMetadata {
  managedFields?: unknown;
  annotations?: Record<string, string>;
}

/**
 * Returns a copy of a Kubernetes object without `metadata.managedFields` and
 * the heavy annotations above. managedFields is server-side apply bookkeeping
 * and is often half of an object's size. The input is never mutated, and it is
 * returned as-is when there is nothing to remove.
 */
export function slimKubeObject<T extends HasMetadata>(obj: T): T {
  const meta = obj.metadata;
  if (!meta || typeof meta !== "object") return obj;

  const { managedFields, annotations, ...rest } = meta as SlimmableMetadata;
  const heavyKeys = annotations ? HEAVY_ANNOTATIONS.filter((key) => key in annotations) : [];
  if (managedFields === undefined && heavyKeys.length === 0) return obj;

  const slimMeta: SlimmableMetadata = { ...rest };
  if (annotations) {
    slimMeta.annotations = { ...annotations };
    for (const key of heavyKeys) delete slimMeta.annotations[key];
  }
  return { ...obj, metadata: slimMeta };
}

/** Applies {@link slimKubeObject} to every item in a list. */
export function slimKubeList<T extends HasMetadata>(items: T[]): T[] {
  return items.map(slimKubeObject);
}

/** The object's API kind, such as "Deployment", when the response included it. */
export function apiKindOf(obj: unknown): string | undefined {
  const kind = (obj as { kind?: unknown } | null | undefined)?.kind;
  return typeof kind === "string" && kind !== "" ? kind : undefined;
}

/**
 * The UID an object's events name, to tell them from those of an earlier
 * object of its name: a mirror pod's are its static pod's, whose UID is in
 * the kubernetes.io/config.mirror annotation, as kubectl describe reads it.
 */
export function eventsUID(obj: unknown): string | undefined {
  const meta = (obj as { metadata?: { uid?: unknown; annotations?: Record<string, string> } } | null | undefined)?.metadata;
  // Only mirror pods have the annotation.
  const uid = meta?.annotations?.["kubernetes.io/config.mirror"] || meta?.uid;
  return typeof uid === "string" && uid !== "" ? uid : undefined;
}

/**
 * What to say over an object's YAML when it can't be applied back: a
 * ConfigMap or Secret marked immutable keeps its data as it is, so it
 * changes only as a new object. Undefined for any other object.
 */
export function immutableNote(obj: unknown, kind = apiKindOf(obj)): string | undefined {
  const o = obj as { apiVersion?: unknown; immutable?: unknown } | null | undefined;
  if (o?.immutable !== true || (o.apiVersion !== undefined && o.apiVersion !== "v1")) return undefined;
  if (kind === "ConfigMap") return t("yamlEditor.immutableConfigMap");
  if (kind === "Secret") return t("yamlEditor.immutableSecret");
  return undefined;
}

/** The finalizers that keep obj after its delete, until whatever added them removes them. */
export function finalizersOf(obj: unknown): string[] {
  const f = (obj as { metadata?: { finalizers?: unknown } } | null | undefined)?.metadata?.finalizers;
  return Array.isArray(f) ? f.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Finalizers Kubernetes's own controllers remove by themselves once what
 * they wait for is done, as internal/podstatus.SelfClearingFinalizers lists
 * them: an object held only by these goes by itself, and removing one by
 * hand can lose data in use (a claim's, a volume's).
 */
export const SELF_CLEARING_FINALIZERS: ReadonlySet<string> = new Set([
  "kubernetes.io/pvc-protection",
  "kubernetes.io/pv-protection",
  "foregroundDeletion",
  "orphan",
  "batch.kubernetes.io/job-tracking",
  "service.kubernetes.io/load-balancer-cleanup",
  "kubernetes",
  "customresourcecleanup.apiextensions.k8s.io",
  "resource.kubernetes.io/delete-protection",
]);

/** The finalizers of obj no Kubernetes controller removes by itself: those that may hold it for good. */
export function holdingFinalizers(obj: unknown): string[] {
  return finalizersOf(obj).filter((f) => !SELF_CLEARING_FINALIZERS.has(f));
}

/** What the deletion of obj waits for, among the finalizers Kubernetes removes itself; the first that says. */
export type DeletionWait = "pods" | "claim" | "dependents" | "loadBalancer" | "customResources";
const WAITS: [string, DeletionWait][] = [
  ["kubernetes.io/pvc-protection", "pods"],
  ["kubernetes.io/pv-protection", "claim"],
  ["foregroundDeletion", "dependents"],
  ["service.kubernetes.io/load-balancer-cleanup", "loadBalancer"],
  ["customresourcecleanup.apiextensions.k8s.io", "customResources"],
];
export function deletionWait(obj: unknown): DeletionWait | undefined {
  const f = finalizersOf(obj);
  return WAITS.find(([name]) => f.includes(name))?.[1];
}
