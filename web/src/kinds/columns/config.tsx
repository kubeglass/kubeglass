// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Columns for ConfigMaps, Secrets, ResourceQuotas, LimitRanges,
 * PodDisruptionBudgets, PriorityClasses and RuntimeClasses.
 */
import { hasMessage, t } from "@/i18n";
import { quantityValue } from "@/lib/quantity";
import { cn } from "@/lib/utils";

import type { KindExtras, KubeObject } from "../types";
import { col, type Column, get, Mono, Muted, num, Ratio, type Row, selectorText, str } from "./helpers";

const h = (key: string) => () => t(`resourceList.col.${key}`);

const keysOf = (v: unknown): string[] => (v && typeof v === "object" ? Object.keys(v) : []);

/** Text that is cut off at the column's edge, with all of it on hover. */
export function Clipped({ text, className }: { text: string; className?: string }) {
  if (!text) return <Muted />;
  return <span className={cn("block truncate", className)} title={text}>{text}</span>;
}

/** A small bar for a share of something: amber from 90%, red from 100%. */
export function Meter({ ratio, label, title }: { ratio: number; label: string; title?: string }) {
  const pct = Math.max(0, ratio * 100);
  return (
    <span className="flex min-w-0 items-center gap-1.5" title={title}>
      <span aria-hidden className="h-1.5 w-8 shrink-0 overflow-hidden rounded-full bg-content-tertiary/25">
        <span
          className={cn("block h-full rounded-full", pct >= 100 ? "bg-status-error" : pct >= 90 ? "bg-status-warning" : "bg-accent")}
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </span>
      <span className={cn("truncate tabular-nums", pct >= 100 ? "text-status-error" : pct >= 90 ? "text-status-warning" : "text-content-secondary")}>{label}</span>
    </span>
  );
}

// ConfigMaps and Secrets

/** The keys of a ConfigMap's or Secret's data, binaryData included. */
export function dataKeys(obj: KubeObject): string[] {
  return [...keysOf(obj.data), ...keysOf(obj.binaryData)];
}

const keyColumns: Column[] = [
  col({
    id: "keys", priority: 2, header: h("keys"), width: "3.5rem", align: "end",
    sort: (r) => dataKeys(r.obj).length,
    cell: (r) => {
      const n = dataKeys(r.obj).length;
      return <span className={cn("tabular-nums", n === 0 ? "text-content-tertiary" : "text-content-secondary")}>{n}</span>;
    },
  }),
  col({
    id: "keyNames", priority: 3, header: h("keyNames"), width: "minmax(10rem, 2fr)",
    text: (r) => dataKeys(r.obj).join(" "),
    cell: (r) => <Clipped text={dataKeys(r.obj).join(", ")} className="font-mono text-xs text-content-secondary" />,
  }),
];

const immutable = col({
  id: "immutable", header: h("immutable"), width: "5.5rem", wide: true,
  sort: (r) => (get(r.obj, "immutable") === true ? 1 : 0),
  text: (r) => (get(r.obj, "immutable") === true ? t("resourceList.yes") : ""),
  cell: (r) => (get(r.obj, "immutable") === true ? <span className="text-content-secondary">{t("resourceList.yes")}</span> : <Muted />),
});

const SECRET_TYPES: Record<string, string> = {
  Opaque: "opaque",
  "kubernetes.io/service-account-token": "serviceAccountToken",
  "kubernetes.io/dockerconfigjson": "dockerConfig",
  "kubernetes.io/dockercfg": "dockerConfig",
  "kubernetes.io/tls": "tls",
  "kubernetes.io/basic-auth": "basicAuth",
  "kubernetes.io/ssh-auth": "sshAuth",
  "bootstrap.kubernetes.io/token": "bootstrapToken",
  "helm.sh/release.v1": "helmRelease",
};

/** A Secret's type in a few words: "TLS", "Docker config"; other types as they are. */
export function secretTypeLabel(type: string | undefined): string {
  const key = SECRET_TYPES[type || "Opaque"];
  const msg = key ? `resourceList.config.secretType.${key}` : "";
  return msg && hasMessage(msg) ? t(msg) : type || "Opaque";
}

const configmaps: Column[] = [...keyColumns, immutable];

const secrets: Column[] = [
  col({
    id: "type", priority: 2, header: h("type"), width: "minmax(7rem, 0.9fr)", wrap: true,
    sort: (r) => secretTypeLabel(str(r.obj, "type")),
    cell: (r) => <span className="block hyphens-auto break-words text-content-secondary">{secretTypeLabel(str(r.obj, "type"))}</span>,
  }),
  ...keyColumns,
  immutable,
];

// ResourceQuotas

interface QuotaUse {
  resource: string;
  used: string;
  hard: string;
  /** used/hard; undefined when either doesn't parse or hard is zero and nothing is used. */
  ratio: number | undefined;
}

/** Each resource a quota limits, the most used first. */
export function quotaUsage(obj: KubeObject): QuotaUse[] {
  const hard = (get(obj, "status.hard") ?? get(obj, "spec.hard") ?? {}) as Record<string, string>;
  const used = (get(obj, "status.used") ?? {}) as Record<string, string>;
  const out = Object.entries(hard).map(([resource, max]): QuotaUse => {
    const u = used[resource] ?? "0";
    const hv = quantityValue(max);
    const uv = quantityValue(u);
    let ratio: number | undefined;
    if (hv !== undefined && uv !== undefined) ratio = hv > 0 ? uv / hv : uv > 0 ? Infinity : undefined;
    return { resource, used: String(u), hard: String(max), ratio };
  });
  return out.sort((a, b) => (b.ratio ?? -1) - (a.ratio ?? -1) || a.resource.localeCompare(b.resource));
}

const quotaLine = (u: QuotaUse) => `${u.resource} ${u.used}/${u.hard}`;

function percent(ratio: number): string {
  return ratio === Infinity ? "∞" : `${Math.round(ratio * 100)}%`;
}

function MostUsed({ row }: { row: Row }) {
  const top = quotaUsage(row.obj)[0];
  if (!top || top.ratio === undefined) return <Muted />;
  return <Meter ratio={top.ratio} label={`${percent(top.ratio)} ${top.resource}`} title={quotaLine(top)} />;
}

const resourcequotas: Column[] = [
  col({
    id: "mostUsed", priority: 2, header: h("mostUsed"), width: "minmax(10rem, 1fr)",
    sort: (r) => quotaUsage(r.obj)[0]?.ratio,
    text: (r) => quotaUsage(r.obj)[0]?.resource ?? "",
    cell: (r) => <MostUsed row={r} />,
  }),
  col({
    id: "usedHard", priority: 3, header: h("usedHard"), width: "minmax(12rem, 2.5fr)",
    text: (r) => quotaUsage(r.obj).map(quotaLine).join(", "),
    cell: (r) => {
      const all = quotaUsage(r.obj);
      if (all.length === 0) return <Muted />;
      return (
        <span className="block truncate font-mono text-xs text-content-secondary" title={all.map(quotaLine).join("\n")}>
          {all.map((u, i) => (
            <span key={u.resource}>
              {i > 0 && ", "}
              <span className={cn(u.ratio !== undefined && u.ratio >= 1 ? "text-status-error" : u.ratio !== undefined && u.ratio >= 0.9 && "text-status-warning")}>{quotaLine(u)}</span>
            </span>
          ))}
        </span>
      );
    },
  }),
  col({
    id: "scopes", header: h("scopes"), width: "minmax(7rem, 1fr)", wide: true,
    text: (r) => quotaScopes(r.obj),
    cell: (r) => <Clipped text={quotaScopes(r.obj)} className="text-content-secondary" />,
  }),
];

function quotaScopes(obj: KubeObject): string {
  const scopes = (get(obj, "spec.scopes") as string[] | undefined) ?? [];
  const exprs = (get(obj, "spec.scopeSelector.matchExpressions") as { scopeName?: string }[] | undefined) ?? [];
  return [...scopes, ...exprs.map((e) => e.scopeName ?? "")].filter(Boolean).join(", ");
}

// LimitRanges

interface LimitItem {
  type?: string;
  default?: Record<string, string>;
  defaultRequest?: Record<string, string>;
  max?: Record<string, string>;
  min?: Record<string, string>;
  maxLimitRequestRatio?: Record<string, string>;
}

type LimitField = "default" | "defaultRequest" | "max" | "min" | "maxLimitRequestRatio";

const TYPE_PREFIX: Record<string, string> = { Container: "", Pod: "Pod: ", PersistentVolumeClaim: "PVC: " };

const resourcesText = (r: Record<string, string>) => Object.entries(r).map(([k, v]) => `${k} ${v}`).join(", ");

/**
 * One field of a LimitRange for every type that sets it, e.g. "cpu 500m,
 * memory 512Mi · Pod: cpu 2". Container limits come without a prefix since
 * they are the usual case.
 */
export function limitText(obj: KubeObject, field: LimitField): string {
  const items = (get(obj, "spec.limits") as LimitItem[] | undefined) ?? [];
  return items
    .filter((i) => keysOf(i[field]).length > 0)
    .map((i) => `${TYPE_PREFIX[i.type ?? ""] ?? `${i.type}: `}${resourcesText(i[field]!)}`)
    .join(" · ");
}

function limitColumn(id: string, field: LimitField, wide = false): Column {
  return col({
    id, header: h(id), width: "minmax(9rem, 1.5fr)", wide,
    text: (r) => limitText(r.obj, field),
    cell: (r) => <Clipped text={limitText(r.obj, field)} className="font-mono text-xs text-content-secondary" />,
  });
}

const limitranges: Column[] = [
  col({
    id: "types", header: h("types"), width: "minmax(8rem, 1fr)", wide: true,
    text: (r) => ((get(r.obj, "spec.limits") as LimitItem[] | undefined) ?? []).map((i) => i.type ?? "").join(", "),
    cell: (r) => <Clipped text={((get(r.obj, "spec.limits") as LimitItem[] | undefined) ?? []).map((i) => i.type ?? "").join(", ")} className="text-content-secondary" />,
  }),
  limitColumn("defaultLimit", "default"),
  limitColumn("defaultRequest", "defaultRequest"),
  limitColumn("max", "max"),
  limitColumn("min", "min", true),
  limitColumn("limitRequestRatio", "maxLimitRequestRatio", true),
];

// PodDisruptionBudgets

const budgetValue = (r: Row, path: string) => str(r.obj, path);

/** "2/3": healthy pods against how many the budget wants healthy. */
export function pdbHealthy(row: Row): string {
  return row.summary?.ready ?? `${num(row.obj, "status.currentHealthy") ?? 0}/${num(row.obj, "status.desiredHealthy") ?? 0}`;
}

const poddisruptionbudgets: Column[] = [
  col({
    id: "minAvailable", priority: 3, header: h("minAvailable"), width: "6.5rem", align: "end",
    sort: (r) => budgetValue(r, "spec.minAvailable"),
    cell: (r) => (budgetValue(r, "spec.minAvailable") ? <span className="tabular-nums">{budgetValue(r, "spec.minAvailable")}</span> : <Muted />),
  }),
  col({
    id: "maxUnavailable", priority: 3, header: h("maxUnavailable"), width: "7.5rem", align: "end",
    sort: (r) => budgetValue(r, "spec.maxUnavailable"),
    cell: (r) => (budgetValue(r, "spec.maxUnavailable") ? <span className="tabular-nums">{budgetValue(r, "spec.maxUnavailable")}</span> : <Muted />),
  }),
  col({
    id: "healthy", priority: 2, header: h("healthy"), width: "5rem", align: "end",
    sort: (r) => {
      const [cur, want] = pdbHealthy(r).split("/").map(Number);
      return want ? (cur ?? 0) / want : -1;
    },
    text: pdbHealthy,
    cell: (r) => {
      const [cur, want] = pdbHealthy(r).split("/").map(Number);
      return <Ratio ready={cur} total={want} />;
    },
  }),
  col({
    id: "disruptionsAllowed", priority: 2, header: h("disruptionsAllowed"), width: "8.5rem", align: "end",
    sort: (r) => num(r.obj, "status.disruptionsAllowed"),
    cell: (r) => {
      const n = num(r.obj, "status.disruptionsAllowed") ?? 0;
      const blocking = n === 0 && (num(r.obj, "status.expectedPods") ?? 0) > 0;
      return <span className={cn("tabular-nums", blocking ? "text-status-warning" : "text-content-secondary")}>{n}</span>;
    },
  }),
  col({
    id: "selector", header: h("selector"), width: "minmax(8rem, 1fr)", wide: true,
    text: (r) => selectorText(get(r.obj, "spec.selector")),
    cell: (r) => <Clipped text={selectorText(get(r.obj, "spec.selector"))} className="font-mono text-xs text-content-secondary" />,
  }),
];

// PriorityClasses and RuntimeClasses

const priorityclasses: Column[] = [
  col({
    id: "value", priority: 2, header: h("value"), width: "7.5rem", align: "end", mono: true,
    sort: (r) => num(r.obj, "value"),
    cell: (r) => <Mono className="tabular-nums">{num(r.obj, "value") ?? "–"}</Mono>,
  }),
  col({
    id: "globalDefault", priority: 3, header: h("globalDefault"), width: "6rem",
    sort: (r) => (get(r.obj, "globalDefault") === true ? 1 : 0),
    text: (r) => (get(r.obj, "globalDefault") === true ? t("resourceList.yes") : ""),
    cell: (r) => (get(r.obj, "globalDefault") === true ? <span>{t("resourceList.yes")}</span> : <Muted />),
  }),
  col({
    id: "preemption", priority: 4, header: h("preemption"), width: "minmax(8rem, 1fr)",
    sort: (r) => str(r.obj, "preemptionPolicy") || "PreemptLowerPriority",
    cell: (r) => <Clipped text={str(r.obj, "preemptionPolicy") || "PreemptLowerPriority"} className="text-content-secondary" />,
  }),
  col({
    id: "description", header: h("description"), width: "minmax(10rem, 2.5fr)",
    text: (r) => str(r.obj, "description"),
    cell: (r) => <Clipped text={str(r.obj, "description")} className="text-content-secondary" />,
  }),
];

const mapText = (v: unknown, sep = " ") => Object.entries((v as Record<string, string> | undefined) ?? {}).map(([k, x]) => `${k}${sep}${x}`).join(", ");

const runtimeclasses: Column[] = [
  col({
    id: "handler", priority: 2, header: h("handler"), width: "minmax(7rem, 1fr)",
    sort: (r) => str(r.obj, "handler"),
    cell: (r) => <Mono className="block">{str(r.obj, "handler") || "–"}</Mono>,
  }),
  col({
    id: "overhead", priority: 4, header: h("overhead"), width: "minmax(9rem, 1.2fr)",
    text: (r) => mapText(get(r.obj, "overhead.podFixed")),
    cell: (r) => <Clipped text={mapText(get(r.obj, "overhead.podFixed"))} className="font-mono text-xs text-content-secondary" />,
  }),
  col({
    id: "nodeSelector", header: h("nodeSelector"), width: "minmax(9rem, 1.2fr)", wide: true,
    text: (r) => mapText(get(r.obj, "scheduling.nodeSelector"), "="),
    cell: (r) => <Clipped text={mapText(get(r.obj, "scheduling.nodeSelector"), "=")} className="font-mono text-xs text-content-secondary" />,
  }),
];

export const CONFIG_EXTRAS: Record<string, KindExtras> = {
  configmaps: { columns: configmaps },
  secrets: { columns: secrets },
  resourcequotas: { columns: resourcequotas, defaultSort: { column: "mostUsed", dir: "desc" } },
  limitranges: { columns: limitranges },
  poddisruptionbudgets: { columns: poddisruptionbudgets },
  priorityclasses: { columns: priorityclasses, defaultSort: { column: "value", dir: "desc" } },
  runtimeclasses: { columns: runtimeclasses },
};
