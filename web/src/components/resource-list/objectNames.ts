// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";
import type { KindDef, Row } from "@/kinds/types";
import { P } from "@/lib/api";
import { clusterIfMoved } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";

const MAX_LISTED = 5;

/** namespace/name, or the name of a cluster-scoped object. */
export const displayName = (row: Row) => (row.obj.metadata.namespace ? `${row.obj.metadata.namespace}/${row.obj.metadata.name}` : row.obj.metadata.name);

/**
 * The clusters rows are from, each once, for a change's guard (ChangeGuard
 * clusters); empty in a list of the current cluster only.
 */
export function clustersOf(rows: readonly Row[]): string[] {
  return [...new Set(rows.flatMap((r) => (r.cluster ? [r.cluster] : [])))];
}

/**
 * Where a change to rows runs, noted before its dialog opens: each row's
 * own cluster, and the current one for the rest, so a switch made while
 * the dialog is up doesn't move the change. clusters is for its guard;
 * sendTo, at send time, is the cluster to name in the request: the
 * row's, or the one noted only once the tab has moved off it.
 */
export function clustersAsked(rows: readonly Row[]): { sendTo: (row: Row) => string | undefined; clusters: string[] } {
  const current = useAppStore.getState().currentContext || undefined;
  const clusterOf = (row: Row) => row.cluster ?? current;
  return { sendTo: (row) => row.cluster ?? clusterIfMoved(current), clusters: [...new Set(rows.flatMap((r) => clusterOf(r) ?? []))] };
}

/** The first few objects by name, and how many more: "shop/web-1, shop/web-2 and 3 more". */
export function namesList(rows: Row[]): string {
  const names = rows.slice(0, MAX_LISTED).map(displayName).join(", ");
  return rows.length > MAX_LISTED ? t("resourceList.andMore", { names, count: rows.length - MAX_LISTED }) : names;
}

/** The object's path in the generic API, with ?group= (and query) for kinds outside the core group. */
export function objectApiPath(kind: KindDef, row: Row, suffix = "", query?: Record<string, string>): string {
  const { namespace, name } = row.obj.metadata;
  const base = kind.namespaced && namespace
    ? `/api/v1/namespaces/${P(namespace)}/${P(kind.resource)}/${P(name)}${suffix}`
    : `/api/v1/cluster/${P(kind.resource)}/${P(name)}${suffix}`;
  const q = new URLSearchParams(query);
  if (kind.group) q.set("group", kind.group);
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}
