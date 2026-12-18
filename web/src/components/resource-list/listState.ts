// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { problemLabel, stateLabel, TONE_RANK } from "@/kinds/status";
import type { Column, ListData, PrimaryColumn, Row } from "@/kinds/types";
import { appStorage } from "@/lib/app-storage";
import { objectSearchTerms } from "@/lib/object-search";

export type SortDir = "asc" | "desc";

export interface SortState {
  column: string;
  dir: SortDir;
}

/** What a user chose for a kind's list, kept in the browser (see app-storage). */
interface ListPrefs {
  sort?: SortState;
  /** Wide columns the user turned on. */
  wide?: string[];
  /** Normal columns the user turned off. */
  hidden?: string[];
}

const prefsKey = (kindId: string) => `kg.list.${kindId}`;

export function loadPrefs(kindId: string): ListPrefs {
  try {
    return JSON.parse(appStorage.getItem(prefsKey(kindId)) ?? "{}") as ListPrefs;
  } catch {
    return {};
  }
}

export function savePrefs(kindId: string, prefs: ListPrefs): void {
  try {
    appStorage.setItem(prefsKey(kindId), JSON.stringify(prefs));
  } catch {
    // Private mode or full storage: the choice lasts for this page only.
  }
}

/**
 * What columns read besides the objects: the list's data, or a function
 * that picks each row's, in a list of several clusters (each has its own).
 */
export type RowData = ListData | ((row: Row) => ListData);

const dataOf = (data: RowData, row: Row): ListData => (typeof data === "function" ? data(row) : data);

/**
 * Everything a text term can match: name, namespace, cluster, status,
 * problem, the visible columns, and the addresses, node and images of an
 * object of kind (objectSearchTerms), visible or not.
 */
export function rowText(row: Row, columns: Column[], rowData: RowData = {}, primary?: PrimaryColumn, kind?: string): string {
  const data = dataOf(rowData, row);
  // The state and the problem as the row shows them, and as their codes, which the palette finds too ("InitFailing").
  const parts = [primary ? primary.text(row) : "", row.obj.metadata.name, row.obj.metadata.namespace ?? "", stateLabel(row.summary), problemLabel(row.summary), row.summary?.state ?? "", row.summary?.problem ?? ""];
  if (row.cluster) parts.push(row.cluster);
  for (const c of columns) {
    const v = c.text ? c.text(row, data) : c.sort?.(row, data);
    if (v !== undefined && v !== "") parts.push(String(v));
  }
  parts.push(...objectSearchTerms(row.obj, kind));
  return parts.join("\n").toLowerCase();
}

/**
 * rowText for these columns, remembered per row object, so filtering again
 * only compares strings. Watch updates replace only the rows that changed.
 */
export function rowTextCache(columns: Column[], data: RowData = {}, primary?: PrimaryColumn, kind?: string): (row: Row) => string {
  const cache = new WeakMap<Row, string>();
  return (row) => {
    let text = cache.get(row);
    if (text === undefined) {
      text = rowText(row, columns, data, primary, kind);
      cache.set(row, text);
    }
    return text;
  };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compare(a: string | number | undefined, b: string | number | undefined): number {
  if (a === b) return 0;
  if (a === undefined || a === "") return 1;
  if (b === undefined || b === "") return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a), String(b));
}

/** Sort keys of the columns every list has. */
function builtinSortKey(column: string, row: Row, primary?: PrimaryColumn): string | number | undefined {
  switch (column) {
    case "name": return primary ? primary.text(row) : row.obj.metadata.name;
    case "namespace": return row.obj.metadata.namespace;
    case "cluster": return row.cluster;
    case "status": return row.summary ? TONE_RANK[row.summary.tone] * 1000 : undefined;
    case "age": {
      const ts = row.obj.metadata.creationTimestamp;
      return ts ? -Date.parse(ts) : undefined; // ascending age = newest first
    }
    default: return undefined;
  }
}

export function sortRows(rows: Row[], sort: SortState, columns: Column[], data: RowData = {}, primary?: PrimaryColumn): Row[] {
  const col = columns.find((c) => c.id === sort.column);
  const key = (r: Row) => (col?.sort ? col.sort(r, dataOf(data, r)) : builtinSortKey(sort.column, r, primary));
  const dir = sort.dir === "asc" ? 1 : -1;
  // Each row's key once, not twice per comparison.
  const keyed = rows.map((row) => ({ row, k: key(row) }));
  keyed.sort(({ row: a, k: ka }, { row: b, k: kb }) => {
    // Empty values go last whichever way the column is sorted.
    if ((ka === undefined || ka === "") !== (kb === undefined || kb === "")) return compare(ka, kb);
    let c = compare(ka, kb) * dir;
    if (c === 0 && sort.column === "status") c = collator.compare(stateLabel(a.summary), stateLabel(b.summary));
    if (c === 0) c = collator.compare(a.obj.metadata.name, b.obj.metadata.name);
    if (c === 0) c = collator.compare(a.obj.metadata.namespace ?? "", b.obj.metadata.namespace ?? "");
    return c;
  });
  return keyed.map((x) => x.row);
}

/** A row's key in its list; in a list of several clusters the same object may be in two (two contexts for one cluster). */
export const rowKey = (row: Row) => `${row.cluster ? `${row.cluster}\n` : ""}${row.obj.metadata.uid ?? `${row.obj.metadata.namespace ?? ""}/${row.obj.metadata.name}`}`;
