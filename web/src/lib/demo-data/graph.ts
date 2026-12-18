// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * GET /api/v1/graph for the demo: the map internal/graph would make of the
 * demo's objects, by the same rules, with the problems demoProblems found.
 * Real clusters always get the server's.
 */
import type { Summary } from "@/kinds/types";
import { appIdentity } from "@/lib/applications";
import { keepChains, problemChains } from "@/lib/map/chains";
import type { EdgeType, GroupBy, MapEdge, MapGraph, MapGroup, MapNode } from "@/lib/map/types";

import { objectsResponse } from "./objects";

interface Meta {
  name: string;
  namespace?: string;
  uid?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: { kind?: string; name?: string; controller?: boolean }[];
}
interface Ref { name?: string; optional?: boolean }
interface PodSpec {
  nodeName?: string;
  serviceAccountName?: string;
  imagePullSecrets?: Ref[];
  volumes?: { configMap?: Ref; secret?: { secretName?: string; optional?: boolean }; persistentVolumeClaim?: { claimName?: string }; projected?: { sources?: { configMap?: Ref; secret?: Ref }[] } }[];
  containers?: { env?: { valueFrom?: { configMapKeyRef?: Ref; secretKeyRef?: Ref } }[]; envFrom?: { configMapRef?: Ref; secretRef?: Ref }[] }[];
  initContainers?: PodSpec["containers"];
}
type Obj = {
  metadata: Meta;
  type?: string;
  spec?: {
    replicas?: number;
    selector?: Record<string, string> | { matchLabels?: Record<string, string> };
    type?: string;
    clusterIP?: string;
    ports?: { port?: number; protocol?: string }[];
    template?: { metadata?: { labels?: Record<string, string> }; spec?: PodSpec };
    jobTemplate?: { spec?: { template?: { metadata?: { labels?: Record<string, string> }; spec?: PodSpec } } };
    schedule?: string;
    rules?: { host?: string; http?: { paths?: { backend?: { service?: { name?: string } } }[] } }[];
    defaultBackend?: { service?: { name?: string } };
    tls?: { secretName?: string }[];
    storageClassName?: string;
    resources?: { requests?: { storage?: string } };
  } & PodSpec;
  status?: { phase?: string; replicas?: number; capacity?: { storage?: string }; conditions?: { type?: string; status?: string }[] };
};

/** What demoProblems returns per row, as far as the map needs. */
interface Row { kind: string; namespace?: string; name: string; summary: Summary; count: number }

const KINDS: Record<string, { apiVersion: string; resource: string }> = {
  Ingress: { apiVersion: "networking.k8s.io/v1", resource: "ingresses" }, Service: { apiVersion: "v1", resource: "services" },
  Deployment: { apiVersion: "apps/v1", resource: "deployments" }, StatefulSet: { apiVersion: "apps/v1", resource: "statefulsets" },
  DaemonSet: { apiVersion: "apps/v1", resource: "daemonsets" }, ReplicaSet: { apiVersion: "apps/v1", resource: "replicasets" },
  CronJob: { apiVersion: "batch/v1", resource: "cronjobs" }, Job: { apiVersion: "batch/v1", resource: "jobs" }, Pod: { apiVersion: "v1", resource: "pods" },
  ConfigMap: { apiVersion: "v1", resource: "configmaps" }, Secret: { apiVersion: "v1", resource: "secrets" },
  PersistentVolumeClaim: { apiVersion: "v1", resource: "persistentvolumeclaims" }, ServiceAccount: { apiVersion: "v1", resource: "serviceaccounts" },
};
const RANK: Record<string, number> = { Ingress: 0, Service: 2, Deployment: 3, StatefulSet: 3, DaemonSet: 3, ReplicaSet: 3, CronJob: 3, Job: 4, Pod: 5 };
const id = (kind: string, ns: string | undefined, name: string) => `${kind}/${ns ?? ""}/${name}`;
const selects = (sel: Record<string, string> | undefined, labels: Record<string, string> | undefined) =>
  !!sel && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels?.[k] === v);
const controller = (m: Meta) => m.ownerReferences?.find((o) => o.controller) ?? m.ownerReferences?.[0];
const NEUTRAL: Summary = { tone: "neutral", state: "" };

/** The references a pod spec makes, as internal/graph's SpecRefs reads them. */
function specRefs(spec: PodSpec | undefined): { kind: string; name: string; type: EdgeType; optional: boolean }[] {
  const out: { kind: string; name: string; type: EdgeType; optional: boolean }[] = [];
  const add = (kind: string, name: string | undefined, type: EdgeType, optional = false) => {
    if (name && !out.some((r) => r.kind === kind && r.name === name && r.type === type)) out.push({ kind, name, type, optional });
  };
  for (const v of spec?.volumes ?? []) {
    add("ConfigMap", v.configMap?.name, "mounts", v.configMap?.optional);
    add("Secret", v.secret?.secretName, "mounts", v.secret?.optional);
    add("PersistentVolumeClaim", v.persistentVolumeClaim?.claimName, "mounts");
    for (const src of v.projected?.sources ?? []) {
      if (src.configMap?.name !== "kube-root-ca.crt") add("ConfigMap", src.configMap?.name, "mounts", src.configMap?.optional);
      add("Secret", src.secret?.name, "mounts", src.secret?.optional);
    }
  }
  for (const c of [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])]) {
    for (const e of c.envFrom ?? []) {
      add("ConfigMap", e.configMapRef?.name, "uses", e.configMapRef?.optional);
      add("Secret", e.secretRef?.name, "uses", e.secretRef?.optional);
    }
    for (const e of c.env ?? []) {
      add("ConfigMap", e.valueFrom?.configMapKeyRef?.name, "uses", e.valueFrom?.configMapKeyRef?.optional);
      add("Secret", e.valueFrom?.secretKeyRef?.name, "uses", e.valueFrom?.secretKeyRef?.optional);
    }
  }
  for (const s of spec?.imagePullSecrets ?? []) add("Secret", s.name, "uses");
  if (spec?.serviceAccountName && spec.serviceAccountName !== "default") add("ServiceAccount", spec.serviceAccountName, "uses");
  return out;
}

export function demoGraph(listOf: (resource: string) => Obj[], rows: readonly Row[], opts: { namespace: string; groupBy: GroupBy; problemsOnly: boolean }): MapGraph {
  const nodes = new Map<string, MapNode>();
  const edges = new Map<string, MapEdge>();
  const owner = new Map<string, string>();
  const app = new Map<string, string>();
  const apps = new Map<string, MapGroup>();
  const podNode = new Map<string, string>();
  const templates = new Map<string, Record<string, string> | undefined>();
  const lists = new Map<string, { data: Obj[]; summaries: Record<string, Summary> }>();
  const list = (resource: string) => {
    let l = lists.get(resource);
    if (!l) lists.set(resource, (l = objectsResponse(resource, listOf(resource) as unknown as Parameters<typeof objectsResponse>[1]) as unknown as { data: Obj[]; summaries: Record<string, Summary> }));
    return l;
  };
  const byName = (resource: string) => new Map(list(resource).data.map((o) => [`${o.metadata.namespace ?? ""}/${o.metadata.name}`, o]));

  const add = (kind: string, o: Obj, resource: string, detail?: string): MapNode => {
    const key = id(kind, o.metadata.namespace, o.metadata.name);
    const found = nodes.get(key);
    if (found) return found;
    const n: MapNode = {
      id: key, ...KINDS[kind]!, kind, namespace: o.metadata.namespace, name: o.metadata.name,
      summary: list(resource).summaries[o.metadata.uid ?? ""] ?? NEUTRAL, ...(detail && { detail }),
    };
    nodes.set(key, n);
    return n;
  };
  const edge = (from: string, to: string, type: EdgeType) => {
    if (from !== to) edges.set(`${from}>${to}>${type}`, { from, to, type });
  };
  const setApp = (key: string, m: Meta) => {
    const ident = appIdentity(m);
    const k = ident.source ? `${m.namespace ?? ""}/${ident.name}@${ident.source.kind}` : `${m.namespace ?? ""}/${ident.name}`;
    app.set(key, k);
    if (!apps.has(k)) apps.set(k, { id: k, kind: "app", label: ident.name, namespace: m.namespace, ...(ident.source && { source: ident.source.kind }) });
  };
  const workload = (kind: string, resource: string, o: Obj, labels: Record<string, string> | undefined, detail?: string) => {
    const n = add(kind, o, resource, detail);
    templates.set(n.id, labels);
    setApp(n.id, o.metadata);
  };

  for (const d of list("deployments").data) workload("Deployment", "deployments", d, d.spec?.template?.metadata?.labels);
  for (const s of list("statefulsets").data) workload("StatefulSet", "statefulsets", s, s.spec?.template?.metadata?.labels);
  for (const d of list("daemonsets").data) workload("DaemonSet", "daemonsets", d, d.spec?.template?.metadata?.labels);
  const rsDeployment = new Map<string, string>();
  for (const rs of list("replicasets").data) {
    const c = controller(rs.metadata);
    if (c?.kind === "Deployment" && c.name) rsDeployment.set(`${rs.metadata.namespace}/${rs.metadata.name}`, c.name);
  }
  for (const c of list("cronjobs").data) workload("CronJob", "cronjobs", c, c.spec?.jobTemplate?.spec?.template?.metadata?.labels, c.spec?.schedule);
  for (const j of list("jobs").data) {
    const n = add("Job", j, "jobs");
    const c = controller(j.metadata);
    const cron = c?.kind === "CronJob" && c.name ? id("CronJob", j.metadata.namespace, c.name) : undefined;
    if (cron && nodes.has(cron)) {
      owner.set(n.id, cron);
      edge(cron, n.id, "owns");
      app.set(n.id, app.get(cron)!);
    } else {
      templates.set(n.id, j.spec?.template?.metadata?.labels);
      setApp(n.id, j.metadata);
    }
  }

  const pods = list("pods").data.filter((p) => p.status?.phase !== "Succeeded");
  const ready = new Map<string, boolean>();
  for (const p of pods) {
    const n = add("Pod", p, "pods", p.spec?.nodeName);
    podNode.set(n.id, p.spec?.nodeName ?? "");
    ready.set(n.id, !!p.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True"));
    const c = controller(p.metadata);
    const ns = p.metadata.namespace;
    let top: string | undefined;
    if (c?.kind === "ReplicaSet" && c.name) {
      const dep = rsDeployment.get(`${ns}/${c.name}`) ?? c.name.replace(new RegExp(`-${p.metadata.labels?.["pod-template-hash"] ?? "\\w+"}$`), "");
      top = nodes.has(id("Deployment", ns, dep)) ? id("Deployment", ns, dep) : undefined;
    } else if (c?.kind && c.name && ["StatefulSet", "DaemonSet", "Job"].includes(c.kind) && nodes.has(id(c.kind, ns, c.name))) {
      top = id(c.kind, ns, c.name);
    }
    if (top) {
      owner.set(n.id, top);
      edge(top, n.id, "owns");
      app.set(n.id, app.get(top)!);
    } else {
      setApp(n.id, p.metadata);
    }
  }
  const topOf = (key: string) => {
    let k = key;
    for (let i = 0; i < 3 && owner.has(k); i++) k = owner.get(k)!;
    return k;
  };

  const listed = { ConfigMap: byName("configmaps"), Secret: byName("secrets"), PersistentVolumeClaim: byName("persistentvolumeclaims"), ServiceAccount: byName("serviceaccounts"), Service: byName("services") } as Record<string, Map<string, Obj>>;
  const resourceOf: Record<string, string> = { ConfigMap: "configmaps", Secret: "secrets", PersistentVolumeClaim: "persistentvolumeclaims", ServiceAccount: "serviceaccounts", Service: "services" };
  const ref = (from: string, kind: string, ns: string | undefined, name: string, type: EdgeType, optional = false) => {
    const key = id(kind, ns, name);
    if (!nodes.has(key)) {
      const o = listed[kind]?.get(`${ns ?? ""}/${name}`);
      if (o) add(kind, o, resourceOf[kind]!, kind === "Secret" && o.type !== "Opaque" ? o.type : undefined);
      else if (optional) return;
      else nodes.set(key, { id: key, ...KINDS[kind]!, kind, namespace: ns, name, missing: true, summary: NEUTRAL, problem: { count: 1, summary: { tone: "error", state: "NotFound", problem: "NotFound" } } });
    }
    edge(from, key, type);
  };

  const podLabels = pods.map((p) => ({ key: id("Pod", p.metadata.namespace, p.metadata.name), ns: p.metadata.namespace, labels: p.metadata.labels }));
  for (const svc of list("services").data) {
    const ports = (svc.spec?.ports ?? []).map((p) => `${p.port}${p.protocol && p.protocol !== "TCP" ? `/${p.protocol}` : ""}`).join(", ");
    const type = svc.spec?.clusterIP === "None" ? "Headless" : svc.spec?.type ?? "ClusterIP";
    const n = add("Service", svc, "services", ports ? `${type} · ${ports}` : type);
    const sel = svc.spec?.selector as Record<string, string> | undefined;
    if (!sel || Object.keys(sel).length === 0 || svc.spec?.type === "ExternalName") continue;
    let matched = 0, anyReady = false, viaTemplate = 0;
    for (const p of podLabels) {
      if (p.ns !== svc.metadata.namespace || !selects(sel, p.labels)) continue;
      matched++;
      anyReady ||= !!ready.get(p.key);
      edge(n.id, topOf(p.key), "selects");
    }
    for (const [w, labels] of templates) {
      if (nodes.get(w)?.namespace === svc.metadata.namespace && selects(sel, labels)) {
        viaTemplate++;
        edge(n.id, w, "selects");
      }
    }
    if (matched === 0 && viaTemplate === 0) {
      n.problem = { count: 1, summary: { tone: "warn", state: "NoMatchingPods", problem: "NoMatchingPods", message: Object.entries(sel).map(([k, v]) => `${k}=${v}`).sort().join(",") } };
    } else if (matched > 0 && !anyReady) {
      n.problem = { count: 1, summary: { tone: "error", state: "NoReadyEndpoints", problem: "NoReadyEndpoints" } };
    }
  }

  for (const ing of list("ingresses").data) {
    const hosts = [...new Set((ing.spec?.rules ?? []).map((r) => r.host).filter((h): h is string => !!h))];
    const n = add("Ingress", ing, "ingresses", hosts.length > 1 ? `${hosts[0]} +${hosts.length - 1}` : hosts[0]);
    const backends = [ing.spec?.defaultBackend?.service?.name, ...(ing.spec?.rules ?? []).flatMap((r) => r.http?.paths?.map((p) => p.backend?.service?.name) ?? [])];
    for (const svc of new Set(backends.filter((b): b is string => !!b))) ref(n.id, "Service", ing.metadata.namespace, svc, "routes");
    for (const tls of ing.spec?.tls ?? []) if (tls.secretName) ref(n.id, "Secret", ing.metadata.namespace, tls.secretName, "uses");
  }

  const fromSpec = (from: string, ns: string | undefined, spec: PodSpec | undefined) => {
    for (const r of specRefs(spec)) ref(from, r.kind, ns, r.name, r.type, r.optional);
  };
  for (const [kind, resource] of [["Deployment", "deployments"], ["StatefulSet", "statefulsets"], ["DaemonSet", "daemonsets"]] as const) {
    for (const d of list(resource).data) fromSpec(id(kind, d.metadata.namespace, d.metadata.name), d.metadata.namespace, d.spec?.template?.spec);
  }
  for (const c of list("cronjobs").data) fromSpec(id("CronJob", c.metadata.namespace, c.metadata.name), c.metadata.namespace, c.spec?.jobTemplate?.spec?.template?.spec);
  for (const p of pods) fromSpec(topOf(id("Pod", p.metadata.namespace, p.metadata.name)), p.metadata.namespace, p.spec);
  // Every claim is on the map: storage matters even when nothing mounts it.
  for (const pvc of list("persistentvolumeclaims").data) {
    const size = pvc.status?.capacity?.storage ?? pvc.spec?.resources?.requests?.storage;
    add("PersistentVolumeClaim", pvc, "persistentvolumeclaims", [size, pvc.spec?.storageClassName].filter(Boolean).join(" · ") || undefined);
  }

  for (const r of rows) {
    const n = nodes.get(id(r.kind, r.namespace, r.name));
    if (n) n.problem = { summary: r.summary, count: Math.max(r.count, 1) };
  }
  for (const n of nodes.values()) {
    if (!n.problem && (n.summary.tone === "error" || n.summary.tone === "warn")) n.problem = { summary: n.summary, count: 1 };
  }

  // Boxes, as internal/graph's group().
  const all = [...nodes.values()];
  const edgeList = [...edges.values()];
  const box = new Map<string, string>();
  let groups: MapGroup[];
  if (opts.groupBy === "namespace") {
    for (const n of all) box.set(n.id, n.namespace ?? "");
    groups = [...new Set(all.map((n) => n.namespace ?? ""))].map((ns) => ({ id: ns, kind: "namespace", label: ns, namespace: ns }));
  } else {
    if (opts.groupBy === "app") {
      for (const [k, v] of app) box.set(k, v);
      groups = [...apps.values()];
    } else {
      for (const [k, v] of podNode) if (v) box.set(k, v);
      groups = [...new Set([...podNode.values()].filter(Boolean))].map((name) => ({ id: name, kind: "node", label: name }));
    }
    const out = new Map<string, string[]>(), into = new Map<string, string[]>();
    for (const e of edgeList) {
      out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
      into.set(e.to, [...(into.get(e.to) ?? []), e.from]);
    }
    const inherit = (rank: number, from: Map<string, string[]>) => {
      for (const n of all.filter((m) => (RANK[m.kind] ?? 6) === rank).sort((a, b) => a.id.localeCompare(b.id))) {
        if (box.has(n.id)) continue;
        const boxes = [...(from.get(n.id) ?? [])].sort().map((k) => box.get(k)).filter((b): b is string => b !== undefined);
        if (boxes.length === 0) continue;
        if (opts.groupBy === "node" && boxes.some((b) => b !== boxes[0])) continue;
        box.set(n.id, boxes[0]!);
      }
    };
    for (const rank of [4, 3, 2, 1, 0]) inherit(rank, out);
    inherit(6, into);
    for (const rank of [0, 1, 2, 3, 4, 5]) inherit(rank, into);
  }
  for (const n of all) {
    const b = box.get(n.id);
    if (b) n.box = b;
  }
  groups.sort((a, b) => (a.namespace ?? "").localeCompare(b.namespace ?? "") || a.label.localeCompare(b.label));
  all.sort((a, b) => (a.box ?? "").localeCompare(b.box ?? "") || (RANK[a.kind] ?? 6) - (RANK[b.kind] ?? 6) || (a.namespace ?? "").localeCompare(b.namespace ?? "") || a.name.localeCompare(b.name));

  const used = new Set(all.map((n) => n.box ?? ""));
  let graph: MapGraph = {
    nodes: all, edges: edgeList, groups: groups.filter((g) => used.has(g.id)),
    groupBy: opts.groupBy, truncated: false, total: all.length, unavailable: [],
  };
  if (opts.problemsOnly) {
    graph = keepChains(graph, problemChains(graph));
    graph.total = graph.nodes.length;
  }
  return graph;
}
