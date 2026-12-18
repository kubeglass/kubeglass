// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Helm release's manifest (helm get manifest, or a dry run's): its
 * objects, each with the template it came from, and which objects an
 * upgrade adds, changes or removes.
 */
import { load } from "js-yaml";

import { appIdentity, type Application } from "./applications";
import { sameValue } from "./helm-values";

export interface HelmObject {
  /**
   * kind/namespace/name, the same across chart versions that move an
   * object to a new apiVersion or start naming the release's namespace.
   */
  key: string;
  apiVersion: string;
  kind: string;
  name: string;
  namespace?: string;
  /** The template, "podinfo/templates/deployment.yaml". */
  source?: string;
  /** Hook events ("pre-install") for a hook. */
  hook?: string[];
  object: Record<string, unknown>;
}

const SEPARATOR = /^---\s*$/m;
const SOURCE = /^# Source: (.+)$/m;

/**
 * The objects of a manifest; documents that aren't objects are left out.
 * Helm puts objects without a namespace in the release's, namespace.
 */
export function helmObjects(manifest: string, hook?: string[], namespace?: string): HelmObject[] {
  const out: HelmObject[] = [];
  for (const doc of manifest.split(SEPARATOR)) {
    if (!doc.trim()) continue;
    let v: unknown;
    try {
      v = load(doc);
    } catch {
      continue;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const object = v as Record<string, unknown>;
    const meta = (object.metadata ?? {}) as { name?: unknown; namespace?: unknown };
    const kind = typeof object.kind === "string" ? object.kind : "";
    const name = typeof meta.name === "string" ? meta.name : "";
    const objectNamespace = typeof meta.namespace === "string" ? meta.namespace : undefined;
    out.push({
      key: `${kind}/${objectNamespace ?? namespace ?? ""}/${name}`,
      apiVersion: typeof object.apiVersion === "string" ? object.apiVersion : "",
      kind,
      name,
      namespace: objectNamespace,
      source: SOURCE.exec(doc)?.[1]?.trim(),
      hook,
      object,
    });
  }
  return out;
}

/** The kinds an application is made of (lib/applications). */
const WORKLOAD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "CronJob"]);

/**
 * Where a release's application is, by its manifest: its name, where it
 * comes from as its workloads say (appIdentity, with the annotations Helm
 * adds as it installs them), and the namespaces of its workloads, the
 * release's own first. A release Flux's helm-controller installed has Flux's
 * labels on its workloads (the stored manifest is post-rendered), so its
 * application is Flux's. Undefined for a release with no workloads (CRDs or
 * ConfigMaps alone), which has no application.
 */
export function releaseApplication(manifest: string, release: { name: string; namespace: string }): Pick<Application, "namespace" | "name" | "source" | "namespaces"> | undefined {
  const workloads = helmObjects(manifest, undefined, release.namespace).filter((o) => WORKLOAD_KINDS.has(o.kind));
  if (workloads.length === 0) return undefined;
  const ns = (o: HelmObject) => o.namespace ?? release.namespace;
  const namespaces = [...new Set(workloads.map(ns))].sort((a, b) => Number(b === release.namespace) - Number(a === release.namespace) || a.localeCompare(b));
  const first = workloads.find((o) => ns(o) === namespaces[0]) ?? workloads[0]!;
  const meta = (first.object.metadata ?? {}) as { labels?: Record<string, string>; annotations?: Record<string, string> };
  const { source } = appIdentity({
    name: first.name, namespace: ns(first), labels: meta.labels,
    annotations: { ...meta.annotations, "meta.helm.sh/release-name": release.name, "meta.helm.sh/release-namespace": release.namespace },
  });
  return { namespace: namespaces[0]!, name: release.name, source, namespaces };
}

export interface ManifestDiff {
  added: HelmObject[];
  changed: HelmObject[];
  removed: HelmObject[];
  unchanged: number;
}

/** An object as Helm applies it: in the release's namespace when it names none. */
function placed(o: HelmObject, namespace?: string): Record<string, unknown> {
  if (o.namespace !== undefined || !namespace) return o.object;
  return { ...o.object, metadata: { ...(o.object.metadata as Record<string, unknown> | undefined), namespace } };
}

/**
 * Which objects after adds, changes and removes compared with before,
 * both installed in namespace.
 */
export function manifestDiff(before: string, after: string, namespace?: string): ManifestDiff {
  const old = new Map(helmObjects(before, undefined, namespace).map((o) => [o.key, o]));
  const diff: ManifestDiff = { added: [], changed: [], removed: [], unchanged: 0 };
  for (const o of helmObjects(after, undefined, namespace)) {
    const prev = old.get(o.key);
    old.delete(o.key);
    if (!prev) diff.added.push(o);
    else if (!sameValue(placed(prev, namespace), placed(o, namespace))) diff.changed.push(o);
    else diff.unchanged++;
  }
  diff.removed = [...old.values()];
  return diff;
}

