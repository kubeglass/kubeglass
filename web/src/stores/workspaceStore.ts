// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Workspace store - open tabs, split panes, undo history, and recently-closed
// tab stack. Tab list and active tab are persisted; undo/recently-closed reset
// on reload.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { appStorage, registerPersistedStore } from "@/lib/app-storage";
import { randomId } from "@/lib/random-id";
import { devtoolsInDev } from "@/lib/store-middleware";
import type { UndoEntry, WorkspaceTab } from "@/types/kubernetes";


/** Maximum number of open tabs before oldest unpinned tab is auto-closed. */
const MAX_TABS = 25;

/**
 * Maximum preview (transient) tabs before the oldest preview tab is
 * auto-evicted. Keeps the tab bar tidy without being too aggressive.
 */
const MAX_PREVIEW_TABS = 3;

/** Maximum undo entries retained in memory. */
const MAX_UNDO_ENTRIES = 50;

/** Time window (ms) during which an undo action is available. */
export const UNDO_WINDOW_MS = 30_000;

/** Maximum recently closed tabs to remember for Cmd+Shift+T. */
const MAX_RECENTLY_CLOSED = 20;


/**
 * Workspace state: tabs, undo history, split panes, and recently closed tabs.
 *
 * Manages the tab bar, undo stack for destructive resource actions, and
 * the recently-closed queue for Cmd+Shift+T reopening.
 */
interface WorkspaceState {

  /** All currently open workspace tabs. */
  tabs: WorkspaceTab[];
  /** ID of the currently focused tab, or `null` if no tabs are open. */
  activeTabId: string | null;

  /**
   * Open or focus a tab. If a tab with the same `path` already exists,
   * it is focused instead of opening a duplicate. New tabs open as
   * preview (transient) by default. When the preview count exceeds
   * {@link MAX_PREVIEW_TABS}, the oldest preview tab is auto-evicted.
   * When the total tab count exceeds {@link MAX_TABS}, the oldest
   * unpinned tab is auto-closed.
   */
  openTab: (tab: Omit<WorkspaceTab, "id" | "lastActive" | "pinned" | "preview"> & { pinned?: boolean; preview?: boolean }) => void;
  /**
   * Close a tab by ID. The closed tab is pushed onto the recently-closed
   * stack. If the closed tab was active, focus moves to the nearest
   * remaining tab.
   */
  closeTab: (id: string) => void;
  /** Close all tabs except pinned ones. */
  closeAllTabs: () => void;
  /** Close all tabs to the right of the given tab (preserving pinned). */
  closeTabsToRight: (id: string) => void;
  /** Close all tabs to the left of the given tab (preserving pinned). */
  closeTabsToLeft: (id: string) => void;
  /** Set the active tab by ID and bump its `lastActive` timestamp. */
  setActiveTab: (id: string) => void;
  /** Toggle the pin state for a tab. Pinned tabs survive bulk-close. */
  toggleTabPin: (id: string) => void;
  /**
   * Promote a preview (transient) tab to a permanent (kept) tab.
   * Equivalent to double-clicking a tab in VS Code.
   */
  keepTab: (id: string) => void;
  /** Reorder tabs by moving the tab at `fromIndex` to `toIndex`. */
  reorderTabs: (fromIndex: number, toIndex: number) => void;
  /** Update a tab's display title. */
  updateTabTitle: (id: string, title: string) => void;


  /** Stack of recently closed tabs for Cmd+Shift+T reopening. */
  recentlyClosed: WorkspaceTab[];
  /**
   * Pop and reopen the most recently closed tab. Returns the reopened
   * tab, or `null` if the stack is empty.
   */
  reopenLastClosedTab: () => WorkspaceTab | null;


  /** Stack of undo entries for destructive resource actions. */
  undoEntries: UndoEntry[];
  /** Push a new undo entry before performing a destructive action. */
  pushUndo: (entry: Omit<UndoEntry, "id" | "timestamp" | "expired">) => void;
  /** Mark an undo entry as expired (time window elapsed). */
  expireUndo: (id: string) => void;
  /** Remove an undo entry after a successful undo has been applied. */
  removeUndo: (id: string) => void;
  /**
   * Get the most recent non-expired undo entry within the
   * {@link UNDO_WINDOW_MS} time window (imperative getter, not reactive).
   */
  getLatestUndo: () => UndoEntry | undefined;
  /** Clear all undo entries. */
  clearUndoHistory: () => void;
}


/**
 * Generate a unique ID for tabs and undo entries.
 */
function uid(): string {
  return randomId();
}


export const useWorkspaceStore = create<WorkspaceState>()(
  devtoolsInDev(
  persist(
    (set, get) => ({

      tabs: [],
      activeTabId: null,

      openTab: (tabInput) => {
        set((state) => {
          // If a tab with this path already exists, just focus it.
          const existing = state.tabs.find((t) => t.path === tabInput.path);
          if (existing) {
            return {
              activeTabId: existing.id,
              tabs: state.tabs.map((t) =>
                t.id === existing.id
                  ? { ...t, lastActive: Date.now() }
                  : t
              ),
            };
          }

          const isPreview = tabInput.preview ?? true;

          const newTab: WorkspaceTab = {
            ...tabInput,
            pinned: tabInput.pinned ?? false,
            preview: tabInput.pinned ? false : isPreview,
            id: uid(),
            lastActive: Date.now(),
          };

          let tabs = [...state.tabs, newTab];

          // Auto-evict oldest preview tabs when exceeding the limit.
          if (isPreview) {
            const previewTabs = tabs
              .filter((t) => t.preview && !t.pinned)
              .sort((a, b) => a.lastActive - b.lastActive);
            while (previewTabs.length > MAX_PREVIEW_TABS) {
              const oldest = previewTabs.shift();
              if (oldest) {
                tabs = tabs.filter((t) => t.id !== oldest.id);
              }
            }
          }

          // Auto-close the oldest unpinned tab if we exceed the total limit.
          if (tabs.length > MAX_TABS) {
            const unpinned = tabs
              .filter((t) => !t.pinned)
              .sort((a, b) => a.lastActive - b.lastActive);
            const oldest = unpinned[0];
            if (oldest) {
              tabs = tabs.filter((t) => t.id !== oldest.id);
            }
          }

          return { tabs, activeTabId: newTab.id };
        });
      },

      closeTab: (id) => {
        set((state) => {
          const idx = state.tabs.findIndex((t) => t.id === id);
          if (idx === -1) return state;

          const closedTab = state.tabs[idx];
          if (!closedTab) return state;
          const remaining = state.tabs.filter((t) => t.id !== id);

          // Push onto the recently-closed stack (capped).
          const recentlyClosed: WorkspaceTab[] = [
            closedTab,
            ...state.recentlyClosed,
          ].slice(0, MAX_RECENTLY_CLOSED);

          // Determine new active tab: prefer the tab at the same index
          // (the one that shifts left), or the last tab, or null.
          let activeTabId = state.activeTabId;
          if (state.activeTabId === id) {
            const nextTab =
              remaining[Math.min(idx, remaining.length - 1)];
            activeTabId = nextTab?.id ?? null;
          }

          return { tabs: remaining, activeTabId, recentlyClosed };
        });
      },

      closeAllTabs: () =>
        set((state) => {
          const closed = state.tabs.filter((t) => !t.pinned);
          const recentlyClosed: WorkspaceTab[] = [
            ...closed,
            ...state.recentlyClosed,
          ].slice(0, MAX_RECENTLY_CLOSED);
          return {
            tabs: state.tabs.filter((t) => t.pinned),
            activeTabId: state.tabs.find((t) => t.pinned)?.id ?? null,
            recentlyClosed,
          };
        }),

      closeTabsToRight: (id) =>
        set((state) => {
          const idx = state.tabs.findIndex((t) => t.id === id);
          if (idx === -1) return state;
          // Keep all tabs at or before the target, plus any pinned tabs after it.
          const keep = state.tabs.slice(0, idx + 1);
          const after = state.tabs.slice(idx + 1);
          const pinned = after.filter((t) => t.pinned);
          const closed = after.filter((t) => !t.pinned);
          const remaining = [...keep, ...pinned];
          // Push closed tabs onto the recently-closed stack (most recent first).
          const recentlyClosed: WorkspaceTab[] = [
            ...closed.reverse(),
            ...state.recentlyClosed,
          ].slice(0, MAX_RECENTLY_CLOSED);
          // If the active tab was removed, fall back to the target tab.
          const activeTabId = remaining.some((t) => t.id === state.activeTabId)
            ? state.activeTabId
            : id;
          return { tabs: remaining, activeTabId, recentlyClosed };
        }),

      closeTabsToLeft: (id) =>
        set((state) => {
          const idx = state.tabs.findIndex((t) => t.id === id);
          if (idx === -1) return state;
          // Keep pinned tabs before the target, plus everything at or after it.
          const before = state.tabs.slice(0, idx);
          const pinnedBefore = before.filter((t) => t.pinned);
          const closedBefore = before.filter((t) => !t.pinned);
          const keepAfter = state.tabs.slice(idx);
          const remaining = [...pinnedBefore, ...keepAfter];
          // Push closed tabs onto the recently-closed stack (most recent first).
          const recentlyClosed: WorkspaceTab[] = [
            ...closedBefore.reverse(),
            ...state.recentlyClosed,
          ].slice(0, MAX_RECENTLY_CLOSED);
          const activeTabId = remaining.some((t) => t.id === state.activeTabId)
            ? state.activeTabId
            : id;
          return { tabs: remaining, activeTabId, recentlyClosed };
        }),

      setActiveTab: (id) =>
        set((state) => ({
          activeTabId: id,
          tabs: state.tabs.map((t) =>
            t.id === id ? { ...t, lastActive: Date.now() } : t
          ),
        })),

      toggleTabPin: (id) =>
        set((state) => ({
          tabs: state.tabs.map((t) =>
            t.id === id ? { ...t, pinned: !t.pinned, preview: false } : t
          ),
        })),

      keepTab: (id) =>
        set((state) => ({
          tabs: state.tabs.map((t) =>
            t.id === id ? { ...t, preview: false } : t
          ),
        })),

      reorderTabs: (fromIndex, toIndex) =>
        set((state) => {
          const tabs = [...state.tabs];
          const [moved] = tabs.splice(fromIndex, 1);
          if (moved) tabs.splice(toIndex, 0, moved);
          return { tabs };
        }),

      updateTabTitle: (id, title) =>
        set((state) => ({
          tabs: state.tabs.map((t) =>
            t.id === id ? { ...t, title } : t
          ),
        })),


      recentlyClosed: [],

      reopenLastClosedTab: () => {
        const state = get();
        const tab = state.recentlyClosed[0];
        if (!tab) return null;

        // Reopen via a single set() - check for duplicate path, build
        // the new tab, trim recently-closed stack, and update tabs+active
        // all in one atomic state transition.
        const existing = state.tabs.find((t) => t.path === tab.path);
        if (existing) {
          set({
            recentlyClosed: state.recentlyClosed.slice(1),
            activeTabId: existing.id,
            tabs: state.tabs.map((t) =>
              t.id === existing.id ? { ...t, lastActive: Date.now() } : t
            ),
          });
          return tab;
        }

        const newTab: WorkspaceTab = {
          title: tab.title,
          path: tab.path,
          icon: tab.icon,
          kind: tab.kind,
          pinned: tab.pinned,
          preview: false, // Reopened tabs are always kept (non-preview).
          id: uid(),
          lastActive: Date.now(),
        };

        let tabs = [...state.tabs, newTab];
        if (tabs.length > MAX_TABS) {
          const unpinned = tabs
            .filter((t) => !t.pinned)
            .sort((a, b) => a.lastActive - b.lastActive);
          const oldest = unpinned[0];
          if (oldest) tabs = tabs.filter((t) => t.id !== oldest.id);
        }

        set({
          recentlyClosed: state.recentlyClosed.slice(1),
          tabs,
          activeTabId: newTab.id,
        });

        return tab;
      },


      undoEntries: [],

      pushUndo: (entry) =>
        set((state) => ({
          undoEntries: [
            {
              ...entry,
              id: uid(),
              timestamp: Date.now(),
              expired: false,
            },
            ...state.undoEntries,
          ].slice(0, MAX_UNDO_ENTRIES),
        })),

      expireUndo: (id) =>
        set((state) => ({
          undoEntries: state.undoEntries.map((e) =>
            e.id === id ? { ...e, expired: true } : e
          ),
        })),

      removeUndo: (id) =>
        set((state) => ({
          undoEntries: state.undoEntries.filter((e) => e.id !== id),
        })),

      getLatestUndo: () => {
        const entries = get().undoEntries;
        return entries.find(
          (e) => !e.expired && Date.now() - e.timestamp < UNDO_WINDOW_MS
        );
      },

      clearUndoHistory: () => set({ undoEntries: [] }),
    }),
    {
      name: "kubeglass-workspace",
      // Kept apart from the demo's state, see app-storage.
      storage: createJSONStorage(() => appStorage),
      /**
       * Only persist tab layout. Transient data (recently closed,
       * undo history) is excluded so it resets on page reload.
       */
      partialize: (state) => ({
        tabs: state.tabs,
        activeTabId: state.activeTabId,
      }),
      version: 1,
    }
  ),
  { name: "WorkspaceStore" },
  )
);
// Each browser tab keeps its own open pages.
registerPersistedStore(useWorkspaceStore, ["tabs", "activeTabId"]);
