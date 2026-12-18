// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { ContainerSquares } from "@/components/shared/ContainerSquares";
import { t } from "@/i18n";
import { jobTiming } from "@/lib/job-timing";
import { formatCores, formatMemoryUsage, quantityValue } from "@/lib/quantity";
import { cn, formatSpan } from "@/lib/utils";
import { formatResource, vpaMode } from "@/lib/vpa";

import type { KindExtras } from "../types";
import { Age, col, type Column, get, Images, images, type ListData, Mono, Muted, num, ObjectLink, Ratio, type Row, selectorText, str, useListData } from "./helpers";
import { CRONJOB_ACTIONS, forceDeleteAction, rollbackAction, scaleAction, setImageAction } from "./workloadActions";

const h = (key: string) => () => t(`resourceList.col.${key}`);

/** "2/3" from the server's summary, or from the object while there is none. */
function readyText(row: Row, ready: string, desired: string): string {
  return row.summary?.ready ?? `${num(row.obj, ready) ?? 0}/${num(row.obj, desired) ?? 0}`;
}

/** Short of ready only matters while the object should be running. */
function ReadyCell({ text, row }: { text: string; row: Row }) {
  const [r, total] = text.split("/").map(Number);
  const settled = row.summary?.tone === "neutral" || row.summary?.state === "Completed";
  return settled ? <span className="tabular-nums text-content-secondary">{text}</span> : <Ratio ready={r} total={total} />;
}

/** A pod's ready count, with a square for each of its containers. */
function PodReadyCell({ text, row }: { text: string; row: Row }) {
  const settled = row.summary?.tone === "neutral" || row.summary?.state === "Completed";
  return <ContainerSquares pod={row.obj} text={text} settled={settled} />;
}

const readySort = (text: string) => {
  const [r, total] = text.split("/").map(Number);
  return total ? (r ?? 0) / total : -1;
};

type Limited = { resources?: { limits?: Record<string, string> } };

/**
 * The pod's limit for cpu or memory: the pod-level one when the pod sets
 * it, else the sum of its containers' and native sidecars' (init
 * containers that keep running, whose usage is in the pod's), when every
 * one of them has one.
 */
export function podLimit(row: Row, what: "cpu" | "memory"): number | undefined {
  const own = quantityValue((get(row.obj, "spec.resources") as Limited["resources"])?.limits?.[what]);
  if (own !== undefined) return own || undefined;
  const sidecars = ((get(row.obj, "spec.initContainers") as (Limited & { restartPolicy?: string })[] | undefined) ?? [])
    .filter((c) => c.restartPolicy === "Always");
  const containers = [...((get(row.obj, "spec.containers") as Limited[] | undefined) ?? []), ...sidecars];
  let total = 0;
  for (const c of containers) {
    const q = quantityValue(c.resources?.limits?.[what]);
    if (q === undefined) return undefined;
    total += q;
  }
  return total || undefined;
}

/** At this share of its limit a pod is near being throttled (CPU) or killed (memory). */
const NEAR_LIMIT = 0.9;

/**
 * Usage, in amber when it is near the pod's limit. How it compares with the
 * request and the limit is in its tooltip; going over the request is normal.
 */
function UsageCell({ row, what }: { row: Row; what: "cpu" | "memory" }) {
  const { podMetrics } = useListData();
  const m = podMetrics?.get(`${row.obj.metadata.namespace}/${row.obj.metadata.name}`);
  if (!m) return <Muted />;
  const used = what === "cpu" ? m.cpuCores : m.memoryBytes;
  const ofRequest = what === "cpu" ? m.cpuUsagePercent : m.memoryUsagePercent;
  const limit = podLimit(row, what);
  const ofLimit = limit ? used / limit : undefined;
  const near = ofLimit !== undefined && ofLimit >= NEAR_LIMIT;
  const tip = [
    ofLimit !== undefined && t("resourceList.ofLimit", { percent: Math.round(ofLimit * 100) }),
    ofRequest > 0 && t("resourceList.ofRequest", { percent: Math.round(ofRequest) }),
  ].filter(Boolean).join(" · ");
  return (
    <span className={cn("tabular-nums", near ? "text-status-warning" : "text-content-secondary")} title={tip || undefined}>
      {what === "cpu" ? formatCores(used) : formatMemoryUsage(used)}
      {near && <span className="sr-only"> ({t("resourceList.nearLimit")})</span>}
    </span>
  );
}

function usageSort(row: Row, what: "cpu" | "memory", data: ListData) {
  const m = data.podMetrics?.get(`${row.obj.metadata.namespace}/${row.obj.metadata.name}`);
  return m ? (what === "cpu" ? m.cpuCores : m.memoryBytes) : undefined;
}

const pods: Column[] = [
  col({
    id: "ready", priority: 2, header: h("ready"), width: "5.25rem",
    sort: (r) => readySort(r.summary?.ready ?? ""),
    text: (r) => r.summary?.ready ?? "",
    cell: (r) => (r.summary?.ready ? <PodReadyCell text={r.summary.ready} row={r} /> : <Muted />),
  }),
  col({
    id: "restarts", priority: 3, header: h("restarts"), width: "4.5rem", align: "end",
    sort: (r) => r.summary?.restarts ?? 0,
    cell: (r) => {
      const n = r.summary?.restarts ?? 0;
      return <span className={cn("tabular-nums", n === 0 ? "text-content-tertiary" : r.summary?.problem === "CrashLoop" ? "text-status-error" : "text-content-secondary")}>{n}</span>;
    },
  }),
  col({
    id: "cpu", priority: 4, header: h("cpu"), width: "4.5rem", align: "end", hideEmpty: true,
    sort: (r, d) => usageSort(r, "cpu", d),
    cell: (r) => <UsageCell row={r} what="cpu" />,
  }),
  col({
    id: "memory", priority: 4, header: h("memory"), width: "5rem", align: "end", hideEmpty: true,
    sort: (r, d) => usageSort(r, "memory", d),
    cell: (r) => <UsageCell row={r} what="memory" />,
  }),
  col({
    id: "node", header: h("node"), width: "minmax(6rem, 1fr)",
    sort: (r) => str(r.obj, "spec.nodeName"),
    cell: (r) => {
      const node = str(r.obj, "spec.nodeName");
      return node ? <ObjectLink kind="Node" apiVersion="v1" name={node} /> : <Muted />;
    },
  }),
  col({ id: "ip", header: h("ip"), width: "7rem", wide: true, sort: (r) => str(r.obj, "status.podIP"), cell: (r) => <Mono>{str(r.obj, "status.podIP") || "–"}</Mono> }),
  col({ id: "images", header: h("images"), width: "minmax(8rem, 1.2fr)", wide: true, text: (r) => images(r.obj, "spec.containers").join(" "), cell: (r) => <Images list={images(r.obj, "spec.containers")} /> }),
  col({
    id: "owner", header: h("controlledBy"), width: "minmax(8rem, 1fr)", wide: true,
    text: (r) => r.obj.metadata.ownerReferences?.[0]?.name ?? "",
    cell: (r) => {
      const o = r.obj.metadata.ownerReferences?.find((x) => x.controller) ?? r.obj.metadata.ownerReferences?.[0];
      return o ? <ObjectLink kind={o.kind} apiVersion={o.apiVersion} namespace={r.obj.metadata.namespace} name={o.name}>{`${o.kind}/${o.name}`}</ObjectLink> : <Muted />;
    },
  }),
];

function replicaColumns(readyPath: string, desiredPath: string): Column[] {
  return [
    col({
      id: "ready", priority: 2, header: h("ready"), width: "4.5rem",
      sort: (r) => readySort(readyText(r, readyPath, desiredPath)),
      text: (r) => readyText(r, readyPath, desiredPath),
      cell: (r) => <ReadyCell text={readyText(r, readyPath, desiredPath)} row={r} />,
    }),
    col({ id: "upToDate", priority: 4, header: h("upToDate"), width: "5.5rem", align: "end", sort: (r) => num(r.obj, "status.updatedReplicas"), cell: (r) => <span className="tabular-nums">{num(r.obj, "status.updatedReplicas") ?? 0}</span> }),
    col({ id: "images", header: h("images"), width: "minmax(8rem, 1.4fr)", text: (r) => images(r.obj).join(" "), cell: (r) => <Images list={images(r.obj)} /> }),
    col({ id: "selector", header: h("selector"), width: "minmax(8rem, 1fr)", wide: true, text: (r) => selectorText(get(r.obj, "spec.selector")), cell: (r) => <Mono className="text-content-secondary">{selectorText(get(r.obj, "spec.selector")) || "–"}</Mono> }),
  ];
}

const deployments = replicaColumns("status.readyReplicas", "spec.replicas");
const statefulsets = replicaColumns("status.readyReplicas", "spec.replicas");
const replicasets: Column[] = [
  ...replicaColumns("status.readyReplicas", "spec.replicas").filter((c) => c.id !== "upToDate"),
  col({
    id: "owner", priority: 4, header: h("controlledBy"), width: "minmax(8rem, 1fr)",
    text: (r) => r.obj.metadata.ownerReferences?.[0]?.name ?? "",
    cell: (r) => {
      const o = r.obj.metadata.ownerReferences?.[0];
      return o ? <ObjectLink kind={o.kind} apiVersion={o.apiVersion} namespace={r.obj.metadata.namespace} name={o.name} /> : <Muted />;
    },
  }),
];

const daemonsets: Column[] = [
  col({
    id: "ready", priority: 2, header: h("ready"), width: "4.5rem",
    sort: (r) => readySort(readyText(r, "status.numberReady", "status.desiredNumberScheduled")),
    text: (r) => readyText(r, "status.numberReady", "status.desiredNumberScheduled"),
    cell: (r) => <ReadyCell text={readyText(r, "status.numberReady", "status.desiredNumberScheduled")} row={r} />,
  }),
  col({ id: "upToDate", priority: 4, header: h("upToDate"), width: "5.5rem", align: "end", sort: (r) => num(r.obj, "status.updatedNumberScheduled"), cell: (r) => <span className="tabular-nums">{num(r.obj, "status.updatedNumberScheduled") ?? 0}</span> }),
  col({
    id: "nodeSelector", header: h("nodeSelector"), width: "minmax(8rem, 1fr)",
    text: (r) => Object.entries((get(r.obj, "spec.template.spec.nodeSelector") as Record<string, string> | undefined) ?? {}).map(([k, v]) => `${k}=${v}`).join(", "),
    cell: (r) => {
      const sel = Object.entries((get(r.obj, "spec.template.spec.nodeSelector") as Record<string, string> | undefined) ?? {}).map(([k, v]) => `${k}=${v}`).join(", ");
      return sel ? <Mono className="text-content-secondary">{sel}</Mono> : <Muted />;
    },
  }),
  col({ id: "images", header: h("images"), width: "minmax(8rem, 1.2fr)", wide: true, text: (r) => images(r.obj).join(" "), cell: (r) => <Images list={images(r.obj)} /> }),
];

/** How long the Job ran: to its completion, or to its Failed condition (a failed Job has no completion time). */
function duration(row: Row): number | undefined {
  return jobTiming(row.obj as Parameters<typeof jobTiming>[0])?.ms;
}

const jobs: Column[] = [
  col({
    id: "completions", priority: 2, header: h("completions"), width: "6rem",
    sort: (r) => readySort(readyText(r, "status.succeeded", "spec.completions")),
    text: (r) => readyText(r, "status.succeeded", "spec.completions"),
    cell: (r) => <ReadyCell text={readyText(r, "status.succeeded", "spec.completions")} row={r} />,
  }),
  col({
    id: "duration", priority: 3, header: h("duration"), width: "5.5rem", align: "end",
    sort: (r) => duration(r),
    cell: (r) => {
      const d = duration(r);
      return d === undefined ? <Muted /> : <span className="tabular-nums text-content-secondary">{formatSpan(d)}</span>;
    },
  }),
  col({
    id: "owner", priority: 4, header: h("controlledBy"), width: "minmax(8rem, 1fr)",
    text: (r) => r.obj.metadata.ownerReferences?.[0]?.name ?? "",
    cell: (r) => {
      const o = r.obj.metadata.ownerReferences?.[0];
      return o ? <ObjectLink kind={o.kind} apiVersion={o.apiVersion} namespace={r.obj.metadata.namespace} name={o.name} /> : <Muted />;
    },
  }),
  col({ id: "images", header: h("images"), width: "minmax(8rem, 1.2fr)", wide: true, text: (r) => images(r.obj).join(" "), cell: (r) => <Images list={images(r.obj)} /> }),
];

const cronjobs: Column[] = [
  col({ id: "schedule", priority: 2, header: h("schedule"), width: "minmax(7rem, 1fr)", sort: (r) => str(r.obj, "spec.schedule"), cell: (r) => <Mono>{str(r.obj, "spec.schedule")}</Mono> }),
  col({
    id: "suspend", priority: 3, header: h("suspended"), width: "6rem",
    sort: (r) => (get(r.obj, "spec.suspend") ? 1 : 0),
    cell: (r) => (get(r.obj, "spec.suspend") ? <span className="text-status-warning">{t("resourceList.yes")}</span> : <span className="text-content-tertiary">{t("resourceList.no")}</span>),
  }),
  col({
    id: "active", priority: 4, header: h("active"), width: "4.5rem", align: "end",
    sort: (r) => (get(r.obj, "status.active") as unknown[] | undefined)?.length ?? 0,
    cell: (r) => <span className="tabular-nums">{(get(r.obj, "status.active") as unknown[] | undefined)?.length ?? 0}</span>,
  }),
  col({ id: "lastSchedule", priority: 3, header: h("lastSchedule"), width: "6.5rem", align: "end", sort: (r) => -Date.parse(str(r.obj, "status.lastScheduleTime") || "0"), cell: (r) => <Age ts={str(r.obj, "status.lastScheduleTime") || undefined} /> }),
  col({ id: "timeZone", header: h("timeZone"), width: "7rem", wide: true, sort: (r) => str(r.obj, "spec.timeZone"), cell: (r) => <Mono>{str(r.obj, "spec.timeZone") || "–"}</Mono> }),
];

interface MetricSpec {
  type?: string;
  resource?: { name?: string; target?: { averageUtilization?: number; averageValue?: string } };
}
interface MetricStatus {
  type?: string;
  resource?: { name?: string; current?: { averageUtilization?: number; averageValue?: string } };
}

/** "cpu 45%/80%" per metric, as kubectl get hpa prints TARGETS. */
function hpaTargets(row: Row): string {
  const specs = (get(row.obj, "spec.metrics") as MetricSpec[] | undefined) ?? [];
  const current = (get(row.obj, "status.currentMetrics") as MetricStatus[] | undefined) ?? [];
  return specs.map((m, i) => {
    if (m.type !== "Resource" || !m.resource) return m.type ?? "";
    const cur = current[i]?.resource?.current;
    const target = m.resource.target;
    const now = cur?.averageUtilization !== undefined ? `${cur.averageUtilization}%` : cur?.averageValue ?? "<unknown>";
    const want = target?.averageUtilization !== undefined ? `${target.averageUtilization}%` : target?.averageValue ?? "";
    return `${m.resource.name} ${now}/${want}`;
  }).join(", ");
}

const hpas: Column[] = [
  col({
    id: "reference", priority: 3, header: h("reference"), width: "minmax(9rem, 1.2fr)",
    text: (r) => `${str(r.obj, "spec.scaleTargetRef.kind")}/${str(r.obj, "spec.scaleTargetRef.name")}`,
    cell: (r) => <ObjectLink kind={str(r.obj, "spec.scaleTargetRef.kind")} apiVersion={str(r.obj, "spec.scaleTargetRef.apiVersion")} namespace={r.obj.metadata.namespace} name={str(r.obj, "spec.scaleTargetRef.name")}>{`${str(r.obj, "spec.scaleTargetRef.kind")}/${str(r.obj, "spec.scaleTargetRef.name")}`}</ObjectLink>,
  }),
  col({ id: "targets", priority: 2, header: h("targets"), width: "minmax(8rem, 1fr)", text: hpaTargets, cell: (r) => <Mono>{hpaTargets(r) || "–"}</Mono> }),
  col({ id: "min", priority: 4, header: h("min"), width: "3.5rem", align: "end", sort: (r) => num(r.obj, "spec.minReplicas") ?? 1, cell: (r) => <span className="tabular-nums">{num(r.obj, "spec.minReplicas") ?? 1}</span> }),
  col({ id: "max", priority: 4, header: h("max"), width: "3.5rem", align: "end", sort: (r) => num(r.obj, "spec.maxReplicas"), cell: (r) => <span className="tabular-nums">{num(r.obj, "spec.maxReplicas") ?? "–"}</span> }),
  col({
    id: "replicas", priority: 3, header: h("replicas"), width: "5rem", align: "end",
    sort: (r) => num(r.obj, "status.currentReplicas"),
    cell: (r) => {
      const cur = num(r.obj, "status.currentReplicas") ?? 0;
      const max = num(r.obj, "spec.maxReplicas");
      return <span className={cn("tabular-nums", max !== undefined && cur >= max && "text-status-warning")}>{cur}</span>;
    },
  }),
];

// VerticalPodAutoscalers: what kubectl get vpa prints, the target first.

interface VpaRecommendation { containerName?: string; target?: Record<string, string> }

const vpaRecommendations = (r: Row) => (get(r.obj, "status.recommendation.containerRecommendations") as VpaRecommendation[] | undefined) ?? [];

/** The recommended request of the first container, as kubectl's CPU and MEM columns; every container's in the tooltip. */
function VpaTarget({ row, resource }: { row: Row; resource: "cpu" | "memory" }) {
  const recs = vpaRecommendations(row).filter((c) => c.target?.[resource]);
  if (recs.length === 0) return <Muted />;
  const all = recs.map((c) => `${c.containerName}: ${formatResource(resource, c.target![resource])}`).join("\n");
  return (
    <span className="block truncate font-mono text-xs tabular-nums" title={all}>
      {formatResource(resource, recs[0]!.target![resource])}
      {recs.length > 1 && <span className="text-content-tertiary"> +{recs.length - 1}</span>}
    </span>
  );
}

const vpaProvided = (r: Row) => (get(r.obj, "status.conditions") as { type?: string; status?: string }[] | undefined)?.find((c) => c.type === "RecommendationProvided")?.status;

const vpas: Column[] = [
  col({
    id: "reference", priority: 3, header: h("reference"), width: "minmax(9rem, 1.2fr)",
    text: (r) => `${str(r.obj, "spec.targetRef.kind")}/${str(r.obj, "spec.targetRef.name")}`,
    cell: (r) => <ObjectLink kind={str(r.obj, "spec.targetRef.kind")} apiVersion={str(r.obj, "spec.targetRef.apiVersion")} namespace={r.obj.metadata.namespace} name={str(r.obj, "spec.targetRef.name")}>{`${str(r.obj, "spec.targetRef.kind")}/${str(r.obj, "spec.targetRef.name")}`}</ObjectLink>,
  }),
  col({ id: "mode", priority: 2, header: h("mode"), width: "7rem", sort: (r) => vpaMode(r.obj), cell: (r) => <span className="text-content-secondary">{vpaMode(r.obj)}</span> }),
  col({ id: "cpu", priority: 4, header: h("cpu"), width: "5rem", align: "end", text: (r) => vpaRecommendations(r)[0]?.target?.cpu ?? "", cell: (r) => <VpaTarget row={r} resource="cpu" /> }),
  col({ id: "memory", priority: 4, header: h("memory"), width: "5.5rem", align: "end", text: (r) => vpaRecommendations(r)[0]?.target?.memory ?? "", cell: (r) => <VpaTarget row={r} resource="memory" /> }),
  col({
    id: "provided", priority: 3, header: h("provided"), width: "6.5rem",
    sort: (r) => (vpaProvided(r) === "True" ? 1 : 0),
    text: (r) => (vpaProvided(r) === "True" ? t("resourceList.yes") : t("resourceList.no")),
    cell: (r) => (vpaProvided(r) === "True" ? <span className="text-content-secondary">{t("resourceList.yes")}</span> : <span className="text-status-warning">{t("resourceList.no")}</span>),
  }),
];

/** Workloads open worst first, then by name, so a problem isn't a page down. */
const WORST_FIRST = { column: "status", dir: "desc" } as const;

export const WORKLOAD_EXTRAS: Record<string, KindExtras> = {
  pods: { columns: pods, defaultSort: WORST_FIRST, actions: [setImageAction, forceDeleteAction] },
  deployments: { columns: deployments, defaultSort: WORST_FIRST, actions: [scaleAction, setImageAction, rollbackAction] },
  statefulsets: { columns: statefulsets, defaultSort: WORST_FIRST, actions: [scaleAction, setImageAction] },
  daemonsets: { columns: daemonsets, defaultSort: WORST_FIRST, actions: [setImageAction] },
  replicasets: { columns: replicasets, actions: [scaleAction] },
  jobs: { columns: jobs, defaultSort: { column: "age", dir: "asc" } },
  cronjobs: { columns: cronjobs, actions: CRONJOB_ACTIONS },
  horizontalpodautoscalers: { columns: hpas },
  verticalpodautoscalers: { columns: vpas },
};
