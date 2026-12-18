// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Browser storage for what KubeGlass keeps between visits: preferences,
 * pinned and recent clusters, tabs, terminal settings, table layouts. In
 * demo mode every key gets a "kubeglass-demo:" prefix, so trying the sample
 * data, and leaving it, leaves the user's own state as it was.
 *
 * Under a base path every key also starts with the path (baseScoped): two
 * KubeGlasses on one host share an origin and so its storage, and a context
 * named prod in both mustn't share marks such as read-only. At the root
 * the keys are what they always were.
 */
import { baseScoped } from "@/lib/base-path";
import { isDemoMode } from "@/lib/demoMode";

const DEMO_PREFIX = "kubeglass-demo:";

function scoped(key: string): string {
  return baseScoped(isDemoMode() ? DEMO_PREFIX + key : key);
}

/** Set by stopSaving: the page is about to reload. */
let stopped = false;

/** The key of the store taking another tab's save, which it doesn't save back. */
let takingFromOtherTab: string | null = null;

/** localStorage, with the demo's keys kept apart. Never throws. */
export const appStorage = {
  getItem(key: string): string | null {
    try {
      return localStorage.getItem(scoped(key));
    } catch {
      return null; // blocked storage
    }
  },
  setItem(key: string, value: string): void {
    if (stopped || key === takingFromOtherTab) return;
    try {
      localStorage.setItem(scoped(key), value);
    } catch {
      /* storage full or blocked */
    }
  },
  removeItem(key: string): void {
    if (stopped) return;
    try {
      localStorage.removeItem(scoped(key));
    } catch {
      /* blocked storage */
    }
  },
};

/**
 * Stops saving for the rest of this page, before a reload: what runs in
 * the meantime (an address that still names a demo cluster, say) can't
 * overwrite the state that was just restored.
 */
export function stopSaving(): void {
  stopped = true;
}

/** Deletes everything the demo saved, so the next demo starts afresh. */
export function clearDemoStorage(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(baseScoped(DEMO_PREFIX))) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    /* blocked storage */
  }
}

/** What reloadPersistedStores and syncAcrossTabs need of a zustand store with persist. */
interface PersistedStore<T> {
  persist: {
    getOptions(): { name?: string; version?: number; partialize?: (state: T) => unknown; merge?: (persisted: unknown, current: T) => T };
    rehydrate(): Promise<void> | void;
  };
  getState(): T;
  getInitialState(): T;
  setState(state: T, replace: true): void;
}

const reloaders: Array<(whenEmpty: "keep" | "reset") => void> = [];

/**
 * Lets reloadPersistedStores switch a persisted store between the demo's
 * state and the user's, and keeps it the same in every open tab
 * (syncAcrossTabs). tabLocal names the saved fields each tab keeps for
 * itself.
 */
export function registerPersistedStore<T>(store: PersistedStore<T>, tabLocal: ReadonlyArray<keyof T & string> = []): void {
  reloaders.push((whenEmpty) => {
    const { name } = store.persist.getOptions();
    if (name && appStorage.getItem(name) !== null) void store.persist.rehydrate();
    else if (whenEmpty === "reset") store.setState(store.getInitialState(), true);
  });
  syncAcrossTabs(store, { tabLocal });
}

/** Whether the stores are taking what another tab saved, so what changes now was changed there. */
export function fromOtherTab(): boolean {
  return takingFromOtherTab !== null;
}

/**
 * Keeps a persisted store the same in every open tab. Each tab saves its
 * whole store on every change, so without this a tab open since before
 * saves its old copy over what another tab changed (a cluster marked
 * read-only, the theme). When another tab saves, this one takes the fields
 * that differ, except those in tabLocal (the cluster and namespace it
 * shows, its dock's shells), and doesn't save them back: its next change
 * saves them with its own. A save by another version of the app is left
 * alone. key gives the storage key for the store's name; by default the
 * one appStorage uses.
 */
export function syncAcrossTabs<T>(
  store: PersistedStore<T>,
  { tabLocal = [], key = scoped }: { tabLocal?: ReadonlyArray<keyof T & string>; key?: (name: string) => string } = {},
): () => void {
  if (typeof window === "undefined") return () => {};
  const local = new Set<string>(tabLocal);
  const onStorage = (e: StorageEvent) => {
    const { name, version = 0, partialize, merge } = store.persist.getOptions();
    if (!name || e.newValue === null || e.key !== key(name)) return;
    try {
      if (e.storageArea !== localStorage) return;
      // A later save replaced it already; that one has its event, or is this tab's.
      if (localStorage.getItem(e.key) !== e.newValue) return;
    } catch {
      return; // blocked storage
    }
    let theirs: unknown;
    try {
      const value = JSON.parse(e.newValue) as { state?: unknown; version?: unknown };
      if (value.version !== version) return;
      theirs = value.state;
    } catch {
      return;
    }
    if (!theirs || typeof theirs !== "object") return;
    const current = store.getState();
    const ours = (partialize ? partialize(current) : current) as Record<string, unknown>;
    const changed: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(theirs)) {
      if (!local.has(field) && JSON.stringify(value) !== JSON.stringify(ours[field])) changed[field] = value;
    }
    if (Object.keys(changed).length === 0) return;
    takingFromOtherTab = name;
    try {
      store.setState(merge ? merge(changed, current) : { ...current, ...changed }, true);
    } finally {
      takingFromOtherTab = null;
    }
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/**
 * Loads every registered store from the storage now in use, after demo mode
 * was turned on or off. A store with nothing saved there keeps the state it
 * has ("keep": the demo starts from the user's settings) or goes back to
 * its defaults ("reset").
 */
export function reloadPersistedStores(whenEmpty: "keep" | "reset"): void {
  for (const reload of reloaders) reload(whenEmpty);
}
