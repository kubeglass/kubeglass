// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Persistent PromQL query history kept in the browser (see app-storage).
 * Supports add / remove / clear operations and auto-deduplication.
 */

import { useCallback, useSyncExternalStore } from "react";

import { appStorage } from "@/lib/app-storage";

// Types

interface HistoryEntry {
  /** The PromQL expression. */
  query: string;
  /** "instant" | "range". */
  type: "instant" | "range";
  /** ISO-8601 timestamp of last execution. */
  executedAt: string;
  /** How long the query took (ms). */
  durationMs?: number;
}

// Storage helpers

const STORAGE_KEY = "kg:promql-history";
const MAX_ENTRIES = 50;

let listeners: Array<() => void> = [];

/** Cached snapshot - must be referentially stable between writes. */
let cachedSnapshot: HistoryEntry[] | null = null;

function emitChange() {
  // Invalidate the cache so the next getSnapshot() re-reads from storage.
  cachedSnapshot = null;
  for (const l of listeners) l();
}

function readHistory(): HistoryEntry[] {
  try {
    const raw = appStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as HistoryEntry[];
  } catch {
    return [];
  }
}

function writeHistory(entries: HistoryEntry[]) {
  try {
    appStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch {
    // quota exceeded - silently ignore
  }
  emitChange();
}

// useSyncExternalStore adaptor

function subscribe(cb: () => void) {
  listeners.push(cb);
  return () => {
    listeners = listeners.filter((l) => l !== cb);
  };
}

/**
 * getSnapshot must return a referentially stable value between writes.
 * Returning a fresh `JSON.parse()` every call creates a new array reference
 * each render, which triggers useSyncExternalStore's "stale check" and causes
 * an infinite update loop.
 */
function getSnapshot(): HistoryEntry[] {
  if (cachedSnapshot === null) {
    cachedSnapshot = readHistory();
  }
  return cachedSnapshot;
}

// Hook

export function useQueryHistory() {
  const history = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const addEntry = useCallback((entry: Omit<HistoryEntry, "executedAt">) => {
    const existing = readHistory();
    // Remove duplicate if same query+type already exists
    const filtered = existing.filter(
      (e) => !(e.query === entry.query && e.type === entry.type),
    );
    const newEntry: HistoryEntry = {
      ...entry,
      executedAt: new Date().toISOString(),
    };
    writeHistory([newEntry, ...filtered]);
  }, []);

  const removeEntry = useCallback((query: string) => {
    const existing = readHistory();
    writeHistory(existing.filter((e) => e.query !== query));
  }, []);

  const clearHistory = useCallback(() => {
    writeHistory([]);
  }, []);

  return { history, addEntry, removeEntry, clearHistory } as const;
}
