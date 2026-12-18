// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** How a kind's list sorts, reads its filter, shows workloads' problems and exports. */
import { dump } from "js-yaml";

import { download, downloadCsv, exportName } from "@/components/data-list/export";
import type { FilterChip } from "@/components/data-list/parts";
import { kubeToast } from "@/components/notifications/Toast";
import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { t } from "@/i18n";
import { stateLabel, TONE_RANK } from "@/kinds/status";
import type { Column, KindDef, KubeObject, ListData, Row } from "@/kinds/types";
import { formatAge } from "@/lib/utils";

import type { FilterMode } from "./filter";

/** Right-aligned columns hold numbers, except these dates. */
const DATE_COLUMNS = new Set(["lastSchedule", "lastSeen", "lastRenewed"]);

/**
 * Whether a column reads best highest first: status (worst first) and the
 * numbers (restarts, CPU, memory, counts). The rest start ascending; age
 * ascending is newest first.
 */
export function sortsDescFirst(id: string, columns: readonly Column[]): boolean {
  if (id === "status") return true;
  const c = columns.find((col) => col.id === id);
  return !!c && (id === "restarts" || id === "cpu" || id === "memory" || (c.align === "end" && !DATE_COLUMNS.has(id)));
}

/** Workloads whose pods say why they are down: their list shows the pods' problem. */
export const ROOT_CAUSE_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet"]);

/**
 * Rows whose own problem (Unavailable, Rollout stuck) says less than their
 * pods' get the pods' (Crash-looping, Can't pull image), as the Overview
 * shows it: from the server's problem rows, which roll pods up to their
 * workload. Other rows stay the same objects. In a list of several
 * clusters a row takes only its own cluster's problem (rows and problems
 * both carry the cluster).
 */
export function withRootCause(rows: Row[] | undefined, problems: ProblemRow[] | undefined, kind: string): Row[] | undefined {
  if (!rows || !problems?.length) return rows;
  const byName = new Map(problems.filter((p) => p.kind === kind && p.owner && p.summary.problem).map((p) => [`${p.cluster ?? ""}\n${p.namespace ?? ""}/${p.name}`, p]));
  if (byName.size === 0) return rows;
  return rows.map((r) => {
    const p = byName.get(`${r.cluster ?? ""}\n${r.obj.metadata.namespace ?? ""}/${r.obj.metadata.name}`);
    if (!p || (r.summary?.problem === p.summary.problem && r.ownedProblems === p.count)) return r;
    const tone = r.summary && TONE_RANK[r.summary.tone] > TONE_RANK[p.summary.tone] ? r.summary.tone : p.summary.tone;
    return {
      ...r,
      summary: { ...r.summary, state: r.summary?.state ?? p.summary.state, tone, problem: p.summary.problem, container: p.summary.container, message: p.summary.message, since: p.summary.since },
      ownedProblems: p.count,
    };
  });
}

/** The chips in the filter box: how it reads what was typed. */
export function filterChips(modes: FilterMode[], selector: string | undefined, selectorError: string | undefined): FilterChip[] {
  const chips: FilterChip[] = [];
  if (selectorError !== undefined) chips.push({ label: t("resourceList.filter.badSelector"), title: t("resourceList.filter.badSelectorTitle", { part: selectorError }), tone: "error" });
  else if (selector) chips.push({ label: t("resourceList.filter.selector"), title: t("resourceList.filter.selectorTitle", { selector }) });
  for (const m of modes) {
    if (m === "selector") continue;
    chips.push({ label: t(`resourceList.filter.${m}`), title: t(`resourceList.filter.${m}Title`) });
  }
  return chips;
}

/** The rows as CSV, with the columns the list shows: name, cluster, namespace and status when shown, the kind's, age. */
export function exportCsv(kind: KindDef, rows: Row[], shown: { namespace: boolean; status: boolean; columns: Column[]; data: ListData | ((row: Row) => ListData) }): void {
  const dataOf = (r: Row) => (typeof shown.data === "function" ? shown.data(r) : shown.data);
  const cols = [
    { header: kind.primary?.header() ?? t("resourceList.name"), text: (r: Row) => (kind.primary ? kind.primary.text(r) : r.obj.metadata.name) },
    ...(rows.some((r) => r.cluster) ? [{ header: t("resourceList.clusterColumn"), text: (r: Row) => r.cluster ?? "" }] : []),
    ...(shown.namespace ? [{ header: t("resourceList.namespace"), text: (r: Row) => r.obj.metadata.namespace ?? "" }] : []),
    ...(shown.status ? [{ header: t("resourceList.status"), text: (r: Row) => stateLabel(r.summary) }] : []),
    ...shown.columns.map((c) => ({ header: c.header(), text: (r: Row) => (c.text ? c.text(r, dataOf(r)) : String(c.sort?.(r, dataOf(r)) ?? "")) })),
    { header: t("resourceList.age"), text: (r: Row) => (r.obj.metadata.creationTimestamp ? formatAge(r.obj.metadata.creationTimestamp) : "") },
    { header: t("resourceList.created"), text: (r: Row) => r.obj.metadata.creationTimestamp ?? "" },
  ];
  downloadCsv(exportName(kind.id, "csv"), cols.map((c) => c.header), rows.map((r) => cols.map((c) => c.text(r))));
}

/** Secrets, whose values a list has blanked: the file mustn't hold the blanks, which applying it would write. */
const isSecretKind = (kind: KindDef) => kind.kind === "Secret" && !kind.group;

/**
 * Objects as a YAML List, as kubectl get -o yaml prints several. Secrets go
 * without data and stringData, which the list has blanked, and the file
 * says so in a comment at the top.
 */
export function listYaml(kind: KindDef, rows: Row[]): string {
  const apiVersion = kind.group ? `${kind.group}/${kind.version}` : kind.version;
  const secrets = isSecretKind(kind);
  const items = rows.map((r): KubeObject => {
    const obj: KubeObject = { ...r.obj, apiVersion: r.obj.apiVersion ?? apiVersion, kind: r.obj.kind ?? kind.kind };
    if (!secrets) return obj;
    const { data: _data, stringData: _stringData, ...rest } = obj as KubeObject & { data?: unknown; stringData?: unknown };
    return rest;
  });
  const yaml = dump({ apiVersion: "v1", kind: "List", items }, { lineWidth: -1, noRefs: true });
  return secrets ? `# ${t("resourceList.export.secretValuesLeftOut")}\n${yaml}` : yaml;
}

export function exportYaml(kind: KindDef, rows: Row[]): void {
  download(exportName(kind.id, "yaml"), "application/yaml;charset=utf-8", listYaml(kind, rows));
  if (isSecretKind(kind)) kubeToast.info(t("resourceList.export.secretValuesLeftOut"));
}
