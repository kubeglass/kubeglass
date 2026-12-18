// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where each history entry of this tab came from, so Esc on an object's
 * page can go back to the list it was opened from, as the browser's Back
 * does: DataList puts a list's cursor and scroll back only for Back
 * (useListPlace), and opening the list afresh started it at the top with
 * no cursor. The router keeps no list of its entries, so the app records
 * them as it moves: a push comes from the entry before it, a replace takes
 * the place of its entry, and Back and Forward land on one already seen
 * (or, after a reload, on one whose origin is unknown).
 */
import { useLayoutEffect } from "react";
import { NavigationType, useLocation, useNavigationType } from "react-router";

export interface TrailEntry {
  pathname: string;
  search: string;
  /** The key of the entry this one was pushed from. */
  from?: string;
}

const MAX_ENTRIES = 500;
const entries = new Map<string, TrailEntry>();
let current: string | undefined;

export function recordEntry(key: string, pathname: string, search: string, type: NavigationType): void {
  const seen = entries.get(key);
  // The same entry again (an effect run twice in strict mode): nothing moved.
  if (key === current && seen) return;
  if (type === NavigationType.Pop) {
    if (seen) {
      seen.pathname = pathname;
      seen.search = search;
    } else {
      entries.set(key, { pathname, search });
    }
  } else {
    const from = type === NavigationType.Replace ? (current ? entries.get(current)?.from : undefined) : current;
    entries.set(key, { pathname, search, from });
  }
  current = key;
  if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
}

/** The entry the current one was pushed from, when this tab saw both. */
export function previousEntry(): TrailEntry | undefined {
  const from = current ? entries.get(current)?.from : undefined;
  return from ? entries.get(from) : undefined;
}

/** For tests: forget every entry. */
export function resetHistoryTrail(): void {
  entries.clear();
  current = undefined;
}

/** Records the router's moves; App runs it once, inside the router. */
export function useHistoryTrail(): void {
  const { key, pathname, search } = useLocation();
  const type = useNavigationType();
  useLayoutEffect(() => {
    recordEntry(key, pathname, search, type);
  }, [key, pathname, search, type]);
}
