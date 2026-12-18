// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Columns and actions for Nodes, Namespaces, Events, Leases, admission
 * webhooks, APIServices and CustomResourceDefinitions.
 */
import type { QueryClient } from "@tanstack/react-query";
import { ArrowDownToLine, CornerDownLeft, PauseCircle, PlayCircle } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { previousListKind } from "@/components/resource-list/lastListKind";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { runBulk } from "@/lib/bulk";
import { nodeCloud } from "@/lib/node-cloud";
import { cordonNode, drainNode, uncordonNode } from "@/lib/node-drain";
import { formatCores, formatMemory, quantityValue } from "@/lib/quantity";
import { taintText } from "@/lib/taint";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

import { hrefFor, listHref } from "../paths";
import { currentRegistry } from "../registry";
import { eventTypeText } from "../status";
import type { KindAction, KindExtras, KubeObject, PrimaryColumn, Row } from "../types";
import { Clipped, Meter } from "./config";
import { Age, CellLink, col, type Column, get, Mono, Muted, num, ObjectLink, str, useListData } from "./helpers";

const h = (key: string) => () => t(`resourceList.col.${key}`);

const uniq = (xs: string[]) => [...new Set(xs)];

// Nodes

const ROLE_PREFIX = "node-role.kubernetes.io/";

/** Roles from node-role.kubernetes.io/<role> labels (and the older kubernetes.io/role). */
export function nodeRoles(obj: KubeObject): string[] {
  const labels = obj.metadata.labels ?? {};
  const roles = Object.keys(labels).filter((k) => k.startsWith(ROLE_PREFIX)).map((k) => k.slice(ROLE_PREFIX.length)).filter(Boolean);
  if (labels["kubernetes.io/role"]) roles.push(labels["kubernetes.io/role"]);
  return uniq(roles).sort();
}

interface Taint {
  key: string;
  value?: string;
  effect: string;
}

/** Taints other than the one cordoning adds, which the Status column already shows. */
export function nodeTaints(obj: KubeObject): string[] {
  const taints = (get(obj, "spec.taints") as Taint[] | undefined) ?? [];
  return taints.filter((x) => x.key !== "node.kubernetes.io/unschedulable").map(taintText);
}

const nodeInfo = (r: Row, field: string) => str(r.obj, `status.nodeInfo.${field}`);

function internalIP(obj: KubeObject): string {
  const addrs = (get(obj, "status.addresses") as { type: string; address: string }[] | undefined) ?? [];
  return addrs.find((a) => a.type === "InternalIP")?.address ?? "";
}

function allocatable(obj: KubeObject, what: "cpu" | "memory"): number | undefined {
  return what === "cpu" ? quantityValue(str(obj, "status.allocatable.cpu")) : quantityValue(str(obj, "status.allocatable.memory"));
}

function allocatableText(obj: KubeObject): string {
  const cpu = allocatable(obj, "cpu");
  const mem = allocatable(obj, "memory");
  const pods = str(obj, "status.allocatable.pods");
  return [
    cpu !== undefined ? formatCores(cpu) : "",
    mem !== undefined ? formatMemory(mem) : "",
    pods ? t("resourceList.cluster.podCount", { count: Number(pods) }) : "",
  ].filter(Boolean).join(" · ");
}

function NodeUsageCell({ row, what }: { row: Row; what: "cpu" | "memory" }) {
  const { nodeMetrics } = useListData();
  const m = nodeMetrics?.get(row.obj.metadata.name);
  if (!m) return <Muted />;
  const pct = what === "cpu" ? m.cpuPercent : m.memoryPercent;
  const alloc = allocatable(row.obj, what);
  const total = alloc === undefined ? "" : what === "cpu" ? formatCores(alloc) : formatMemory(alloc);
  const title = total ? t("resourceList.cluster.inUseOf", { percent: Math.round(pct), total }) : undefined;
  return <Meter ratio={pct / 100} label={`${Math.round(pct)}%`} title={title} />;
}

const cloud = (r: Row) => nodeCloud(r.obj);

const nodes: Column[] = [
  col({
    id: "roles", priority: 3, header: h("roles"), width: "minmax(7rem, 0.8fr)",
    text: (r) => nodeRoles(r.obj).join(", "),
    cell: (r) => <Clipped text={nodeRoles(r.obj).join(", ")} className="text-content-secondary" />,
  }),
  col({ id: "version", priority: 4, header: h("version"), width: "7rem", sort: (r) => nodeInfo(r, "kubeletVersion"), cell: (r) => <Mono className="block text-content-secondary">{nodeInfo(r, "kubeletVersion") || "–"}</Mono> }),
  col({
    id: "cpu", priority: 3, header: h("cpu"), width: "6rem", hideEmpty: true,
    sort: (r, d) => d.nodeMetrics?.get(r.obj.metadata.name)?.cpuPercent,
    cell: (r) => <NodeUsageCell row={r} what="cpu" />,
  }),
  col({
    id: "memory", priority: 3, header: h("memory"), width: "6rem", hideEmpty: true,
    sort: (r, d) => d.nodeMetrics?.get(r.obj.metadata.name)?.memoryPercent,
    cell: (r) => <NodeUsageCell row={r} what="memory" />,
  }),
  col({ id: "internalIP", header: h("internalIP"), width: "7.5rem", wide: true, sort: (r) => internalIP(r.obj), cell: (r) => <Mono className="block">{internalIP(r.obj) || "–"}</Mono> }),
  col({
    id: "osArch", header: h("osArch"), width: "7rem", wide: true,
    sort: (r) => `${nodeInfo(r, "operatingSystem")}/${nodeInfo(r, "architecture")}`,
    cell: (r) => <Clipped text={nodeInfo(r, "operatingSystem") ? `${nodeInfo(r, "operatingSystem")}/${nodeInfo(r, "architecture")}` : ""} className="text-content-secondary" />,
  }),
  col({ id: "osImage", header: h("osImage"), width: "minmax(8rem, 1fr)", wide: true, sort: (r) => nodeInfo(r, "osImage"), cell: (r) => <Clipped text={nodeInfo(r, "osImage")} className="text-content-secondary" /> }),
  col({ id: "kernel", header: h("kernel"), width: "minmax(7rem, 1fr)", wide: true, sort: (r) => nodeInfo(r, "kernelVersion"), cell: (r) => <Clipped text={nodeInfo(r, "kernelVersion")} className="font-mono text-xs text-content-secondary" /> }),
  col({ id: "runtime", header: h("runtime"), width: "minmax(8rem, 1fr)", wide: true, sort: (r) => nodeInfo(r, "containerRuntimeVersion"), cell: (r) => <Clipped text={nodeInfo(r, "containerRuntimeVersion")} className="font-mono text-xs text-content-secondary" /> }),
  col({ id: "zone", header: h("zone"), width: "minmax(7rem, 0.8fr)", hideEmpty: true, sort: (r) => cloud(r).zone, cell: (r) => <Clipped text={cloud(r).zone ?? ""} className="font-mono text-xs text-content-secondary" /> }),
  col({ id: "instanceType", header: h("instanceType"), width: "minmax(7rem, 0.8fr)", hideEmpty: true, sort: (r) => cloud(r).instanceType, cell: (r) => <Clipped text={cloud(r).instanceType ?? ""} className="font-mono text-xs text-content-secondary" /> }),
  col({ id: "taints", header: h("taints"), width: "minmax(9rem, 1.2fr)", wide: true, text: (r) => nodeTaints(r.obj).join(" "), cell: (r) => <Clipped text={nodeTaints(r.obj).join(", ")} className="font-mono text-xs text-content-secondary" /> }),
  col({ id: "allocatable", header: h("allocatable"), width: "minmax(10rem, 1fr)", wide: true, text: (r) => allocatableText(r.obj), cell: (r) => <Clipped text={allocatableText(r.obj)} className="text-content-secondary" /> }),
];

const schedulable = (r: Row) => get(r.obj, "spec.unschedulable") !== true;

/** Cordons several nodes after one confirmation, each on its own cluster. */
async function cordonNodes(rows: Row[], queryClient: QueryClient): Promise<void> {
  if (rows.length === 1) return cordonNode(rows[0]!.obj.metadata.name, queryClient, rows[0]!.cluster);
  const names = rows.map((r) => r.obj.metadata.name);
  const ok = await confirm({
    title: t("resourceList.cluster.cordonMany", { count: names.length }),
    description: t("resourceList.cluster.cordonManyBody", { names: names.join(", ") }),
    confirmLabel: t("resourceList.cluster.cordon"),
    variant: "warning",
    guard: { clusters: [...new Set(rows.flatMap((r) => (r.cluster ? [r.cluster] : [])))] },
  });
  if (!ok) return;
  const results = await runBulk(rows, (r) => apiClient.post(`/api/v1/nodes/${P(r.obj.metadata.name)}/cordon`, undefined, { cluster: r.cluster }), {
    progress: (done, count) => t("resourceList.cluster.cordoning", { done, count }),
  });
  void queryClient.invalidateQueries({ queryKey: ["nodes"] });
  void queryClient.invalidateQueries({ queryKey: ["objects", "", "nodes"] });
  const failed = results.findIndex((r) => r.status === "rejected");
  if (failed < 0) kubeToast.success(t("resourceList.cluster.cordoned", { count: names.length }));
  else kubeToast.apiError(t("cluster.failedToCordon", { nodeName: names[failed] }), (results[failed] as PromiseRejectedResult).reason);
}

export const NODE_ACTIONS: KindAction[] = [
  {
    id: "cordon", label: () => t("resourceList.cluster.cordon"), icon: PauseCircle, mutates: true, bulk: true, anyCluster: true,
    needs: { verb: "patch", action: "node:cordon" },
    when: schedulable,
    run: (rows, ctx) => cordonNodes(rows, ctx.queryClient),
  },
  {
    id: "uncordon", label: () => t("resourceList.cluster.uncordon"), icon: PlayCircle, mutates: true, bulk: true, anyCluster: true,
    needs: { verb: "patch", action: "node:cordon" },
    when: (r) => !schedulable(r),
    run: async (rows, ctx) => { for (const r of rows) await uncordonNode(r.obj.metadata.name, ctx.queryClient, r.cluster); },
  },
  {
    // Each drain asks for its node's name and follows its own progress, on the node's own cluster.
    id: "drain", label: () => t("resourceList.cluster.drain"), icon: ArrowDownToLine, mutates: true, danger: true, bulk: true, anyCluster: true,
    needs: { verb: "patch", action: "node:drain" },
    run: async (rows, ctx) => { for (const r of rows) await drainNode(r.obj.metadata.name, ctx.queryClient, r.cluster); },
  },
];

// Namespaces

const PSA_PREFIX = "pod-security.kubernetes.io/";
const PSA_MODES = ["enforce", "warn", "audit"] as const;

/**
 * Pod Security Admission levels from a namespace's labels, e.g.
 * "privileged · warn, audit: baseline". Enforce comes first and without a
 * prefix, since it's the one that rejects pods; warn and audit are left out
 * when they match it.
 */
export function podSecurityText(labels: Record<string, string> | undefined): string {
  const l = labels ?? {};
  const enforce = l[`${PSA_PREFIX}enforce`];
  const byLevel = new Map<string, string[]>();
  for (const mode of PSA_MODES.slice(1)) {
    const level = l[`${PSA_PREFIX}${mode}`];
    if (level && level !== enforce) byLevel.set(level, [...(byLevel.get(level) ?? []), mode]);
  }
  return [enforce ?? "", ...[...byLevel].map(([level, modes]) => `${modes.join(", ")}: ${level}`)].filter(Boolean).join(" · ");
}

/** Labels worth showing: not the name label every namespace has, not the PSA ones shown on their own. */
export function namespaceLabels(labels: Record<string, string> | undefined): string[] {
  return Object.entries(labels ?? {})
    .filter(([k]) => k !== "kubernetes.io/metadata.name" && !k.startsWith(PSA_PREFIX))
    .map(([k, v]) => (v ? `${k}=${v}` : k));
}

const namespaces: Column[] = [
  col({
    id: "podSecurity", priority: 3, header: h("podSecurity"), width: "minmax(12rem, 1.3fr)",
    sort: (r) => podSecurityText(r.obj.metadata.labels),
    cell: (r) => {
      const text = podSecurityText(r.obj.metadata.labels);
      const full = PSA_MODES.map((m) => r.obj.metadata.labels?.[`${PSA_PREFIX}${m}`] ? `${PSA_PREFIX}${m}=${r.obj.metadata.labels[`${PSA_PREFIX}${m}`]}` : "").filter(Boolean).join("\n");
      return text ? <span className="block truncate text-content-secondary" title={full}>{text}</span> : <Muted />;
    },
  }),
  col({
    id: "labels", priority: 4, header: h("labels"), width: "minmax(12rem, 2fr)",
    text: (r) => namespaceLabels(r.obj.metadata.labels).join(" "),
    cell: (r) => {
      const all = namespaceLabels(r.obj.metadata.labels);
      if (all.length === 0) return <Muted />;
      return (
        <span className="block truncate font-mono text-xs text-content-secondary" title={all.join("\n")}>
          {all.slice(0, 3).join(", ")}
          {all.length > 3 && <span className="text-content-tertiary"> +{all.length - 3}</span>}
        </span>
      );
    },
  }),
];

// Events

interface InvolvedObject {
  kind?: string;
  name?: string;
  namespace?: string;
  apiVersion?: string;
  fieldPath?: string;
}

const involved = (r: Row) => (get(r.obj, "involvedObject") as InvolvedObject | undefined) ?? {};

/**
 * The namespace of the object an event is about: its own, or for an
 * object of a namespaced kind that names none, the event's, since
 * Kubernetes writes an event in its object's namespace (as the Events tab
 * reads it). An object of a cluster-scoped kind, such as a node, has none.
 */
export function involvedNamespace(event: KubeObject): string | undefined {
  const o = (get(event, "involvedObject") as InvolvedObject | undefined) ?? {};
  if (o.namespace) return o.namespace;
  const registry = currentRegistry();
  const kind = o.kind ? registry.forObject(o.apiVersion, o.kind) ?? registry.resolve(o.kind) : undefined;
  return kind?.namespaced ? event.metadata.namespace : undefined;
}

/** When an event last happened: a series' last sighting, the last timestamp, or the event time. */
export function eventLastSeen(obj: KubeObject): string | undefined {
  return str(obj, "series.lastObservedTime") || str(obj, "lastTimestamp") || str(obj, "eventTime") || str(obj, "firstTimestamp") || obj.metadata.creationTimestamp || undefined;
}

/** Newest first when sorted ascending, as Age is. */
function eventLastSeenKey(obj: KubeObject): number | undefined {
  const ts = eventLastSeen(obj);
  const ms = ts ? Date.parse(ts) : NaN;
  return Number.isNaN(ms) ? undefined : -ms;
}

export function eventCount(obj: KubeObject): number {
  return num(obj, "count") ?? num(obj, "series.count") ?? 1;
}

/**
 * The event's reason as a link to the event, on the row's cluster: the
 * row's own link, which the keyboard and screen readers reach in a cell
 * (DataList's rowHref). A click goes through it to the link under the
 * cells (data-row-link), so it opens the event as the row does, beside
 * the list where the pane is on.
 */
function EventLink({ row, className, children }: { row: Row; className?: string; children: ReactNode }) {
  const { namespace, name } = row.obj.metadata;
  const href = hrefFor({ kind: "Event", apiVersion: "v1", namespace, name });
  return href ? <CellLink to={href} className={className} data-row-link="">{children}</CellLink> : <span className={className}>{children}</span>;
}

/**
 * What the Type, Reason and Message columns say, as one line under the
 * object on a phone: "Warning · BackOff · Back-off restarting…". A normal
 * event leaves its type out; a warning's is in the warning tone, as in the
 * Type column.
 */
function EventLine({ row }: { row: Row }) {
  const type = str(row.obj, "type") || "Normal";
  const reason = str(row.obj, "reason");
  const message = str(row.obj, "message");
  const parts = [
    type !== "Normal" && <span className={type === "Warning" ? "font-medium text-status-warning" : "text-content-secondary"}>{eventTypeText(type)}</span>,
    reason && <EventLink row={row} className="text-content">{reason}</EventLink>,
    message && <span className="text-content-secondary">{message}</span>,
  ].filter(Boolean);
  return <>{parts.map((part, i) => <Fragment key={i}>{i > 0 && <span className="text-content-tertiary"> · </span>}{part}</Fragment>)}</>;
}

const eventPrimary: PrimaryColumn = {
  header: h("object"),
  text: (r) => {
    const o = involved(r);
    return o.kind ? `${o.kind}/${o.name ?? ""}` : (o.name ?? r.obj.metadata.name);
  },
  // The row opens the event, as Enter does; the object has its own link.
  link: (r) => {
    const o = involved(r);
    return o.kind && o.name ? hrefFor({ kind: o.kind, apiVersion: o.apiVersion, namespace: involvedNamespace(r.obj), name: o.name }) : undefined;
  },
  phoneLine: (r) => <EventLine row={r} />,
  // Last seen, as on a wide screen and in kubectl get events: the list is sorted by it.
  phoneTime: "lastSeen",
};

const events: Column[] = [
  col({
    id: "type", priority: 2, header: h("type"), width: "5.5rem",
    sort: (r) => str(r.obj, "type"),
    text: (r) => eventTypeText(str(r.obj, "type") || "Normal"),
    cell: (r) => {
      const type = str(r.obj, "type") || "Normal";
      return <span className={type === "Warning" ? "font-medium text-status-warning" : "text-content-tertiary"}>{eventTypeText(type)}</span>;
    },
  }),
  col({ id: "reason", priority: 2, header: h("reason"), width: "minmax(8.5rem, 1fr)", sort: (r) => str(r.obj, "reason"), cell: (r) => (str(r.obj, "reason") ? <EventLink row={r} className="block min-w-0"><Clipped text={str(r.obj, "reason")} /></EventLink> : <Muted />) }),
  col({ id: "message", priority: 3, header: h("message"), width: "minmax(14rem, 2.8fr)", text: (r) => str(r.obj, "message"), cell: (r) => <Clipped text={str(r.obj, "message")} className="text-content-secondary" /> }),
  col({
    id: "count", priority: 3, header: h("count"), width: "4.5rem", align: "end",
    sort: (r) => eventCount(r.obj),
    cell: (r) => <span className={cn("tabular-nums", eventCount(r.obj) > 1 ? "text-content-secondary" : "text-content-tertiary")}>{eventCount(r.obj)}</span>,
  }),
  col({ id: "lastSeen", priority: 2, header: h("lastSeen"), width: "5.5rem", align: "end", sort: (r) => eventLastSeenKey(r.obj), text: () => "", cell: (r) => <Age ts={eventLastSeen(r.obj)} /> }),
  col({
    id: "source", header: h("source"), width: "minmax(7rem, 1fr)", wide: true,
    sort: (r) => str(r.obj, "reportingComponent") || str(r.obj, "source.component"),
    cell: (r) => <Clipped text={str(r.obj, "reportingComponent") || str(r.obj, "source.component")} className="text-content-secondary" />,
  }),
];

// Leases

/** Whole hours or minutes when the seconds divide evenly: 40s, 2m, 1h. */
export function formatSeconds(s: number): string {
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600}h`;
  if (s >= 120 && s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

/** Not renewed within its duration: the holder is gone or stuck. */
export function leaseExpired(obj: KubeObject, now = Date.now()): boolean {
  const renew = str(obj, "spec.renewTime");
  const seconds = num(obj, "spec.leaseDurationSeconds");
  if (!renew || seconds === undefined) return false;
  const at = Date.parse(renew);
  return !Number.isNaN(at) && now - at > seconds * 1000;
}

const leases: Column[] = [
  col({
    id: "holder", priority: 2, header: h("holder"), width: "minmax(10rem, 1.6fr)",
    sort: (r) => str(r.obj, "spec.holderIdentity"),
    cell: (r) => {
      const holder = str(r.obj, "spec.holderIdentity");
      if (!holder) return <Muted />;
      // Node heartbeats are held by the node of the same name.
      if (r.obj.metadata.namespace === "kube-node-lease") return <span className="block truncate"><ObjectLink kind="Node" apiVersion="v1" name={holder} /></span>;
      return <Clipped text={holder} className="font-mono text-xs text-content-secondary" />;
    },
  }),
  col({
    id: "duration", priority: 4, header: h("duration"), width: "5.5rem", align: "end",
    sort: (r) => num(r.obj, "spec.leaseDurationSeconds"),
    cell: (r) => {
      const s = num(r.obj, "spec.leaseDurationSeconds");
      return s === undefined ? <Muted /> : <span className="tabular-nums text-content-secondary">{formatSeconds(s)}</span>;
    },
  }),
  col({
    id: "lastRenewed", priority: 3, header: h("lastRenewed"), width: "8rem", align: "end",
    sort: (r) => {
      const ms = Date.parse(str(r.obj, "spec.renewTime"));
      return Number.isNaN(ms) ? undefined : -ms;
    },
    text: (r) => (leaseExpired(r.obj) ? t("resourceList.cluster.expired") : ""),
    cell: (r) => {
      const ts = str(r.obj, "spec.renewTime");
      if (!ts) return <Muted />;
      if (!leaseExpired(r.obj)) return <Age ts={ts} />;
      return (
        <span className="inline-flex items-center gap-1.5 text-status-warning" title={t("resourceList.cluster.expiredHint")}>
          <span>{t("resourceList.cluster.expired")}</span>
          <Age ts={ts} />
        </span>
      );
    },
  }),
  col({
    id: "transitions", priority: 4, header: h("transitions"), width: "6.5rem", align: "end",
    sort: (r) => num(r.obj, "spec.leaseTransitions") ?? 0,
    cell: (r) => <span className="tabular-nums text-content-secondary">{num(r.obj, "spec.leaseTransitions") ?? 0}</span>,
  }),
];

// Admission webhooks

interface Webhook {
  name?: string;
  clientConfig?: { service?: { namespace?: string; name?: string; port?: number; path?: string }; url?: string };
  failurePolicy?: string;
  sideEffects?: string;
  timeoutSeconds?: number;
  rules?: { operations?: string[]; resources?: string[] }[];
}

const hooksOf = (obj: KubeObject) => (get(obj, "webhooks") as Webhook[] | undefined) ?? [];

/** Where the API server sends a webhook's requests: "ns/service:port/path" or the URL. */
export function webhookTarget(w: Webhook): string {
  const svc = w.clientConfig?.service;
  if (svc?.name) return `${svc.namespace ?? ""}/${svc.name}${svc.port && svc.port !== 443 ? `:${svc.port}` : ""}${svc.path ?? ""}`;
  return w.clientConfig?.url ?? "";
}

/** "Fail", "Ignore" or both; Fail is the API's default. */
export function failurePolicies(obj: KubeObject): string {
  return uniq(hooksOf(obj).map((w) => w.failurePolicy || "Fail")).join(", ");
}

/** "CREATE,UPDATE pods; DELETE namespaces" across a configuration's webhooks. */
export function webhookRules(obj: KubeObject): string {
  return uniq(hooksOf(obj).flatMap((w) => (w.rules ?? []).map((r) => `${(r.operations ?? []).join(",")} ${(r.resources ?? []).join(",")}`))).join("; ");
}

function WebhookTargets({ obj }: { obj: KubeObject }) {
  const hooks = hooksOf(obj);
  const targets = uniq(hooks.map(webhookTarget).filter(Boolean));
  if (targets.length === 0) return <Muted />;
  const firstSvc = hooks.find((w) => w.clientConfig?.service?.name)?.clientConfig?.service;
  return (
    <span className="block truncate font-mono text-xs text-content-secondary" title={targets.join("\n")}>
      {firstSvc && webhookTarget({ clientConfig: { service: firstSvc } }) === targets[0]
        ? <ObjectLink kind="Service" apiVersion="v1" namespace={firstSvc.namespace} name={firstSvc.name!}>{targets[0]}</ObjectLink>
        : targets[0]}
      {targets.length > 1 && <span className="text-content-tertiary"> +{targets.length - 1}</span>}
    </span>
  );
}

const webhookColumns: Column[] = [
  col({ id: "webhooks", priority: 3, header: h("webhooks"), width: "6rem", align: "end", sort: (r) => hooksOf(r.obj).length, cell: (r) => <span className="tabular-nums text-content-secondary">{hooksOf(r.obj).length}</span> }),
  col({ id: "failurePolicy", priority: 3, header: h("failurePolicy"), width: "7.5rem", sort: (r) => failurePolicies(r.obj), cell: (r) => <Clipped text={failurePolicies(r.obj)} className="text-content-secondary" /> }),
  col({ id: "endpoint", priority: 2, header: h("endpoint"), width: "minmax(12rem, 2fr)", text: (r) => hooksOf(r.obj).map(webhookTarget).join(" "), cell: (r) => <WebhookTargets obj={r.obj} /> }),
  col({ id: "rules", header: h("rules"), width: "minmax(12rem, 2fr)", wide: true, text: (r) => webhookRules(r.obj), cell: (r) => <Clipped text={webhookRules(r.obj)} className="font-mono text-xs text-content-secondary" /> }),
  col({
    id: "timeout", header: h("timeout"), width: "5.5rem", align: "end", wide: true,
    text: (r) => uniq(hooksOf(r.obj).map((w) => String(w.timeoutSeconds ?? 10))).join(", "),
    cell: (r) => <span className="tabular-nums text-content-secondary">{uniq(hooksOf(r.obj).map((w) => formatSeconds(w.timeoutSeconds ?? 10))).join(", ") || "–"}</span>,
  }),
  col({ id: "sideEffects", header: h("sideEffects"), width: "minmax(7rem, 1fr)", wide: true, text: (r) => uniq(hooksOf(r.obj).map((w) => w.sideEffects ?? "")).join(", "), cell: (r) => <Clipped text={uniq(hooksOf(r.obj).map((w) => w.sideEffects ?? "").filter(Boolean)).join(", ")} className="text-content-secondary" /> }),
];

// APIServices

const apiservices: Column[] = [
  col({
    id: "service", priority: 2, header: h("service"), width: "minmax(10rem, 1.5fr)",
    sort: (r) => (str(r.obj, "spec.service.name") ? `${str(r.obj, "spec.service.namespace")}/${str(r.obj, "spec.service.name")}` : ""),
    text: (r) => (str(r.obj, "spec.service.name") ? `${str(r.obj, "spec.service.namespace")}/${str(r.obj, "spec.service.name")}` : t("resourceList.cluster.local")),
    cell: (r) => {
      const name = str(r.obj, "spec.service.name");
      if (!name) return <span className="text-content-tertiary">{t("resourceList.cluster.local")}</span>;
      const ns = str(r.obj, "spec.service.namespace");
      return <span className="block truncate"><ObjectLink kind="Service" apiVersion="v1" namespace={ns} name={name}>{`${ns}/${name}`}</ObjectLink></span>;
    },
  }),
];

// CustomResourceDefinitions

interface CRDVersion {
  name: string;
  served?: boolean;
  storage?: boolean;
  deprecated?: boolean;
}

const crdVersions = (obj: KubeObject) => (get(obj, "spec.versions") as CRDVersion[] | undefined) ?? [];

/** The versions the API server serves, e.g. "v1, v1beta1". */
export function servedVersions(obj: KubeObject): string[] {
  return crdVersions(obj).filter((v) => v.served !== false).map((v) => v.name);
}

/** The list of a CRD's objects: its kind's list, /resources/<plural>.<group> until the registry knows the kind. */
export function crdListHref(obj: KubeObject): string | undefined {
  const plural = str(obj, "spec.names.plural");
  const group = str(obj, "spec.group");
  if (!plural || !group) return undefined;
  const id = `${plural}.${group}`;
  return listHref(currentRegistry().resolve(id) ?? id);
}

function versionsTitle(obj: KubeObject): string {
  return crdVersions(obj).map((v) => {
    const notes = [v.storage && t("resourceList.cluster.storageVersion"), v.deprecated && t("resourceList.cluster.deprecated"), v.served === false && t("resourceList.cluster.notServed")].filter(Boolean);
    return notes.length ? `${v.name} (${notes.join(", ")})` : v.name;
  }).join("\n");
}

const crds: Column[] = [
  col({ id: "group", priority: 2, header: h("group"), width: "minmax(9rem, 1.3fr)", sort: (r) => str(r.obj, "spec.group"), cell: (r) => <Clipped text={str(r.obj, "spec.group")} className="font-mono text-xs text-content-secondary" /> }),
  col({
    id: "kind", priority: 2, header: h("kind"), width: "minmax(8rem, 1fr)",
    sort: (r) => str(r.obj, "spec.names.kind"),
    cell: (r) => {
      const kind = str(r.obj, "spec.names.kind");
      const href = crdListHref(r.obj);
      if (!kind) return <Muted />;
      if (!href) return <Clipped text={kind} />;
      return (
        <span className="block truncate">
          <CellLink to={href} className="kg-list-above text-content-link hover:underline" title={t("resourceList.cluster.listOf", { kind })}>{kind}</CellLink>
        </span>
      );
    },
  }),
  col({
    id: "scope", priority: 3, header: h("scope"), width: "7rem",
    sort: (r) => str(r.obj, "spec.scope"),
    cell: (r) => <span className="text-content-secondary">{str(r.obj, "spec.scope") === "Cluster" ? t("resourceList.cluster.scopeCluster") : t("resourceList.cluster.scopeNamespaced")}</span>,
  }),
  col({
    id: "versions", priority: 3, header: h("versions"), width: "minmax(7rem, 1fr)",
    text: (r) => servedVersions(r.obj).join(", "),
    cell: (r) => {
      const served = servedVersions(r.obj);
      if (served.length === 0) return <Muted />;
      const deprecated = new Set(crdVersions(r.obj).filter((v) => v.deprecated).map((v) => v.name));
      return (
        <span className="block truncate font-mono text-xs text-content-secondary" title={versionsTitle(r.obj)}>
          {served.map((v, i) => (
            <Fragment key={v}>
              {i > 0 && ", "}
              <span className={cn(deprecated.has(v) && "text-status-warning")}>{v}</span>
            </Fragment>
          ))}
        </span>
      );
    },
  }),
  col({
    id: "shortNames", header: h("shortNames"), width: "minmax(6rem, 0.8fr)", wide: true,
    text: (r) => ((get(r.obj, "spec.names.shortNames") as string[] | undefined) ?? []).join(", "),
    cell: (r) => <Clipped text={((get(r.obj, "spec.names.shortNames") as string[] | undefined) ?? []).join(", ")} className="font-mono text-xs text-content-secondary" />,
  }),
];

/** u (or Enter) on a namespace: list it, back on the kind you came from, as in k9s. */
export const NAMESPACE_ACTIONS: KindAction[] = [
  {
    id: "use", label: () => t("resourceList.cluster.useNamespace"), icon: CornerDownLeft, key: "u",
    run: ([row], ctx) => {
      if (!row) return;
      // Only once the list may go: kept, the pane beside it stays on this namespace's list.
      ctx.navigate(listHref(previousListKind()), () => useAppStore.getState().setCurrentNamespace(row.obj.metadata.name));
    },
  },
];

export const CLUSTER_EXTRAS: Record<string, KindExtras> = {
  nodes: { columns: nodes, actions: NODE_ACTIONS },
  namespaces: { columns: namespaces, actions: NAMESPACE_ACTIONS },
  // z keeps the events that aren't Normal, as k9s's Ctrl-Z on events keeps Warning and Error ones.
  events: { columns: events, primary: eventPrimary, defaultSort: { column: "lastSeen", dir: "asc" }, attention: (r) => (str(r.obj, "type") || "Normal") !== "Normal" },
  leases: { columns: leases },
  mutatingwebhookconfigurations: { columns: webhookColumns },
  validatingwebhookconfigurations: { columns: webhookColumns },
  apiservices: { columns: apiservices },
  customresourcedefinitions: { columns: crds },
};
