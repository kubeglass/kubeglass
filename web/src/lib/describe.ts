// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * kubectl describe's text, built in the browser from the object and its
 * events: the fields and sections people read it for (a pod's IPs, its
 * containers' states and last exit, probes, mounts, volumes, QoS class,
 * tolerations; a workload's replicas and pod template; a Service's
 * endpoints; a node's capacity and conditions), then the Events table.
 * k8s.io/kubectl/pkg/describe would need a module that isn't in go.sum.
 */
import type { KubeEvent } from "@/types/cluster";

import { kubectlRuleRows } from "./policy-rules";
import { taintText } from "./taint";
import { formatAge } from "./utils";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v));

/** Labels are padded to this width, as kubectl's tab writer lines values up. */
const WIDTH = 20;

class Out {
  lines: string[] = [];

  /** "Label:   value", the value lined up; nothing for an empty value unless orNone. */
  field(indent: number, label: string, value: unknown, orNone = false): void {
    const v = str(value);
    if (!v && !orNone) return;
    const head = `${" ".repeat(indent)}${label}:`;
    this.lines.push(`${head.padEnd(Math.max(WIDTH + indent, head.length + 1))}${v || "<none>"}`);
  }

  /** key=value pairs, the first beside the label and the rest under it. */
  pairs(indent: number, label: string, m: unknown, sep = "="): void {
    const entries = Object.entries(obj(m)).sort(([a], [b]) => a.localeCompare(b));
    const head = `${" ".repeat(indent)}${label}:`;
    const col = Math.max(WIDTH + indent, head.length + 1);
    if (entries.length === 0) {
      this.lines.push(`${head.padEnd(col)}<none>`);
      return;
    }
    entries.forEach(([k, v], i) => this.lines.push(`${(i === 0 ? head : "").padEnd(col)}${k}${sep}${str(v)}`));
  }

  /** A table: header, dashes, rows, columns as wide as their widest cell. */
  table(indent: number, header: string[], rows: string[][]): void {
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
    const line = (cells: string[]) => `${" ".repeat(indent)}${cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]! + 2))).join("")}`.trimEnd();
    this.lines.push(line(header), line(header.map((h) => "-".repeat(h.length))), ...rows.map(line));
  }

  text(line = ""): void {
    this.lines.push(line);
  }
}

function time(v: unknown): string {
  const s = str(v);
  if (!s) return "";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toUTCString();
}

function quantities(out: Out, indent: number, label: string, m: unknown): void {
  const entries = Object.entries(obj(m));
  if (entries.length === 0) return;
  out.text(`${" ".repeat(indent)}${label}:`);
  for (const [k, v] of entries) out.field(indent + 2, k, v);
}

function probe(p: unknown): string {
  const pr = obj(p);
  const http = obj(pr.httpGet);
  const how = pr.httpGet
    ? `http-get ${str(http.scheme || "http").toLowerCase()}://${str(http.host)}:${str(http.port)}${str(http.path)}`
    : pr.tcpSocket ? `tcp-socket :${str(obj(pr.tcpSocket).port)}`
    : pr.grpc ? `grpc <pod>:${str(obj(pr.grpc).port)}`
    : pr.exec ? `exec [${(obj(pr.exec).command as unknown[] | undefined ?? []).map(str).join(" ")}]`
    : "";
  return `${how} delay=${str(pr.initialDelaySeconds ?? 0)}s timeout=${str(pr.timeoutSeconds ?? 1)}s period=${str(pr.periodSeconds ?? 10)}s #success=${str(pr.successThreshold ?? 1)} #failure=${str(pr.failureThreshold ?? 3)}`;
}

/** A container's state as kubectl prints it, with the reason and exit code under it. */
function state(out: Out, indent: number, label: string, s: unknown): void {
  const st = obj(s);
  const [kind, detail] = Object.entries(st)[0] ?? [];
  if (!kind) return;
  const d = obj(detail);
  out.field(indent, label, kind[0]!.toUpperCase() + kind.slice(1));
  out.field(indent + 2, "Reason", d.reason);
  out.field(indent + 2, "Message", d.message);
  if (d.exitCode !== undefined) out.field(indent + 2, "Exit Code", d.exitCode);
  if (d.signal !== undefined) out.field(indent + 2, "Signal", d.signal);
  out.field(indent + 2, "Started", time(d.startedAt));
  out.field(indent + 2, "Finished", time(d.finishedAt));
}

function envFrom(e: Obj): string {
  const vf = obj(e.valueFrom);
  if (vf.secretKeyRef) return `<set to the key '${str(obj(vf.secretKeyRef).key)}' in secret '${str(obj(vf.secretKeyRef).name)}'>`;
  if (vf.configMapKeyRef) return `<set to the key '${str(obj(vf.configMapKeyRef).key)}' of config map '${str(obj(vf.configMapKeyRef).name)}'>`;
  if (vf.fieldRef) return `(${str(obj(vf.fieldRef).apiVersion || "v1")}:${str(obj(vf.fieldRef).fieldPath)})`;
  if (vf.resourceFieldRef) return `${str(obj(vf.resourceFieldRef).resource)}`;
  return str(e.value);
}

function containers(out: Out, indent: number, label: string, specs: Obj[], statuses: Obj[]): void {
  if (specs.length === 0) return;
  out.text(`${" ".repeat(indent)}${label}:`);
  const pad = indent + 2;
  for (const c of specs) {
    const cs = statuses.find((s) => s.name === c.name) ?? {};
    out.text(`${" ".repeat(pad)}${str(c.name)}:`);
    out.field(pad + 2, "Container ID", cs.containerID);
    out.field(pad + 2, "Image", c.image);
    out.field(pad + 2, "Image ID", cs.imageID);
    const ports = list(c.ports).map((p) => `${str(p.containerPort)}/${str(p.protocol || "TCP")}${p.name ? ` (${str(p.name)})` : ""}`);
    out.field(pad + 2, ports.length > 1 ? "Ports" : "Port", ports.join(", "), true);
    if (c.command) out.field(pad + 2, "Command", (c.command as unknown[]).map(str).join(" "));
    if (c.args) out.field(pad + 2, "Args", (c.args as unknown[]).map(str).join(" "));
    if (Object.keys(cs).length > 0) {
      state(out, pad + 2, "State", cs.state);
      state(out, pad + 2, "Last State", cs.lastState);
      out.field(pad + 2, "Ready", cs.ready ? "True" : "False");
      out.field(pad + 2, "Restart Count", cs.restartCount ?? 0);
    }
    const res = obj(c.resources);
    quantities(out, pad + 2, "Limits", res.limits);
    quantities(out, pad + 2, "Requests", res.requests);
    if (c.livenessProbe) out.field(pad + 2, "Liveness", probe(c.livenessProbe));
    if (c.readinessProbe) out.field(pad + 2, "Readiness", probe(c.readinessProbe));
    if (c.startupProbe) out.field(pad + 2, "Startup", probe(c.startupProbe));
    const env = list(c.env);
    const from = list(c.envFrom);
    if (env.length === 0 && from.length === 0) {
      out.field(pad + 2, "Environment", "", true);
    } else {
      for (const f of from) {
        const ref = f.configMapRef ? `${str(obj(f.configMapRef).name)}  ConfigMap` : `${str(obj(f.secretRef).name)}  Secret`;
        out.field(pad + 2, "Environment Variables from", ref);
      }
      if (env.length > 0) {
        out.text(`${" ".repeat(pad + 2)}Environment:`);
        for (const e of env) out.field(pad + 4, str(e.name), envFrom(e));
      }
    }
    const mounts = list(c.volumeMounts);
    if (mounts.length === 0) {
      out.field(pad + 2, "Mounts", "", true);
    } else {
      out.text(`${" ".repeat(pad + 2)}Mounts:`);
      for (const m of mounts) out.text(`${" ".repeat(pad + 4)}${str(m.mountPath)} from ${str(m.name)} (${m.readOnly ? "ro" : "rw"}${m.subPath ? `,path="${str(m.subPath)}"` : ""})`);
    }
  }
}

/** A volume's source in kubectl's words. */
function volume(out: Out, indent: number, v: Obj): void {
  out.text(`${" ".repeat(indent)}${str(v.name)}:`);
  const pad = indent + 2;
  const [type, raw] = Object.entries(v).find(([k]) => k !== "name") ?? ["", {}];
  const src = obj(raw);
  switch (type) {
    case "configMap":
      out.field(pad, "Type", "ConfigMap (a volume populated by a ConfigMap)");
      out.field(pad, "Name", src.name);
      out.field(pad, "Optional", src.optional ? "true" : "false");
      break;
    case "secret":
      out.field(pad, "Type", "Secret (a volume populated by a Secret)");
      out.field(pad, "SecretName", src.secretName);
      out.field(pad, "Optional", src.optional ? "true" : "false");
      break;
    case "persistentVolumeClaim":
      out.field(pad, "Type", "PersistentVolumeClaim (a reference to a PersistentVolumeClaim in the same namespace)");
      out.field(pad, "ClaimName", src.claimName);
      out.field(pad, "ReadOnly", src.readOnly ? "true" : "false");
      break;
    case "emptyDir":
      out.field(pad, "Type", "EmptyDir (a temporary directory that shares a pod's lifetime)");
      out.field(pad, "Medium", src.medium, true);
      out.field(pad, "SizeLimit", src.sizeLimit, true);
      break;
    case "hostPath":
      out.field(pad, "Type", "HostPath (bare host directory volume)");
      out.field(pad, "Path", src.path);
      break;
    case "projected":
      out.field(pad, "Type", "Projected (a volume that contains injected data from multiple sources)");
      for (const s of list(src.sources)) {
        if (s.serviceAccountToken) out.field(pad, "TokenExpirationSeconds", obj(s.serviceAccountToken).expirationSeconds);
        if (s.configMap) out.field(pad, "ConfigMapName", obj(s.configMap).name);
        if (s.secret) out.field(pad, "SecretName", obj(s.secret).name);
        if (s.downwardAPI) out.field(pad, "DownwardAPI", "true");
      }
      break;
    default:
      out.field(pad, "Type", type || "<unknown>");
  }
}

function tolerations(out: Out, tols: Obj[]): void {
  const text = tols.map((t) => {
    const key = str(t.key);
    const value = t.value ? `=${str(t.value)}` : "";
    const effect = t.effect ? `:${str(t.effect)}` : "";
    const op = t.operator === "Exists" ? " op=Exists" : "";
    const secs = t.tolerationSeconds !== undefined ? ` for ${str(t.tolerationSeconds)}s` : "";
    return `${key}${value}${effect}${op}${secs}`;
  });
  if (text.length === 0) {
    out.field(0, "Tolerations", "", true);
    return;
  }
  text.forEach((line, i) => out.lines.push(`${(i === 0 ? "Tolerations:" : "").padEnd(WIDTH)}${line}`));
}

function conditions(out: Out, conds: Obj[], withReason: boolean): void {
  if (conds.length === 0) return;
  out.text("Conditions:");
  out.table(2, withReason ? ["Type", "Status", "Reason"] : ["Type", "Status"], conds.map((c) => (withReason ? [str(c.type), str(c.status), str(c.reason)] : [str(c.type), str(c.status)])));
}

function podTemplate(out: Out, template: Obj): void {
  const meta = obj(template.metadata);
  const spec = obj(template.spec);
  out.text("Pod Template:");
  out.pairs(2, "Labels", meta.labels);
  if (Object.keys(obj(meta.annotations)).length > 0) out.pairs(2, "Annotations", meta.annotations);
  out.field(2, "Service Account", spec.serviceAccountName);
  containers(out, 2, "Init Containers", list(spec.initContainers), []);
  containers(out, 2, "Containers", list(spec.containers), []);
  const vols = list(spec.volumes);
  if (vols.length === 0) out.field(2, "Volumes", "", true);
  else {
    out.text("  Volumes:");
    for (const v of vols) volume(out, 4, v);
  }
  if (spec.nodeSelector) out.pairs(2, "Node-Selectors", spec.nodeSelector);
  if (list(spec.tolerations).length > 0) {
    out.text("  Tolerations:");
    for (const t of list(spec.tolerations)) out.text(`    ${str(t.key)}${t.value ? `=${str(t.value)}` : ""}${t.effect ? `:${str(t.effect)}` : ""}`);
  }
}

function events(out: Out, evs: readonly KubeEvent[] | undefined): void {
  if (!evs) return;
  if (evs.length === 0) {
    out.field(0, "Events", "", true);
    return;
  }
  out.text("Events:");
  const sorted = [...evs].sort((a, b) => Date.parse(a.lastSeen) - Date.parse(b.lastSeen));
  out.table(2, ["Type", "Reason", "Age", "From", "Message"], sorted.map((e) => [
    e.type,
    e.reason,
    e.count > 1 ? `${formatAge(e.lastSeen)} (x${e.count} over ${formatAge(e.firstSeen)})` : formatAge(e.lastSeen),
    e.source || "",
    e.message.replace(/\s*\n\s*/g, " "),
  ]));
}

/** A Secret value's size as kubectl says it; the server sends REDACTED unless asked for the values. */
function secretBytes(b64: string): string {
  if (b64 === "REDACTED") return "<hidden>";
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return `${Math.max(0, Math.floor((b64.length * 3) / 4) - pad)} bytes`;
}

function selectorText(sel: unknown): string {
  const s = obj(sel);
  const ml = obj(s.matchLabels ?? (s.matchExpressions ? {} : s));
  const parts = Object.entries(ml).map(([k, v]) => `${k}=${str(v)}`);
  for (const e of list(s.matchExpressions)) parts.push(`${str(e.key)} ${str(e.operator).toLowerCase()} (${(e.values as unknown[] | undefined ?? []).map(str).join(",")})`);
  return parts.join(",");
}

/** Kinds whose describe has a Pods Status line, counted from the pods they control. */
export const PODS_STATUS_KINDS = new Set(["StatefulSet", "ReplicaSet", "DaemonSet"]);

/**
 * kubectl's Pods Status: the pods whose controller is the object, by phase
 * (Pending is Waiting). Undefined while they load, null when they couldn't
 * be listed. The controller is matched by kind and name (the pods are the
 * namespace's that match its selector); kubectl also compares the UID, which
 * only tells a deleted namesake's last pods apart.
 */
function podsStatus(kind: string, name: unknown, pods: readonly unknown[] | null | undefined): string {
  if (pods === undefined) return "(loading the pods)";
  if (pods === null) return "(couldn't list the pods)";
  const count = { Running: 0, Waiting: 0, Succeeded: 0, Failed: 0 };
  for (const p of pods) {
    const pod = obj(p);
    const owner = list(obj(pod.metadata).ownerReferences).find((r) => r.controller === true);
    if (!owner || owner.kind !== kind || owner.name !== name) continue;
    const phase = str(obj(pod.status).phase);
    if (phase === "Running") count.Running++;
    else if (phase === "Pending") count.Waiting++;
    else if (phase === "Succeeded") count.Succeeded++;
    else if (phase === "Failed") count.Failed++;
  }
  return `${count.Running} Running / ${count.Waiting} Waiting / ${count.Succeeded} Succeeded / ${count.Failed} Failed`;
}

/**
 * The describe text of an object. events is the object's events (undefined
 * while they load: the section is left out rather than shown empty). pods is
 * the pods of its namespace that match a StatefulSet's, ReplicaSet's or
 * DaemonSet's selector, for its Pods Status (undefined while they load, null
 * when they couldn't be listed).
 */
export function describeObject(resource: unknown, evs?: readonly KubeEvent[], pods?: readonly unknown[] | null): string {
  const o = obj(resource);
  const kind = str(o.kind);
  const meta = obj(o.metadata);
  const spec = obj(o.spec);
  const status = obj(o.status);
  const out = new Out();

  out.field(0, "Name", meta.name);
  if (meta.namespace) out.field(0, "Namespace", meta.namespace);
  if (kind === "Pod") {
    if (spec.priority !== undefined) out.field(0, "Priority", spec.priority);
    if (spec.priorityClassName) out.field(0, "Priority Class Name", spec.priorityClassName);
    out.field(0, "Service Account", spec.serviceAccountName || "default");
    out.field(0, "Node", spec.nodeName ? `${str(spec.nodeName)}${status.hostIP ? `/${str(status.hostIP)}` : ""}` : "", true);
    out.field(0, "Start Time", time(status.startTime));
  }
  out.pairs(0, "Labels", meta.labels);
  out.pairs(0, "Annotations", Object.fromEntries(Object.entries(obj(meta.annotations)).filter(([k]) => k !== "kubectl.kubernetes.io/last-applied-configuration")), ": ");
  out.field(0, "CreationTimestamp", time(meta.creationTimestamp));
  if (meta.deletionTimestamp) out.field(0, "Terminating", time(meta.deletionTimestamp));
  const owners = list(meta.ownerReferences).filter((r) => r.controller !== false);
  if (owners.length > 0) out.field(0, "Controlled By", owners.map((r) => `${str(r.kind)}/${str(r.name)}`).join(", "));

  switch (kind) {
    case "Pod": {
      out.field(0, "Status", meta.deletionTimestamp ? "Terminating" : status.phase);
      out.field(0, "Reason", status.reason);
      out.field(0, "Message", status.message);
      out.field(0, "IP", status.podIP, true);
      const ips = list(status.podIPs).map((p) => str(p.ip));
      if (ips.length > 0) {
        out.text("IPs:");
        for (const ip of ips) out.field(2, "IP", ip);
      }
      containers(out, 0, "Init Containers", list(spec.initContainers), list(status.initContainerStatuses));
      containers(out, 0, "Containers", list(spec.containers), list(status.containerStatuses));
      conditions(out, list(status.conditions), false);
      const vols = list(spec.volumes);
      if (vols.length === 0) out.field(0, "Volumes", "", true);
      else {
        out.text("Volumes:");
        for (const v of vols) volume(out, 2, v);
      }
      out.field(0, "QoS Class", status.qosClass, true);
      out.pairs(0, "Node-Selectors", spec.nodeSelector);
      tolerations(out, list(spec.tolerations));
      break;
    }
    case "Deployment":
    case "StatefulSet":
    case "ReplicaSet":
    case "DaemonSet": {
      out.field(0, "Selector", selectorText(spec.selector), true);
      if (kind === "DaemonSet") {
        out.field(0, "Desired Number of Nodes Scheduled", status.desiredNumberScheduled ?? 0);
        out.field(0, "Current Number of Nodes Scheduled", status.currentNumberScheduled ?? 0);
        out.field(0, "Number of Nodes Scheduled with Up-to-date Pods", status.updatedNumberScheduled ?? 0);
        out.field(0, "Number of Nodes Scheduled with Available Pods", status.numberAvailable ?? 0);
        out.field(0, "Number of Nodes Misscheduled", status.numberMisscheduled ?? 0);
        out.field(0, "Pods Status", podsStatus(kind, meta.name, pods));
      } else if (kind === "Deployment") {
        out.field(0, "Replicas", `${str(spec.replicas ?? 1)} desired | ${str(status.updatedReplicas ?? 0)} updated | ${str(status.replicas ?? 0)} total | ${str(status.availableReplicas ?? 0)} available | ${str(status.unavailableReplicas ?? 0)} unavailable`);
        const strategy = obj(spec.strategy);
        out.field(0, "StrategyType", strategy.type || "RollingUpdate");
        out.field(0, "MinReadySeconds", spec.minReadySeconds ?? 0);
        const ru = obj(strategy.rollingUpdate);
        if (strategy.type !== "Recreate") out.field(0, "RollingUpdateStrategy", `${str(ru.maxUnavailable ?? "25%")} max unavailable, ${str(ru.maxSurge ?? "25%")} max surge`);
      } else {
        out.field(0, "Replicas", `${str(status.replicas ?? 0)} current / ${str(spec.replicas ?? 1)} desired`);
        out.field(0, "Pods Status", podsStatus(kind, meta.name, pods));
        if (kind === "StatefulSet") out.field(0, "Update Strategy", obj(spec.updateStrategy).type || "RollingUpdate");
      }
      podTemplate(out, obj(spec.template));
      conditions(out, list(status.conditions), true);
      break;
    }
    case "Job":
      out.field(0, "Parallelism", spec.parallelism ?? 1);
      out.field(0, "Completions", spec.completions ?? "<unset>");
      out.field(0, "Start Time", time(status.startTime));
      out.field(0, "Completed At", time(status.completionTime));
      out.field(0, "Pods Statuses", `${str(status.active ?? 0)} Active / ${str(status.succeeded ?? 0)} Succeeded / ${str(status.failed ?? 0)} Failed`);
      podTemplate(out, obj(spec.template));
      break;
    case "CronJob":
      out.field(0, "Schedule", spec.schedule);
      out.field(0, "Concurrency Policy", spec.concurrencyPolicy || "Allow");
      out.field(0, "Suspend", spec.suspend ? "True" : "False");
      out.field(0, "Last Schedule Time", time(status.lastScheduleTime));
      out.field(0, "Active Jobs", list(status.active).map((j) => str(j.name)).join(", "), true);
      podTemplate(out, obj(obj(obj(spec.jobTemplate).spec).template));
      break;
    case "Service": {
      out.field(0, "Selector", Object.entries(obj(spec.selector)).map(([k, v]) => `${k}=${str(v)}`).join(","), true);
      out.field(0, "Type", spec.type || "ClusterIP");
      out.field(0, "IP Family Policy", spec.ipFamilyPolicy);
      out.field(0, "IP Families", (spec.ipFamilies as unknown[] | undefined ?? []).map(str).join(","));
      out.field(0, "IP", spec.clusterIP);
      out.field(0, "IPs", (spec.clusterIPs as unknown[] | undefined ?? []).map(str).join(","));
      if (spec.externalIPs) out.field(0, "External IPs", (spec.externalIPs as unknown[]).map(str).join(","));
      const lb = list(obj(status.loadBalancer).ingress).map((i) => str(i.ip || i.hostname));
      if (lb.length > 0) out.field(0, "LoadBalancer Ingress", lb.join(", "));
      for (const p of list(spec.ports)) {
        out.field(0, "Port", `${str(p.name || "<unset>")}  ${str(p.port)}/${str(p.protocol || "TCP")}`);
        out.field(0, "TargetPort", `${str(p.targetPort ?? p.port)}/${str(p.protocol || "TCP")}`);
        if (p.nodePort) out.field(0, "NodePort", `${str(p.name || "<unset>")}  ${str(p.nodePort)}/${str(p.protocol || "TCP")}`);
      }
      out.field(0, "Session Affinity", spec.sessionAffinity || "None");
      break;
    }
    case "Node": {
      out.field(0, "Unschedulable", spec.unschedulable ? "true" : "false");
      const taints = list(spec.taints).map((t) => taintText({ key: str(t.key), value: str(t.value), effect: str(t.effect) }));
      if (taints.length === 0) out.field(0, "Taints", "", true);
      else taints.forEach((line, i) => out.lines.push(`${(i === 0 ? "Taints:" : "").padEnd(WIDTH)}${line}`));
      if (list(status.conditions).length > 0) {
        out.text("Conditions:");
        out.table(2, ["Type", "Status", "Reason", "Message"], list(status.conditions).map((c) => [str(c.type), str(c.status), str(c.reason), str(c.message)]));
      }
      const addrs = list(status.addresses);
      if (addrs.length > 0) {
        out.text("Addresses:");
        for (const a of addrs) out.field(2, str(a.type), a.address);
      }
      quantities(out, 0, "Capacity", status.capacity);
      quantities(out, 0, "Allocatable", status.allocatable);
      const info = obj(status.nodeInfo);
      if (Object.keys(info).length > 0) {
        out.text("System Info:");
        out.field(2, "Kernel Version", info.kernelVersion);
        out.field(2, "OS Image", info.osImage);
        out.field(2, "Operating System", info.operatingSystem);
        out.field(2, "Architecture", info.architecture);
        out.field(2, "Container Runtime Version", info.containerRuntimeVersion);
        out.field(2, "Kubelet Version", info.kubeletVersion);
      }
      out.field(0, "PodCIDR", spec.podCIDR);
      out.field(0, "ProviderID", spec.providerID);
      break;
    }
    case "ConfigMap":
    case "Secret": {
      out.field(0, "Type", o.type);
      out.text("");
      out.text("Data");
      out.text("====");
      const data = obj(o.data);
      for (const [k, v] of Object.entries(data)) {
        if (kind === "Secret") out.text(`${k}:  ${secretBytes(str(v))}`);
        else {
          out.text(`${k}:`);
          out.text("----");
          out.text(str(v));
          out.text("");
        }
      }
      break;
    }
    case "RoleBinding":
    case "ClusterRoleBinding": {
      const ref = obj(o.roleRef);
      out.text("Role:");
      out.text(`  Kind:  ${str(ref.kind)}`);
      out.text(`  Name:  ${str(ref.name)}`);
      out.text("Subjects:");
      out.table(2, ["Kind", "Name", "Namespace"], list(o.subjects).map((sub) => [str(sub.kind), str(sub.name), str(sub.namespace)]));
      break;
    }
    case "Role":
    case "ClusterRole": {
      // As kubectl: a row per resource and name, or URL and verb, the lists in brackets.
      const brackets = (v: readonly string[]) => `[${v.join(" ")}]`;
      const rows = kubectlRuleRows(list(o.rules)).map((r) => [r.resource, brackets(r.nonResourceURLs), brackets(r.resourceNames), brackets(r.verbs)]);
      out.text("PolicyRule:");
      out.table(2, ["Resources", "Non-Resource URLs", "Resource Names", "Verbs"], rows);
      break;
    }
    case "EndpointSlice": {
      out.field(0, "AddressType", o.addressType);
      out.text("Ports:");
      out.table(2, ["Name", "Port", "Protocol"], list(o.ports).map((p) => [str(p.name) || "<unset>", str(p.port) || "<unset>", str(p.protocol) || "TCP"]));
      const eps = list(o.endpoints);
      if (eps.length === 0) out.field(0, "Endpoints", "", true);
      else out.text("Endpoints:");
      for (const ep of eps) {
        const cond = obj(ep.conditions);
        const ref = obj(ep.targetRef);
        out.text(`  - Addresses:  ${(Array.isArray(ep.addresses) ? ep.addresses : []).map(str).join(",")}`);
        out.text("    Conditions:");
        out.text(`      Ready:    ${cond.ready === undefined ? "<unset>" : str(cond.ready)}`);
        out.text(`    Hostname:   ${str(ep.hostname) || "<unset>"}`);
        out.text(`    TargetRef:  ${ref.kind ? `${str(ref.kind)}/${str(ref.name)}` : "<unset>"}`);
        out.text(`    NodeName:   ${str(ep.nodeName) || "<unset>"}`);
        out.text(`    Zone:       ${str(ep.zone) || "<unset>"}`);
      }
      break;
    }
    default: {
      // Anything else: its fields one a line, spec and status included;
      // a StorageClass or a PriorityClass keeps its at the top level.
      const flat = (prefix: string, v: unknown, indent: number) => {
        if (isObj(v)) {
          out.text(`${" ".repeat(indent)}${prefix}:`);
          for (const [k, child] of Object.entries(v)) flat(k, child, indent + 2);
        } else if (Array.isArray(v)) {
          out.text(`${" ".repeat(indent)}${prefix}:`);
          for (const item of v) out.text(`${" ".repeat(indent + 2)}${isObj(item) ? JSON.stringify(item) : str(item)}`);
        } else {
          out.field(indent, prefix, v, true);
        }
      };
      for (const [key, v] of Object.entries(o)) {
        if (key === "apiVersion" || key === "kind" || key === "metadata") continue;
        if (isObj(v) && Object.keys(v).length === 0) continue;
        flat(key.charAt(0).toUpperCase() + key.slice(1), v, 0);
      }
    }
  }
  events(out, evs);
  return out.lines.join("\n");
}
