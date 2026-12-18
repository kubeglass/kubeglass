// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { problemLabel, stateLabel } from "@/kinds/status";
import type { Row } from "@/kinds/types";
import { baseScoped } from "@/lib/base-path";
import { parseSelectorString, requirementsMatch } from "@/lib/selector";

import { matchesFilter, parseFilter } from "./filter";

/**
 * The kind of the last list shown other than Namespaces, so picking a
 * namespace there goes back to it, as in k9s.
 */
const KEY = baseScoped("kg.lastListKind");

export function rememberListKind(kindId: string): void {
  if (kindId === "namespaces") return;
  try {
    sessionStorage.setItem(KEY, kindId);
  } catch {
    // Private mode: the Namespaces list goes back to pods.
  }
}

/** The kind of the last list other than Namespaces; pods when there was none. */
export function previousListKind(): string {
  try {
    return sessionStorage.getItem(KEY) || "pods";
  } catch {
    return "pods";
  }
}

/** The list parameters kept for the way back from an object: its filter, sort, problems-only switch and fold from Needs attention. */
const KEPT = ["q", "sort", "problems", "fold"] as const;
const searchKey = (kindId: string) => baseScoped(`kg.listSearch.${kindId}`);

export function rememberListSearch(kindId: string, params: Partial<Record<(typeof KEPT)[number], string>>): void {
  const q = new URLSearchParams();
  for (const k of KEPT) if (params[k]) q.set(k, params[k]);
  try {
    sessionStorage.setItem(searchKey(kindId), q.toString());
  } catch {
    // Private mode: the way back opens the list unfiltered.
  }
}

function rememberedSearch(kindId: string): string {
  try {
    return sessionStorage.getItem(searchKey(kindId)) ?? "";
  } catch {
    // Private mode: unfiltered.
    return "";
  }
}

/** The list's address as it was last shown, filter and all: where Esc goes from one of its objects. */
export function listReturnPath(kindId: string, path: string): string {
  const search = rememberedSearch(kindId);
  return search ? `${path}?${search}` : path;
}

/**
 * Whether a history entry is the list listReturnPath gives, so Esc can go
 * back to it and find its place as Back does: the same path, and the same
 * filter, sort, problems-only switch and fold.
 */
export function isListEntry(entry: { pathname: string; search: string } | undefined, to: string): boolean {
  if (!entry) return false;
  const [path, search = ""] = to.split("?", 2) as [string, string?];
  if (entry.pathname.replace(/\/+$/, "") !== path.replace(/\/+$/, "")) return false;
  const was = new URLSearchParams(entry.search);
  const want = new URLSearchParams(search);
  return KEPT.every((k) => (was.get(k) ?? "") === (want.get(k) ?? ""));
}

/** What Esc from an object's page brings to a list it wasn't opened from: the object, for the cursor. */
export interface ListArrival {
  cursorOn: { namespace: string; name: string };
}

export function listArrivalOf(state: unknown): ListArrival["cursorOn"] | undefined {
  const on = (state as Partial<ListArrival> | null | undefined)?.cursorOn;
  return on && typeof on.name === "string" && typeof on.namespace === "string" ? on : undefined;
}

/**
 * Whether the list filter query shows row, by what every list has of it:
 * its name, namespace, state and problem, and its labels for app=web and
 * -l terms. A term for a column of the list alone doesn't match.
 */
function filterShows(query: string, row: Row): boolean {
  const parsed = parseFilter(query);
  if (parsed.selectorError) return false;
  if (parsed.selector) {
    const selector = parseSelectorString(parsed.selector);
    if ("error" in selector || !requirementsMatch(selector.requirements, row.obj.metadata.labels)) return false;
  }
  const { name, namespace = "" } = row.obj.metadata;
  return matchesFilter(row, parsed.terms, [name, namespace, stateLabel(row.summary), problemLabel(row.summary)].join("\n").toLowerCase());
}

/**
 * Where a page goes once its object is gone (a delete, an eviction): its
 * list with the sort kept, and the filter only when it shows gone, so the
 * object going and what replaces it under its name are in sight. Problems
 * only is left off: it would hide a replacement that is fine.
 */
export function listAfterGonePath(kindId: string, path: string, gone: Row | undefined): string {
  const kept = new URLSearchParams(rememberedSearch(kindId));
  const out = new URLSearchParams();
  const q = kept.get("q");
  if (q && gone && filterShows(q, gone)) out.set("q", q);
  const sort = kept.get("sort");
  if (sort) out.set("sort", sort);
  const search = out.toString();
  return search ? `${path}?${search}` : path;
}
