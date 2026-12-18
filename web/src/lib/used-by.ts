// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What uses a ConfigMap, Secret, PersistentVolumeClaim, ServiceAccount or
 * Service: the reverse of the references a pod spec makes, in the pods that
 * run and in the pod templates of the workloads that make them. Pods are
 * grouped under the workload that owns them, so a Deployment scaled to 0, a
 * suspended Job or a CronJob between runs still counts.
 */
import { podOwner } from "@/lib/problems";

export type UsedByKind = "ConfigMap" | "Secret" | "PersistentVolumeClaim" | "ServiceAccount" | "Service";

/** How something refers to the target. */
type UsedByVia = "volume" | "volumeClaimTemplate" | "env" | "envFrom" | "imagePullSecret" | "serviceAccount" | "selector" | "tls" | "backend";

interface UsedByEntry {
  kind: string;
  name: string;
  namespace: string;
  via: UsedByVia[];
  /** Pods of this workload that refer to the target; 0 for non-pod users such as Ingresses, and for workloads that run none. */
  pods: number;
  /** A workload whose pod template refers to the target, whether or not any of its pods run. */
  template?: boolean;
  /** Such a workload with no pod running at all (scaled to 0, a CronJob between runs), not just none that refers yet. */
  idle?: boolean;
}

interface ContainerLike {
  env?: { valueFrom?: { configMapKeyRef?: { name?: string }; secretKeyRef?: { name?: string } } }[];
  envFrom?: { configMapRef?: { name?: string }; secretRef?: { name?: string } }[];
}

interface ProjectionLike {
  configMap?: { name?: string };
  secret?: { name?: string };
}

interface PodSpecLike {
  serviceAccountName?: string;
  imagePullSecrets?: { name?: string }[];
  volumes?: {
    configMap?: { name?: string };
    secret?: { secretName?: string };
    persistentVolumeClaim?: { claimName?: string };
    projected?: { sources?: ProjectionLike[] };
  }[];
  containers?: ContainerLike[];
  initContainers?: ContainerLike[];
}

interface ObjectMetaLike {
  name?: string;
  namespace?: string;
  labels?: Record<string, string>;
  ownerReferences?: { kind?: string; name?: string; controller?: boolean }[];
}

export interface UsedByPod {
  metadata?: ObjectMetaLike;
  spec?: PodSpecLike;
}

/** The workload kinds whose pod templates are read. */
export const TEMPLATE_KINDS = ["Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

type PodTemplateLike = { metadata?: { labels?: Record<string, string> }; spec?: PodSpecLike };

/** A Deployment, StatefulSet, DaemonSet, Job or CronJob, as listed. */
export interface UsedByWorkload {
  kind: TemplateKind;
  metadata?: ObjectMetaLike;
  spec?: {
    template?: PodTemplateLike;
    jobTemplate?: { spec?: { template?: PodTemplateLike } };
    volumeClaimTemplates?: { metadata?: { name?: string } }[];
  };
}

export interface UsedByIngress {
  metadata?: { name?: string; namespace?: string };
  spec?: {
    tls?: { secretName?: string }[];
    defaultBackend?: { service?: { name?: string } };
    rules?: { http?: { paths?: { backend?: { service?: { name?: string } } }[] } }[];
  };
}

/** How a pod, or a pod template, with these labels and spec refers to the target. */
function specRefs(spec: PodSpecLike, labels: Record<string, string>, kind: UsedByKind, name: string, selector?: Record<string, string>): UsedByVia[] {
  const via = new Set<UsedByVia>();
  const containers = [...(spec.containers ?? []), ...(spec.initContainers ?? [])];
  switch (kind) {
    case "ConfigMap":
      if (spec.volumes?.some((v) => v.configMap?.name === name || v.projected?.sources?.some((p) => p.configMap?.name === name))) via.add("volume");
      if (containers.some((c) => c.env?.some((e) => e.valueFrom?.configMapKeyRef?.name === name))) via.add("env");
      if (containers.some((c) => c.envFrom?.some((e) => e.configMapRef?.name === name))) via.add("envFrom");
      break;
    case "Secret":
      if (spec.volumes?.some((v) => v.secret?.secretName === name || v.projected?.sources?.some((p) => p.secret?.name === name))) via.add("volume");
      if (containers.some((c) => c.env?.some((e) => e.valueFrom?.secretKeyRef?.name === name))) via.add("env");
      if (containers.some((c) => c.envFrom?.some((e) => e.secretRef?.name === name))) via.add("envFrom");
      if (spec.imagePullSecrets?.some((s) => s.name === name)) via.add("imagePullSecret");
      break;
    case "PersistentVolumeClaim":
      if (spec.volumes?.some((v) => v.persistentVolumeClaim?.claimName === name)) via.add("volume");
      break;
    case "ServiceAccount":
      if ((spec.serviceAccountName || "default") === name) via.add("serviceAccount");
      break;
    case "Service": {
      if (selector && Object.keys(selector).length > 0 && Object.entries(selector).every(([k, v]) => labels[k] === v)) via.add("selector");
      break;
    }
  }
  return [...via];
}

function templateOf(w: UsedByWorkload): PodTemplateLike | undefined {
  return w.kind === "CronJob" ? w.spec?.jobTemplate?.spec?.template : w.spec?.template;
}

/** Whether claim is one a StatefulSet's volumeClaimTemplate made: <template>-<set>-<ordinal>. */
function isClaimOf(claim: string, template: string | undefined, set: string): boolean {
  const prefix = `${template}-${set}-`;
  return !!template && claim.startsWith(prefix) && /^\d+$/.test(claim.slice(prefix.length));
}

/** The CronJob that made a Job, from its owner reference. */
function cronJobOf(job: UsedByWorkload): string | undefined {
  return job.metadata?.ownerReferences?.find((r) => r.kind === "CronJob" && r.name)?.name;
}

/**
 * Everything in the target's namespace that refers to it: running pods,
 * grouped under their workload, the workloads whose templates refer to it,
 * and Ingresses. For a Service, pass its selector: the pods it routes to,
 * and the workloads whose pods it would, "use" it. A Job a CronJob made
 * counts as the CronJob.
 */
export function usedBy(
  target: { kind: UsedByKind; name: string; namespace: string; selector?: Record<string, string> },
  pods: readonly UsedByPod[],
  ingresses: readonly UsedByIngress[] = [],
  workloads: readonly UsedByWorkload[] = [],
): UsedByEntry[] {
  const inNamespace = (m?: ObjectMetaLike) => (m?.namespace ?? "") === target.namespace;
  const jobParent = new Map<string, string>();
  for (const w of workloads) {
    const cron = w.kind === "Job" && inNamespace(w.metadata) ? cronJobOf(w) : undefined;
    if (cron) jobParent.set(w.metadata?.name ?? "", cron);
  }
  const byOwner = new Map<string, UsedByEntry>();
  const entryFor = (kind: string, name: string) => {
    const key = `${kind}/${name}`;
    let entry = byOwner.get(key);
    if (!entry) byOwner.set(key, (entry = { kind, name, namespace: target.namespace, via: [], pods: 0 }));
    return entry;
  };
  const add = (entry: UsedByEntry, via: UsedByVia[]) => {
    for (const v of via) if (!entry.via.includes(v)) entry.via.push(v);
  };

  for (const w of workloads) {
    if (!inNamespace(w.metadata)) continue;
    const name = w.metadata?.name ?? "";
    if (w.kind === "Job" && jobParent.has(name)) continue;
    const tpl = templateOf(w);
    const via = specRefs(tpl?.spec ?? {}, tpl?.metadata?.labels ?? {}, target.kind, target.name, target.selector);
    // A StatefulSet's claims are named <template>-<set>-<ordinal>.
    if (w.kind === "StatefulSet" && target.kind === "PersistentVolumeClaim" && w.spec?.volumeClaimTemplates?.some((v) => isClaimOf(target.name, v.metadata?.name, name))) {
      via.push("volumeClaimTemplate");
    }
    if (via.length === 0) continue;
    const entry = entryFor(w.kind, name);
    entry.template = true;
    add(entry, via);
  }

  // Workloads with a pod running, whether or not it refers to the target: a
  // paused rollout's old pods run while the template refers to it.
  const running = new Set<string>();
  for (const pod of pods) {
    if (!inNamespace(pod.metadata)) continue;
    let owner = podOwner(pod as never);
    const cron = owner.kind === "Job" ? jobParent.get(owner.name) : undefined;
    if (cron) owner = { kind: "CronJob", name: cron };
    running.add(`${owner.kind}/${owner.name}`);
    const via = specRefs(pod.spec ?? {}, pod.metadata?.labels ?? {}, target.kind, target.name, target.selector);
    if (via.length === 0) continue;
    const entry = entryFor(owner.kind, owner.name);
    entry.pods++;
    add(entry, via);
  }
  for (const [key, entry] of byOwner) if (entry.template && !running.has(key)) entry.idle = true;
  const out = [...byOwner.values()];

  for (const ing of ingresses) {
    if ((ing.metadata?.namespace ?? "") !== target.namespace) continue;
    const via: UsedByVia[] = [];
    if (target.kind === "Secret" && ing.spec?.tls?.some((t) => t.secretName === target.name)) via.push("tls");
    if (target.kind === "Service") {
      const backends = [ing.spec?.defaultBackend, ...(ing.spec?.rules ?? []).flatMap((r) => r.http?.paths?.map((p) => p.backend) ?? [])];
      if (backends.some((b) => b?.service?.name === target.name)) via.push("backend");
    }
    if (via.length > 0) out.push({ kind: "Ingress", name: ing.metadata?.name ?? "", namespace: target.namespace, via, pods: 0 });
  }

  return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}
