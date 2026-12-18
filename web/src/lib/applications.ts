// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Applications: workloads grouped the way people talk about them, by the
 * Helm release, Argo CD application or app.kubernetes.io labels they share,
 * within a namespace. Each one carries its services, the addresses its
 * ingresses serve, what is wrong with its pods, and the other objects it
 * uses, so its page can pick out its problems and changes.
 */
import type { Summary, Tone } from "@/kinds/types";
import { HELM_RELEASE_KIND } from "@/lib/change-text";
import { pdbSelects } from "@/lib/pdb";
import { type PodLike, type PodProblem, podStatus, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";
import { podOwner } from "@/lib/problems";
import type { LabelSelector } from "@/lib/selector";
import { daemonSetStatus, deploymentStatus, type Health, statefulSetStatus, workloadHealth } from "@/lib/workload-status";

interface Meta {
  name?: string;
  namespace?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  creationTimestamp?: string;
  ownerReferences?: readonly { kind?: string; name?: string }[];
}

interface Container {
  image?: string;
  envFrom?: readonly { configMapRef?: { name?: string }; secretRef?: { name?: string } }[];
  env?: readonly { valueFrom?: { configMapKeyRef?: { name?: string }; secretKeyRef?: { name?: string } } }[];
}

interface Volume {
  configMap?: { name?: string };
  secret?: { secretName?: string };
  projected?: { sources?: readonly { configMap?: { name?: string }; secret?: { name?: string } }[] };
  persistentVolumeClaim?: { claimName?: string };
}

interface PodTemplate {
  metadata?: { labels?: Record<string, string> };
  spec?: {
    containers?: readonly Container[];
    initContainers?: readonly Container[];
    volumes?: readonly Volume[];
    imagePullSecrets?: readonly { name?: string }[];
  };
}

/** The list objects this reads. Full Kubernetes objects fit. */
export interface ApplicationInput {
  deployments?: readonly { metadata?: Meta; spec?: { replicas?: number; template?: PodTemplate }; status?: Parameters<typeof deploymentStatus>[0]["status"] }[];
  statefulSets?: readonly { metadata?: Meta; spec?: { replicas?: number; template?: PodTemplate }; status?: { readyReplicas?: number } }[];
  daemonSets?: readonly { metadata?: Meta; spec?: { template?: PodTemplate }; status?: { desiredNumberScheduled?: number; numberReady?: number } }[];
  cronJobs?: readonly { metadata?: Meta; spec?: { suspend?: boolean; jobTemplate?: { spec?: { template?: PodTemplate } } } }[];
  pods?: readonly (PodLike & { metadata?: Meta; spec?: { volumes?: readonly Volume[] } })[];
  services?: readonly { metadata?: Meta; spec?: { selector?: Record<string, string> } }[];
  ingresses?: readonly {
    metadata?: Meta;
    spec?: {
      tls?: readonly { hosts?: readonly string[] }[];
      rules?: readonly { host?: string; http?: { paths?: readonly { path?: string; backend?: { service?: { name?: string } } }[] } }[];
    };
  }[];
  horizontalPodAutoscalers?: readonly { metadata?: Meta; spec?: { scaleTargetRef?: { kind?: string; name?: string } } }[];
  podDisruptionBudgets?: readonly { metadata?: Meta; spec?: { selector?: LabelSelector } }[];
}

/** An object in the application's namespace; one that names its namespace may be in another. */
export interface ObjectRef {
  kind: string;
  name: string;
  namespace?: string;
}

type WorkloadKind = "Deployment" | "StatefulSet" | "DaemonSet" | "CronJob";

/** Where an application's objects come from. */
export type AppSource =
  | { kind: "helm"; name: string; chart?: string }
  | { kind: "argocd"; name: string }
  | { kind: "flux"; name: string };

export interface AppComponent {
  kind: WorkloadKind;
  name: string;
  /** As the workload lists show it, e.g. "Available", "Progressing". */
  status: string;
  /** Ready over desired, e.g. "2/3"; a CronJob's schedule instead. */
  ready?: string;
  health: Health;
}

/** One kind of pod problem in an application, and the pods that have it. */
export interface AppProblem {
  problem: PodProblem;
  /** The cluster's explanation for the first such pod. */
  message?: string;
  pods: string[];
}

export interface Application {
  /** "namespace/name", plus "@helm" and so on when it has a source. */
  key: string;
  name: string;
  namespace: string;
  source?: AppSource;
  /** Without a source, the label that groups it, as "key=value"; absent when it's named after its workload. */
  label?: string;
  /** app.kubernetes.io/version, or else the first image's tag. */
  version?: string;
  components: AppComponent[];
  services: string[];
  /** Ingresses that send traffic to its services. */
  ingresses: string[];
  /** What its ingresses serve, as URLs. */
  urls: string[];
  /** Its pods by name, finished Job pods included. */
  podNames: string[];
  /**
   * What else is part of it: the ConfigMaps, Secrets and volume claims its
   * pods use, autoscalers that scale its workloads and disruption budgets
   * that cover its pods.
   */
  related: ObjectRef[];
  /** Running pods, finished Job pods left out. */
  pods: number;
  readyPods: number;
  restarts: number;
  problems: AppProblem[];
  health: Health;
  /** When its oldest workload was made. */
  created?: string;
  /**
   * Where its source lives when that can reach past one namespace: a Helm
   * release's or Flux object's namespace, or "argocd" (an Argo CD
   * application deploys anywhere). Unset for an application found by labels.
   */
  scope?: string;
  /** Every namespace it is in, its own first; set when there is more than one. */
  namespaces?: string[];
  /** One application per namespace, when it is in more than one (groupAcrossNamespaces). */
  parts?: Application[];
}

const HEALTH_RANK: Record<Health, number> = { ok: 0, warning: 1, error: 2 };
const worse = (a: Health, b: Health): Health => (HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a);
/** Worst first, then by name and namespace. */
const sortApps = (apps: Application[]) =>
  apps.sort((a, b) => HEALTH_RANK[b.health] - HEALTH_RANK[a.health] || a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace));

/**
 * The application a workload belongs to and where it came from. The Helm
 * release comes first because it is what people install, upgrade and roll
 * back, even when its charts label their parts differently.
 */
export function appIdentity(meta: Meta | undefined): { name: string; source?: AppSource; label?: string; scope?: string } {
  const labels = meta?.labels ?? {};
  const annotations = meta?.annotations ?? {};
  const flux = labels["helm.toolkit.fluxcd.io/name"] ?? labels["kustomize.toolkit.fluxcd.io/name"];
  const fluxSource: AppSource | undefined = flux ? { kind: "flux", name: flux } : undefined;
  const fluxScope = labels["helm.toolkit.fluxcd.io/namespace"] ?? labels["kustomize.toolkit.fluxcd.io/namespace"];
  const scoped = (scope: string | undefined) => (scope ? { scope } : {});

  const release = annotations["meta.helm.sh/release-name"];
  if (release) {
    if (fluxSource) return { name: release, source: fluxSource, ...scoped(fluxScope) };
    return { name: release, source: { kind: "helm", name: release, ...(labels["helm.sh/chart"] ? { chart: labels["helm.sh/chart"] } : {}) }, ...scoped(annotations["meta.helm.sh/release-namespace"]) };
  }
  // Argo CD tracks by label, or by annotation as "app:group/Kind:namespace/name".
  const argo = labels["argocd.argoproj.io/instance"] ?? annotations["argocd.argoproj.io/tracking-id"]?.split(":")[0];
  if (argo) return { name: argo, source: { kind: "argocd", name: argo }, scope: "argocd" };

  const key = APP_LABELS.find((k) => labels[k]);
  const name = (key && labels[key]) || meta?.name || "";
  if (fluxSource) return { name, source: fluxSource, ...scoped(fluxScope) };
  return { name, ...(key ? { label: `${key}=${labels[key]}` } : {}) };
}

/** Labels that name the application a workload is part of, most specific first. */
const APP_LABELS = ["app.kubernetes.io/part-of", "app.kubernetes.io/instance", "app.kubernetes.io/name", "app", "k8s-app"];

/** The tag of an image reference, without a digest: "nginx:1.27@sha256:…" → "1.27". */
export function imageTag(image: string): string | undefined {
  const ref = image.split("@")[0]!;
  const last = ref.slice(ref.lastIndexOf("/") + 1);
  const i = last.lastIndexOf(":");
  return i > 0 ? last.slice(i + 1) : undefined;
}

const selects = (selector: Record<string, string> | undefined, labels: Record<string, string> | undefined) => {
  const entries = Object.entries(selector ?? {});
  return entries.length > 0 && entries.every(([k, v]) => labels?.[k] === v);
};

/** The ConfigMaps and Secrets a pod template mounts or reads its environment from. */
export function templateRefs(template: PodTemplate | undefined): ObjectRef[] {
  const spec = template?.spec;
  const refs: ObjectRef[] = [];
  const add = (kind: string, name: string | undefined) => {
    if (name && !refs.some((r) => r.kind === kind && r.name === name)) refs.push({ kind, name });
  };
  for (const c of [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])]) {
    for (const from of c.envFrom ?? []) {
      add("ConfigMap", from.configMapRef?.name);
      add("Secret", from.secretRef?.name);
    }
    for (const e of c.env ?? []) {
      add("ConfigMap", e.valueFrom?.configMapKeyRef?.name);
      add("Secret", e.valueFrom?.secretKeyRef?.name);
    }
  }
  for (const v of spec?.volumes ?? []) {
    add("ConfigMap", v.configMap?.name);
    add("Secret", v.secret?.secretName);
    for (const src of v.projected?.sources ?? []) {
      add("ConfigMap", src.configMap?.name);
      add("Secret", src.secret?.name);
    }
  }
  for (const s of spec?.imagePullSecrets ?? []) add("Secret", s.name);
  return refs;
}

interface Draft extends Application {
  podLabels: Record<string, string>[];
  images: string[];
}

const addRef = (app: Draft, ref: ObjectRef) => {
  if (!app.related.some((r) => r.kind === ref.kind && r.name === ref.name)) app.related.push(ref);
};

/** Group workloads into applications, worst first and then by name. */
export function buildApplications(input: ApplicationInput, now: number = Date.now()): Application[] {
  const apps = new Map<string, Draft>();
  // "Kind/namespace/name" of each workload, to the application it's in.
  const byWorkload = new Map<string, Draft>();

  const add = (kind: WorkloadKind, meta: Meta | undefined, template: PodTemplate | undefined, status: string, ready?: string) => {
    const namespace = meta?.namespace ?? "";
    const name = meta?.name ?? "";
    const id = appIdentity(meta);
    // A Helm release and a Deployment that merely share its name are
    // different applications.
    const key = id.source ? `${namespace}/${id.name}@${id.source.kind}` : `${namespace}/${id.name}`;
    let app = apps.get(key);
    if (!app) {
      app = {
        key, name: id.name, namespace, components: [], services: [], ingresses: [], urls: [], podNames: [], related: [],
        pods: 0, readyPods: 0, restarts: 0, problems: [], health: "ok", podLabels: [], images: [],
        ...(id.source ? { source: id.source } : {}),
        ...(id.label ? { label: id.label } : {}),
        ...(id.scope ? { scope: id.scope } : {}),
      };
      apps.set(key, app);
    }
    const health = workloadHealth({ kind, status });
    app.components.push({ kind, name, status, health, ...(ready ? { ready } : {}) });
    app.health = worse(app.health, health);
    if (template?.metadata?.labels) app.podLabels.push(template.metadata.labels);
    for (const c of template?.spec?.containers ?? []) if (c.image) app.images.push(c.image);
    for (const ref of templateRefs(template)) addRef(app, ref);
    app.version ??= meta?.labels?.["app.kubernetes.io/version"];
    if (meta?.creationTimestamp && (!app.created || meta.creationTimestamp < app.created)) app.created = meta.creationTimestamp;
    byWorkload.set(`${kind}/${namespace}/${name}`, app);
  };

  for (const d of input.deployments ?? []) {
    add("Deployment", d.metadata, d.spec?.template, deploymentStatus(d), `${d.status?.readyReplicas ?? 0}/${d.spec?.replicas ?? 1}`);
  }
  for (const s of input.statefulSets ?? []) {
    add("StatefulSet", s.metadata, s.spec?.template, statefulSetStatus(s), `${s.status?.readyReplicas ?? 0}/${s.spec?.replicas ?? 1}`);
  }
  for (const d of input.daemonSets ?? []) {
    add("DaemonSet", d.metadata, d.spec?.template, daemonSetStatus(d), `${d.status?.numberReady ?? 0}/${d.status?.desiredNumberScheduled ?? 0}`);
  }
  for (const c of input.cronJobs ?? []) {
    add("CronJob", c.metadata, c.spec?.jobTemplate?.spec?.template, c.spec?.suspend ? "Suspended" : "Active");
  }

  // A pod's workload, through its owner; a CronJob's Jobs are named after
  // it plus a timestamp.
  for (const pod of input.pods ?? []) {
    const namespace = pod.metadata?.namespace ?? "";
    const owner = podOwner(pod);
    const app = owner.kind === "Job"
      ? byWorkload.get(`CronJob/${namespace}/${owner.name.replace(/-\d+$/, "")}`)
      : byWorkload.get(`${owner.kind}/${namespace}/${owner.name}`);
    if (!app) continue;
    app.podNames.push(pod.metadata?.name ?? "");
    for (const v of pod.spec?.volumes ?? []) {
      if (v.persistentVolumeClaim?.claimName) addRef(app, { kind: "PersistentVolumeClaim", name: v.persistentVolumeClaim.claimName });
    }
    const st = podStatus(pod, now);
    // A pod that ended (a finished Job's, a failed or evicted one) is
    // history: its controller has replaced it, as kubectl counts.
    if (!podEnded(pod.status?.phase)) {
      app.pods += 1;
      if (st.total > 0 && st.ready === st.total) app.readyPods += 1;
    }
    app.restarts += st.restarts;
    if (!st.problem) continue;
    const podName = pod.metadata?.name ?? "";
    const existing = app.problems.find((p) => p.problem === st.problem);
    if (existing) existing.pods.push(podName);
    else app.problems.push({ problem: st.problem, pods: [podName], ...(st.message ? { message: st.message } : {}) });
    app.health = worse(app.health, SEVERE_POD_PROBLEMS.has(st.problem) ? "error" : "warning");
  }

  // Services that select an application's pods, and the addresses of the
  // ingresses that send traffic to those services.
  const byService = new Map<string, Draft[]>();
  for (const svc of input.services ?? []) {
    const namespace = svc.metadata?.namespace ?? "";
    const name = svc.metadata?.name ?? "";
    for (const app of apps.values()) {
      if (app.namespace !== namespace || !app.podLabels.some((l) => selects(svc.spec?.selector, l))) continue;
      app.services.push(name);
      byService.set(`${namespace}/${name}`, [...(byService.get(`${namespace}/${name}`) ?? []), app]);
    }
  }
  for (const ing of input.ingresses ?? []) {
    const namespace = ing.metadata?.namespace ?? "";
    const tls = new Set((ing.spec?.tls ?? []).flatMap((t) => t.hosts ?? []));
    for (const rule of ing.spec?.rules ?? []) {
      if (!rule.host) continue;
      for (const path of rule.http?.paths ?? []) {
        const svc = path.backend?.service?.name;
        if (!svc) continue;
        const suffix = path.path && path.path !== "/" ? path.path : "";
        const url = `${tls.has(rule.host) ? "https" : "http"}://${rule.host}${suffix}`;
        for (const app of byService.get(`${namespace}/${svc}`) ?? []) {
          if (!app.urls.includes(url)) app.urls.push(url);
          if (!app.ingresses.includes(ing.metadata?.name ?? "")) app.ingresses.push(ing.metadata?.name ?? "");
        }
      }
    }
  }

  for (const hpa of input.horizontalPodAutoscalers ?? []) {
    const target = hpa.spec?.scaleTargetRef;
    const app = target && byWorkload.get(`${target.kind}/${hpa.metadata?.namespace ?? ""}/${target.name}`);
    if (app) addRef(app, { kind: "HorizontalPodAutoscaler", name: hpa.metadata?.name ?? "" });
  }
  // A budget whose selector is empty covers every pod of its namespace, so every application there.
  for (const pdb of input.podDisruptionBudgets ?? []) {
    const sel = pdb.spec?.selector;
    for (const app of apps.values()) {
      const picked = app.podLabels.length > 0 ? app.podLabels.some((l) => pdbSelects(sel, l)) : pdbSelects(sel, {});
      if (app.namespace === (pdb.metadata?.namespace ?? "") && picked) {
        addRef(app, { kind: "PodDisruptionBudget", name: pdb.metadata?.name ?? "" });
      }
    }
  }

  const out: Application[] = [];
  for (const { podLabels: _labels, images, ...app } of apps.values()) {
    const tag = images.map(imageTag).find(Boolean);
    if (!app.version && tag) app.version = tag;
    app.problems.sort((a, b) => Number(SEVERE_POD_PROBLEMS.has(b.problem)) - Number(SEVERE_POD_PROBLEMS.has(a.problem)) || b.pods.length - a.pods.length);
    out.push(app);
  }
  return sortApps(out);
}

/**
 * One application for each Helm release, Argo CD application or Flux object
 * whose workloads are in several namespaces: its namespace is the source's
 * own when it has workloads there (else the first by name), it sums what
 * its parts have, and `parts` keeps each namespace's own. Applications
 * found by labels stay one per namespace.
 */
export function groupAcrossNamespaces(apps: readonly Application[]): Application[] {
  const groups = new Map<string, Application[]>();
  const out: Application[] = [];
  for (const app of apps) {
    if (!app.scope || !app.source) {
      out.push(app);
      continue;
    }
    const key = `${app.scope}/${app.name}@${app.source.kind}`;
    groups.set(key, [...(groups.get(key) ?? []), app]);
  }
  for (const [key, parts] of groups) {
    if (parts.length === 1) {
      out.push(parts[0]!);
      continue;
    }
    parts.sort((a, b) => a.namespace.localeCompare(b.namespace));
    const home = parts.find((p) => p.namespace === p.scope) ?? parts[0]!;
    const ordered = [home, ...parts.filter((p) => p !== home)];
    const all = <T>(pick: (a: Application) => readonly T[]) => ordered.flatMap(pick);
    out.push({
      ...home,
      key,
      components: all((a) => a.components),
      services: all((a) => a.services),
      ingresses: all((a) => a.ingresses),
      urls: [...new Set(all((a) => a.urls))],
      podNames: all((a) => a.podNames),
      related: all((a) => a.related.map((r) => ({ ...r, namespace: a.namespace }))),
      pods: parts.reduce((n, a) => n + a.pods, 0),
      readyPods: parts.reduce((n, a) => n + a.readyPods, 0),
      restarts: parts.reduce((n, a) => n + a.restarts, 0),
      problems: all((a) => a.problems),
      health: parts.reduce<Health>((h, a) => worse(h, a.health), "ok"),
      version: home.version ?? parts.find((p) => p.version)?.version,
      created: parts.map((p) => p.created).filter((c): c is string => !!c).sort()[0],
      namespaces: ordered.map((a) => a.namespace),
      parts: ordered,
    });
  }
  return sortApps(out);
}

/** An application's parts: one per namespace it is in. */
export const appParts = (app: Application): Application[] => app.parts ?? [app];

/**
 * The address of an application's page. Its source is part of it, so a Helm
 * release and a Deployment that share a name each get their own; `in` names
 * the other namespaces one in several is in, so its page lists them too.
 */
export function appHref(app: Pick<Application, "namespace" | "name" | "source" | "namespaces">): string {
  const path = `/apps/${encodeURIComponent(app.namespace)}/${encodeURIComponent(app.name)}`;
  const q = new URLSearchParams();
  if (app.source) q.set("source", app.source.kind);
  const others = (app.namespaces ?? []).filter((n) => n !== app.namespace);
  if (others.length) q.set("in", others.join(","));
  const qs = q.toString();
  return qs ? `${path}?${qs.replaceAll("%2C", ",")}` : path;
}

/**
 * The application an address names. Without a source it is the one that has
 * none, or else the only one by that name. One in several namespaces is
 * found by any of them.
 */
export function findApplication(apps: readonly Application[], namespace: string, name: string, source?: string): Application | undefined {
  const same = apps.filter((a) => (a.namespaces ?? [a.namespace]).includes(namespace) && a.name === name);
  if (source) return same.find((a) => a.source?.kind === source);
  return same.find((a) => !a.source) ?? same[0];
}

/**
 * A test for whether an object (a problem, a change) is part of the
 * application: one of its workloads, pods, Services or Ingresses, or
 * something in `related`, or its Helm release. A CronJob's Jobs and a
 * Deployment's ReplicaSets count, by name or through the owner a problem
 * row names.
 */
export function partOf(app: Application): (ref: ObjectRef & { owner?: ObjectRef }) => boolean {
  // In several namespaces: an object that names its namespace is one part's.
  if (app.parts) {
    const tests = app.parts.map((p) => ({ namespace: p.namespace, test: partOf(p) }));
    return (ref) => tests.some((p) => (!ref.namespace || ref.namespace === p.namespace) && p.test(ref));
  }
  const keys = new Set([
    ...app.components.map((c) => `${c.kind}/${c.name}`),
    ...app.podNames.map((n) => `Pod/${n}`),
    ...app.services.map((n) => `Service/${n}`),
    ...app.ingresses.map((n) => `Ingress/${n}`),
    ...app.related.map((r) => `${r.kind}/${r.name}`),
    // The release's own revisions, as the change history tells them.
    ...(app.source?.kind === "helm" ? [`${HELM_RELEASE_KIND}/${app.source.name}`] : []),
  ]);
  return (ref) => {
    if (keys.has(`${ref.kind}/${ref.name}`)) return true;
    if (ref.owner && keys.has(`${ref.owner.kind}/${ref.owner.name}`)) return true;
    if (ref.kind === "Job") return keys.has(`CronJob/${ref.name.replace(/-\d+$/, "")}`);
    if (ref.kind === "ReplicaSet") return keys.has(`Deployment/${ref.name.replace(/-[a-z0-9]+$/, "")}`);
    return false;
  };
}

/** A problem row from the server (hooks/cluster/useProblems), as far as matching needs. */
interface ServerProblem extends ObjectRef {
  namespace?: string;
  owner?: ObjectRef;
  summary: { tone: string };
}

/**
 * The applications with their health and problems as the server reports
 * them, so the list says what the Overview and the application's page say.
 * Problems are the rows that belong to the application, worst first.
 */
export function withServerProblems<P extends ServerProblem>(apps: readonly Application[], rows: readonly P[]): (Application & { serverProblems: P[] })[] {
  const byNamespace = new Map<string, P[]>();
  for (const r of rows) {
    const list = byNamespace.get(r.namespace ?? "") ?? [];
    list.push(r);
    byNamespace.set(r.namespace ?? "", list);
  }
  return apps
    .map((app) => {
      const includes = partOf(app);
      const mine = (app.namespaces ?? [app.namespace]).flatMap((ns) => byNamespace.get(ns) ?? []).filter((r) => includes(r));
      const health: Health = mine.some((r) => r.summary.tone === "error") ? "error" : mine.length > 0 ? "warning" : "ok";
      return { ...app, health, serverProblems: mine };
    })
    .sort((a, b) => HEALTH_RANK[b.health] - HEALTH_RANK[a.health] || a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace));
}

/** A workload whose pods' logs can be merged: a CronJob's runs are Jobs. */
export interface LogTarget {
  kind: "Deployment" | "StatefulSet" | "DaemonSet" | "Job";
  name: string;
  namespace: string;
}

/**
 * The workloads whose logs the application's page can show. A CronJob
 * stands in by its latest Job that still has pods.
 */
export function logTargets(app: Application, pods: readonly { metadata?: Meta }[]): LogTarget[] {
  if (app.parts) return app.parts.flatMap((p) => logTargets(p, pods));
  const targets: LogTarget[] = [];
  const namespace = app.namespace;
  const mine = new Set(app.podNames);
  for (const c of app.components) {
    if (c.kind !== "CronJob") {
      targets.push({ kind: c.kind, name: c.name, namespace });
      continue;
    }
    let latest: { name: string; created: string } | undefined;
    for (const pod of pods) {
      if (!mine.has(pod.metadata?.name ?? "") || (pod.metadata?.namespace ?? namespace) !== namespace) continue;
      const owner = pod.metadata?.ownerReferences?.find((o) => o.kind === "Job");
      if (!owner?.name || owner.name.replace(/-\d+$/, "") !== c.name) continue;
      const created = pod.metadata?.creationTimestamp ?? "";
      if (!latest || created > latest.created) latest = { name: owner.name, created };
    }
    if (latest) targets.push({ kind: "Job", name: latest.name, namespace });
  }
  return targets;
}

/**
 * The workload to show logs for first: the first one a problem names, or
 * else the one named like the application, or else the first.
 */
export function mainLogTarget(app: Application, targets: readonly LogTarget[], problems: readonly (ObjectRef & { owner?: ObjectRef })[]): LogTarget | undefined {
  for (const p of problems) {
    const ref = p.owner ?? p;
    const hit = targets.find((t) => t.kind === ref.kind && t.name === ref.name && (!p.namespace || p.namespace === t.namespace));
    if (hit) return hit;
  }
  return targets.find((t) => t.name === app.name) ?? targets[0];
}

export type VerdictCode = "down" | "degraded" | "problems" | "updating" | "scaledDown" | "noPods" | "scheduled" | "suspended" | "healthy"
  | "podsLoading" | "podsForbidden" | "podsFailed";

/** How the application is doing, in a word and a tone, from the server's summaries. */
export interface AppVerdict {
  code: VerdictCode;
  tone: Tone;
  /** Ready and running pods, for "degraded". */
  ready?: number;
  total?: number;
}

/** Whether a pod in phase has ended: Succeeded, or Failed (an evicted pod is Failed too). */
const podEnded = (phase: string | undefined) => phase === "Succeeded" || phase === "Failed";

/**
 * Sums up an application from the server's view of it: its workloads' and
 * pods' summaries and the problems found in it. Pods that ended (a finished
 * Job's, a failed or evicted one) don't count as running, but a problem
 * one has still counts. While its pods are loading, or when they couldn't
 * be listed (podsState), it says so instead of that none are running.
 */
export function appVerdict(input: {
  workloads: readonly { kind: string; summary?: Summary }[];
  pods: readonly { summary?: Summary; phase?: string }[];
  problems: readonly Summary[];
  podsState?: "loading" | "forbidden" | "failed";
}): AppVerdict {
  const known = input.pods.filter((p): p is { summary: Summary; phase?: string } => !!p.summary);
  const running = known.filter((p) => !podEnded(p.phase) && p.summary.tone !== "neutral").map((p) => p.summary);
  const ended = known.filter((p) => podEnded(p.phase)).map((p) => p.summary);
  const total = running.length;
  const ready = running.filter((s) => s.tone === "ok").length;
  const tones = [...input.problems.map((p) => p.tone), ...input.workloads.map((w) => w.summary?.tone), ...running.map((s) => s.tone), ...ended.map((s) => s.tone)];
  const worst: Tone | undefined = tones.includes("error") ? "error" : tones.includes("warn") ? "warn" : undefined;
  const longRunning = input.workloads.filter((w) => w.kind !== "CronJob");

  const podsUnknown = input.podsState && longRunning.length > 0
    ? { code: input.podsState === "loading" ? "podsLoading" : input.podsState === "forbidden" ? "podsForbidden" : "podsFailed", tone: "neutral" } as const
    : undefined;

  if (worst) {
    if (longRunning.length === 0 || podsUnknown) return { code: "problems", tone: worst };
    if (total > 0 && ready === 0) return { code: "down", tone: "error" };
    if (ready < total) return { code: "degraded", tone: worst, ready, total };
    return { code: "problems", tone: worst };
  }
  if (tones.includes("progress")) return { code: "updating", tone: "progress" };
  if (podsUnknown) return podsUnknown;
  if (longRunning.length === 0) {
    const suspended = input.workloads.length > 0 && input.workloads.every((w) => w.summary?.state === "Suspended");
    return suspended ? { code: "suspended", tone: "neutral" } : { code: "scheduled", tone: "ok" };
  }
  if (total === 0) {
    const scaledDown = longRunning.every((w) => w.summary?.state === "ScaledDown");
    return { code: scaledDown ? "scaledDown" : "noPods", tone: "neutral" };
  }
  return { code: "healthy", tone: "ok" };
}
