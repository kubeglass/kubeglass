// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Terminal system store - sessions, layout, settings, recordings, and
// callback registries. Input/clear/search callbacks live as module-level
// maps outside reactive state to avoid re-render churn on mount/unmount.
import type { Terminal as XTerm } from "@xterm/xterm";
import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { t } from "@/i18n";
import { appStorage, registerPersistedStore } from "@/lib/app-storage";
import { forgetOnSignOut } from "@/lib/auth";
import { clusterColor } from "@/lib/cluster-colors";
import { randomId } from "@/lib/random-id";
import { devtoolsInDev } from "@/lib/store-middleware";
import { dockObjectLabel, isShellSession, sameObject } from "@/lib/terminal/dock";
import { getClusterDisplayName } from "@/lib/terminal/terminal-utils";
import { selectResolvedTheme, useAppStore } from "@/stores/appStore";
import type {
  BellStyle,
  CommandBlock,
  CursorStyle,
  CustomTerminalTheme,
  DockObject,
  QuickCommand,
  RecentConnection,
  TerminalLayout,
  TerminalProfile,
  TerminalRecording,
  TerminalSession,
} from "@/types/terminal";
/** Maximum number of entries retained per terminal recording; at it the recording stops. */
export const MAX_RECORDING_ENTRIES = 2_000;

/** Maximum number of recordings retained. Oldest completed recordings are pruned on start. */
const MAX_RECORDINGS = 10;

// Module-level maps for imperative xterm handles. Kept outside Zustand
// because Terminal instances are mutable, non-serializable, and shouldn't
// trigger React re-renders. Entries are created on mount, deleted on unmount.

/** Maps session-id -> function that writes data into that terminal. */
export const terminalInputCallbacks: Record<string, (data: string) => void> = {};

/** Maps session-id -> function that clears the terminal buffer. */
export const terminalClearCallbacks: Record<string, () => void> = {};

/** Maps session-id -> the live xterm.js `Terminal` instance. */
export const terminalInstances: Record<string, XTerm> = {};

/** Maps session-id -> function that toggles the search bar. */
export const terminalSearchToggles: Record<string, () => void> = {};

/** Maps session-id -> the shell's connection: close it, or open it again. */
export const terminalConnections: Record<string, { disconnect: () => void; reconnect: () => void }> = {};

/**
 * Shells the user just opened or reconnected, which take the keyboard when
 * they connect (Terminal). Every session addSession adds is one the user
 * opened; tabs restored from the last visit and shells that reconnect by
 * themselves aren't in it.
 */
export const focusOnConnect = new Set<string>();

/**
 * A pod's Shell tab, by "namespace/pod": opens its shell again when it has
 * ended, else gives it the keyboard. The page's Open a shell (s) calls it
 * when the Shell tab is already showing.
 */
export const shellTabs: Record<string, () => void> = {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * A tab's cluster before the app knew its own: no context has an empty
 * name, so this can't be mistaken for one (k3s's context is "default").
 */
export const UNKNOWN_CLUSTER = "";

/** `value` when it is an array (as persisted state should be), else `fallback`. */
function arrayOr<T>(value: unknown, fallback: T[]): T[] {
  return Array.isArray(value) ? (value as T[]) : fallback;
}

interface TerminalState {
  sessions: TerminalSession[];
  activeSessionId: string | null;

  layout: TerminalLayout;
  splitRatios: Record<string, number>;
  panelHeight: number;
  isFullscreen: boolean;
  isPanelOpen: boolean;

  globalFontSize: number;
  lineHeight: number;
  copyOnSelect: boolean;
  /** Color Kubernetes statuses in command output (lib/terminal/status-colors.ts). */
  colorStatuses: boolean;
  /** On a Mac, Option is the shell's Meta key (xterm's macOptionIsMeta) and types no characters. */
  optionIsMeta: boolean;
  scrollbackLines: number;
  bellStyle: BellStyle;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;

  userCommands: QuickCommand[];
  recentCommands: string[];
  commandHistory: Record<string, string[]>;

  recentConnections: RecentConnection[];

  profiles: TerminalProfile[];

  recordings: TerminalRecording[];

  broadcastMode: boolean;
  broadcastTargets: string[]; // session IDs that receive broadcast input

  tabGroupMode: 'flat' | 'grouped';

  focusedPaneId: string | null;
  zoomedPaneId: string | null;

  pendingExecRequest: { namespace: string; pod: string; container?: string } | null;

  customThemes: CustomTerminalTheme[];
  activeThemeId: string;

  notifyOnCompletion: boolean;
  notifyThresholdSeconds: number;

  wordSeparators: string;


  tmuxEnabled: boolean;

  vimModeEnabled: boolean;

  commandBlocks: Record<string, CommandBlock[]>;

  addSession: (session: Partial<TerminalSession> & { id: string }) => void;
  removeSession: (id: string) => void;
  renameSession: (id: string, label: string) => void;
  setActiveSession: (id: string) => void;
  reorderSessions: (fromIndex: number, toIndex: number) => void;
  updateSession: (id: string, updates: Partial<TerminalSession>) => void;
  clearAllSessions: () => void;
  duplicateSession: (id: string) => string | null;
  togglePinSession: (id: string) => void;

  setLayout: (layout: TerminalLayout) => void;
  setSplitRatio: (key: string, ratio: number) => void;
  setPanelHeight: (height: number) => void;
  setFullscreen: (fs: boolean) => void;
  setPanelOpen: (open: boolean) => void;

  setFocusedPane: (id: string | null) => void;
  setZoomedPane: (id: string | null) => void;
  focusNextPane: () => void;
  focusPrevPane: () => void;

  setGlobalFontSize: (size: number) => void;
  setLineHeight: (height: number) => void;
  setCopyOnSelect: (enabled: boolean) => void;
  setColorStatuses: (enabled: boolean) => void;
  setOptionIsMeta: (enabled: boolean) => void;
  setScrollbackLines: (lines: number) => void;
  setBellStyle: (style: BellStyle) => void;
  setCursorStyle: (style: CursorStyle) => void;
  setCursorBlink: (blink: boolean) => void;

  addUserCommand: (cmd: QuickCommand) => void;
  removeUserCommand: (id: string) => void;
  updateUserCommand: (id: string, cmd: QuickCommand) => void;
  addRecentCommand: (cmd: string) => void;
  addCommandToHistory: (sessionId: string, cmd: string) => void;

  addRecentConnection: (conn: RecentConnection) => void;
  clearRecentConnections: () => void;

  saveProfile: (name: string) => string;
  deleteProfile: (id: string) => void;

  setBroadcastMode: (enabled: boolean) => void;
  toggleBroadcastTarget: (sessionId: string) => void;
  setBroadcastTargets: (targets: string[]) => void;

  setTabGroupMode: (mode: 'flat' | 'grouped') => void;

  startRecording: (sessionId: string, width: number, height: number) => string;
  stopRecording: (recordingId: string) => void;
  /** Adds to a running recording; true when this entry filled it, which ended it. */
  addRecordingEntry: (recordingId: string, type: 'o' | 'r', data: string) => boolean;
  deleteRecording: (recordingId: string) => void;

  requestPodExec: (namespace: string, pod: string, container?: string) => void;
  clearPendingExec: () => void;

  /**
   * A pod's logs in a dock tab (the open one if there is one), on the
   * cluster the app shows or on cluster; beside puts them next to that tab
   * in a split.
   */
  requestPodLogs: (namespace: string, pod: string, container?: string, opts?: { beside?: string; cluster?: string }) => void;
  /**
   * A workload's logs, or an object's YAML to edit, in a dock tab (the open
   * one if there is one), on the cluster the app shows or on cluster.
   */
  openObjectTab: (type: "workload-logs" | "yaml-edit", object: DockObject, opts?: { cluster?: string }) => void;

  addCustomTheme: (theme: CustomTerminalTheme) => void;
  updateCustomTheme: (id: string, updates: Partial<CustomTerminalTheme>) => void;
  deleteCustomTheme: (id: string) => void;
  setActiveTheme: (id: string) => void;

  setNotifyOnCompletion: (enabled: boolean) => void;
  setNotifyThresholdSeconds: (seconds: number) => void;

  setWordSeparators: (seps: string) => void;


  setTmuxEnabled: (enabled: boolean) => void;

  setVimModeEnabled: (enabled: boolean) => void;

  addCommandBlock: (sessionId: string, block: CommandBlock) => void;
  updateCommandBlock: (sessionId: string, blockId: string, updates: Partial<CommandBlock>) => void;

  getOrAssignClusterColor: (clusterContext: string) => string;

  // The actual data lives in module-level maps (see top of file).
  // These methods are kept on the store interface for API compat.
  registerTerminalInput: (id: string, fn: (data: string) => void) => void;
  unregisterTerminalInput: (id: string) => void;
  registerTerminalClear: (id: string, fn: () => void) => void;
  unregisterTerminalClear: (id: string) => void;
  registerTerminalInstance: (id: string, inst: XTerm) => void;
  unregisterTerminalInstance: (id: string) => void;
  registerTerminalSearchToggle: (id: string, fn: () => void) => void;
  unregisterTerminalSearchToggle: (id: string) => void;
}

/** Returns a unique id for a new terminal session. */
export function newTerminalSessionId(): string {
  return `term-${randomId()}`;
}

// The new tab key from anywhere (Ctrl+Shift+T on a Mac, Ctrl+Shift+` elsewhere): the dock opens and asks what the new tab shows. The
// dock loads when it first opens, so a request can come before it listens.
let newTabListener: (() => void) | null = null;
let newTabPending = false;

/** Opens the dock and its "New tab" picker, as the new tab key does. */
export function askNewTab(): void {
  useTerminalStore.getState().setPanelOpen(true);
  if (newTabListener) newTabListener();
  else newTabPending = true;
}

/** Whether a new tab was asked for before the dock listened (it opens with the picker then). */
export function newTabWasAsked(): boolean {
  return newTabPending;
}

/** The dock hears askNewTab through fn from now on; returns the way to stop. */
export function listenForNewTab(fn: () => void): () => void {
  newTabPending = false;
  newTabListener = fn;
  return () => {
    if (newTabListener === fn) newTabListener = null;
  };
}

/** Whether a session is one of the dock's tabs, as opposed to a pod Shell tab's shell (inline). */
export function isDockSession(session: Pick<TerminalSession, "inline">): boolean {
  return !session.inline;
}

/** The dock's tabs, in their order: every session but the pages' own shells. */
export function useDockSessions(): TerminalSession[] {
  const all = useTerminalStore((s) => s.sessions);
  return useMemo(() => all.filter(isDockSession), [all]);
}

export const useTerminalStore = create<TerminalState>()(
  devtoolsInDev(
  persist(
    (set, get) => ({
      sessions: [],
      activeSessionId: null,
      layout: "tabs",
      splitRatios: {},
      panelHeight: 300,
      isFullscreen: false,
      isPanelOpen: false,
      globalFontSize: 12,
      lineHeight: 1.15,
      copyOnSelect: false,
      colorStatuses: true,
      optionIsMeta: false,
      scrollbackLines: 3000,
      bellStyle: "none",
      cursorStyle: "bar",
      cursorBlink: true,
      userCommands: [],
      recentCommands: [],
      commandHistory: {},
      recentConnections: [],
      profiles: [],
      recordings: [],
      broadcastMode: false,
      broadcastTargets: [],
      tabGroupMode: 'flat',
      focusedPaneId: null,
      zoomedPaneId: null,
      pendingExecRequest: null,

      customThemes: [],
      activeThemeId: 'auto',
      notifyOnCompletion: false,
      notifyThresholdSeconds: 5,
      wordSeparators: ' ()[]{}\'",;:',
      tmuxEnabled: false,
      vimModeEnabled: false,
      commandBlocks: {},

      registerTerminalInput: (id, fn) => { terminalInputCallbacks[id] = fn; },
      unregisterTerminalInput: (id) => { delete terminalInputCallbacks[id]; },
      registerTerminalClear: (id, fn) => { terminalClearCallbacks[id] = fn; },
      unregisterTerminalClear: (id) => { delete terminalClearCallbacks[id]; },
      registerTerminalInstance: (id, inst) => { terminalInstances[id] = inst; },
      unregisterTerminalInstance: (id) => { delete terminalInstances[id]; },
      registerTerminalSearchToggle: (id, fn) => { terminalSearchToggles[id] = fn; },
      unregisterTerminalSearchToggle: (id) => { delete terminalSearchToggles[id]; },

      requestPodExec: (namespace, pod, container) =>
        set({
          pendingExecRequest: { namespace, pod, container },
          isPanelOpen: true,
        }),
      clearPendingExec: () => set({ pendingExecRequest: null }),

      // A tab stays on its cluster: it reads that one whatever the app shows (tabCluster).
      requestPodLogs: (namespace, pod, container, opts) => {
        const cluster = opts?.cluster || useAppStore.getState().currentContext || UNKNOWN_CLUSTER;
        const open = get().sessions.find((s) => s.type === "pod-logs" && s.clusterContext === cluster && s.namespace === namespace && s.pod === pod && (s.container ?? "") === (container ?? ""));
        const id = open?.id ?? newTerminalSessionId();
        if (open) set({ activeSessionId: id, focusedPaneId: id, isPanelOpen: true });
        else get().addSession({ id, label: container ? `${pod}/${container}` : pod, namespace, pod, container, type: "pod-logs", clusterContext: cluster });
        if (opts?.beside) {
          // The two first, so a split shows them side by side.
          const rest = get().sessions.filter((s) => s.id !== opts.beside && s.id !== id);
          const pair = [opts.beside, id].map((x) => get().sessions.find((s) => s.id === x)).filter((s): s is TerminalSession => !!s);
          set({ sessions: [...pair, ...rest], layout: get().layout === "tabs" ? "split-h" : get().layout, zoomedPaneId: null });
        }
      },
      openObjectTab: (type, object, opts) => {
        const cluster = opts?.cluster || useAppStore.getState().currentContext || UNKNOWN_CLUSTER;
        const open = get().sessions.find((s) => s.type === type && s.clusterContext === cluster && sameObject(s.object, object));
        if (open) {
          set({ activeSessionId: open.id, focusedPaneId: open.id, isPanelOpen: true });
          return;
        }
        get().addSession({ id: newTerminalSessionId(), label: dockObjectLabel(object), namespace: object.namespace, object, type, clusterContext: cluster });
      },

      addCustomTheme: (theme) =>
        set((state) => ({
          customThemes: [...state.customThemes, theme],
        })),
      updateCustomTheme: (id, updates) =>
        set((state) => ({
          customThemes: state.customThemes.map((item) =>
            item.id === id ? { ...item, ...updates } : item
          ),
        })),
      deleteCustomTheme: (id) =>
        set((state) => ({
          customThemes: state.customThemes.filter((item) => item.id !== id),
          activeThemeId: state.activeThemeId === id ? 'dark' : state.activeThemeId,
        })),
      setActiveTheme: (id) => set({ activeThemeId: id }),

      setNotifyOnCompletion: (enabled) => set({ notifyOnCompletion: enabled }),
      setNotifyThresholdSeconds: (seconds) =>
        set({ notifyThresholdSeconds: Math.max(0, seconds) }),

      setWordSeparators: (seps) => set({ wordSeparators: seps }),


      setTmuxEnabled: (enabled) => set({ tmuxEnabled: enabled }),

      setVimModeEnabled: (enabled) => set({ vimModeEnabled: enabled }),

      addCommandBlock: (sessionId, block) =>
        set((state) => {
          const existing = state.commandBlocks[sessionId] ?? [];
          const next = [...existing, block];
          // Cap at 200 per session to prevent unbounded memory growth.
          const capped = next.length > 200 ? next.slice(-200) : next;
          return {
            commandBlocks: {
              ...state.commandBlocks,
              [sessionId]: capped,
            },
          };
        }),
      updateCommandBlock: (sessionId, blockId, updates) =>
        set((state) => ({
          commandBlocks: {
            ...state.commandBlocks,
            [sessionId]: (state.commandBlocks[sessionId] ?? []).map((b) =>
              b.id === blockId ? { ...b, ...updates } : b
            ),
          },
        })),

      addSession: (partial) => {
        const state = get();
        focusOnConnect.add(partial.id);
        // A session is on the cluster open when it starts, which the server's session uses.
        const clusterContext = partial.clusterContext ?? (useAppStore.getState().currentContext || UNKNOWN_CLUSTER);
        const clusterColor = state.getOrAssignClusterColor(clusterContext);
        const session: TerminalSession = {
          id: partial.id,
          label: partial.label ?? t("terminalStore.sessionLabel", { n: state.sessions.length + 1 }),
          customLabel: partial.customLabel,
          namespace: partial.namespace,
          pod: partial.pod,
          container: partial.container,
          clusterContext,
          clusterDisplayName: partial.clusterDisplayName ?? getClusterDisplayName(clusterContext),
          clusterColor,
          shellType: partial.shellType,
          customCommand: partial.customCommand,
          type: partial.type ?? "pod-exec",
          object: partial.object,
          inline: partial.inline || undefined,
          createdAt: partial.createdAt ?? Date.now(),
          fontSize: partial.fontSize ?? state.globalFontSize,
          isRecording: false,
          connected: false,
          disconnected: false,
        };
        // A page's own shell leaves the dock as it is.
        set(session.inline
          ? { sessions: [...state.sessions, session] }
          : {
            sessions: [...state.sessions, session],
            activeSessionId: session.id,
            isPanelOpen: true,
            focusedPaneId: session.id,
          });

        // Track as recent connection
        if (session.namespace && session.pod) {
          state.addRecentConnection({
            namespace: session.namespace,
            pod: session.pod,
            container: session.container,
            clusterContext: session.clusterContext,
            lastUsed: Date.now(),
          });
        }
      },

      removeSession: (id) =>
        set((state) => {
          // Pinned sessions resist removal - bail out.
          const session = state.sessions.find((s) => s.id === id);
          if (session?.pinned) return state;

          const remaining = state.sessions.filter((s) => s.id !== id);
          // The dock's tabs; the pages' own shells don't keep it open.
          const tabs = remaining.filter(isDockSession);
          let activeSessionId = state.activeSessionId;
          let focusedPaneId = state.focusedPaneId;
          if (activeSessionId === id) {
            activeSessionId = tabs[0]?.id || null;
          }
          if (focusedPaneId === id) {
            focusedPaneId = tabs[0]?.id || null;
          }
          // Clean up module-level callback registries for the removed session.
          delete terminalInputCallbacks[id];
          delete terminalClearCallbacks[id];
          delete terminalInstances[id];
          delete terminalSearchToggles[id];
          delete terminalConnections[id];
          focusOnConnect.delete(id);
          // Clean up non-persisted command blocks for the removed session.
          const { [id]: _, ...remainingBlocks } = state.commandBlocks;
          return {
            sessions: remaining,
            activeSessionId,
            focusedPaneId,
            isPanelOpen: tabs.length > 0 ? state.isPanelOpen : false,
            isFullscreen: tabs.length > 0 ? state.isFullscreen : false,
            broadcastTargets: state.broadcastTargets.filter((item) => item !== id),
            commandBlocks: remainingBlocks,
          };
        }),

      renameSession: (id, label) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, customLabel: label, label } : s
          ),
        })),

      setActiveSession: (id) => set({ activeSessionId: id, focusedPaneId: id }),

      reorderSessions: (fromIndex, toIndex) =>
        set((state) => {
          const sessions = [...state.sessions];
          const [moved] = sessions.splice(fromIndex, 1);
          if (moved) sessions.splice(toIndex, 0, moved);
          return { sessions };
        }),

      updateSession: (id, updates) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, ...updates } : s
          ),
        })),

      clearAllSessions: () => {
        // Clear module-level imperative callback registries.
        for (const key of Object.keys(terminalInputCallbacks)) delete terminalInputCallbacks[key];
        for (const key of Object.keys(terminalClearCallbacks)) delete terminalClearCallbacks[key];
        for (const key of Object.keys(terminalInstances)) delete terminalInstances[key];
        for (const key of Object.keys(terminalSearchToggles)) delete terminalSearchToggles[key];
        for (const key of Object.keys(terminalConnections)) delete terminalConnections[key];

        set({
          sessions: [],
          commandBlocks: {},
          activeSessionId: null,
          isPanelOpen: false,
          isFullscreen: false,
          broadcastMode: false,
          broadcastTargets: [],
          focusedPaneId: null,
          zoomedPaneId: null,
        });
      },

      duplicateSession: (id) => {
        const state = get();
        const original = state.sessions.find((s) => s.id === id);
        if (!original) return null;
        const newId = `term-${randomId()}`;
        const clusterContext = original.clusterContext ?? UNKNOWN_CLUSTER;
        const clusterColor = state.getOrAssignClusterColor(clusterContext);
        const session: TerminalSession = {
          id: newId,
          label: t("terminalStore.copy", { label: original.label }),
          customLabel: undefined,
          namespace: original.namespace,
          pod: original.pod,
          container: original.container,
          clusterContext,
          clusterDisplayName: original.clusterDisplayName ?? getClusterDisplayName(clusterContext),
          clusterColor,
          shellType: original.shellType,
          customCommand: original.customCommand,
          type: original.type ?? "pod-exec",
          object: original.object,
          createdAt: Date.now(),
          fontSize: original.fontSize ?? state.globalFontSize,
          isRecording: false,
          connected: false,
          disconnected: false,
        };
        set({
          sessions: [...state.sessions, session],
          activeSessionId: newId,
          isPanelOpen: true,
          focusedPaneId: newId,
        });
        return newId;
      },

      togglePinSession: (id) => {
        const state = get();
        set({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, pinned: !s.pinned } : s
          ),
        });
      },

      setLayout: (layout) => set({ layout }),
      setSplitRatio: (key, ratio) =>
        set((state) => ({
          splitRatios: { ...state.splitRatios, [key]: ratio },
        })),
      setPanelHeight: (height) => set({ panelHeight: height }),
      setFullscreen: (fs) => set({ isFullscreen: fs }),
      setPanelOpen: (open) => set({ isPanelOpen: open }),

      setFocusedPane: (id) => set({ focusedPaneId: id }),
      setZoomedPane: (id) =>
        set((state) => ({
          zoomedPaneId: state.zoomedPaneId === id ? null : id,
        })),
      focusNextPane: () =>
        set((state) => {
          const tabs = state.sessions.filter(isDockSession);
          if (tabs.length === 0) return state;
          const currentIdx = tabs.findIndex(
            (s) => s.id === state.focusedPaneId
          );
          const nextIdx = (currentIdx + 1) % tabs.length;
          const next = tabs[nextIdx];
          if (!next) return state;
          return {
            focusedPaneId: next.id,
            activeSessionId: next.id,
          };
        }),
      focusPrevPane: () =>
        set((state) => {
          const tabs = state.sessions.filter(isDockSession);
          if (tabs.length === 0) return state;
          const currentIdx = tabs.findIndex(
            (s) => s.id === state.focusedPaneId
          );
          const prevIdx =
            currentIdx <= 0 ? tabs.length - 1 : currentIdx - 1;
          const prev = tabs[prevIdx];
          if (!prev) return state;
          return {
            focusedPaneId: prev.id,
            activeSessionId: prev.id,
          };
        }),

      setGlobalFontSize: (size) => set({ globalFontSize: Math.max(9, Math.min(24, size)) }),
      setLineHeight: (height) => set({ lineHeight: Math.max(1.0, Math.min(2.0, height)) }),
      setCopyOnSelect: (enabled) => set({ copyOnSelect: enabled }),
      setColorStatuses: (enabled) => set({ colorStatuses: enabled }),
      setOptionIsMeta: (enabled) => set({ optionIsMeta: enabled }),
      setScrollbackLines: (lines) => set({ scrollbackLines: lines }),
      setBellStyle: (style) => set({ bellStyle: style }),
      setCursorStyle: (style) => set({ cursorStyle: style }),
      setCursorBlink: (blink) => set({ cursorBlink: blink }),

      addUserCommand: (cmd) =>
        set((state) => {
          // Dedup: if a command with the same label already exists, update it instead
          const existing = state.userCommands.find((c) => c.label === cmd.label);
          if (existing) {
            return {
              userCommands: state.userCommands.map((c) =>
                c.id === existing.id ? { ...cmd, id: existing.id, isCustom: true } : c
              ),
            };
          }
          const id = cmd.id || randomId();
          return {
            userCommands: [...state.userCommands, { ...cmd, id, isCustom: true }],
          };
        }),
      removeUserCommand: (id) =>
        set((state) => ({
          userCommands: state.userCommands.filter((c) => c.id !== id),
        })),
      updateUserCommand: (id, cmd) =>
        set((state) => ({
          userCommands: state.userCommands.map((c) =>
            c.id === id ? { ...cmd, id, isCustom: true } : c
          ),
        })),
      addRecentCommand: (cmd) =>
        set((state) => ({
          recentCommands: [
            cmd,
            ...state.recentCommands.filter((c) => c !== cmd),
          ].slice(0, 50),
        })),
      addCommandToHistory: (sessionId, cmd) =>
        set((state) => {
          const updated = {
            ...state.commandHistory,
            [sessionId]: [
              cmd,
              ...(state.commandHistory[sessionId] || []),
            ].slice(0, 100),
          };
          // Keep at most the 50 most recently used sessions.
          const keys = Object.keys(updated);
          if (keys.length > 50) {
            const toRemove = keys.slice(0, keys.length - 50);
            for (const key of toRemove) {
              delete updated[key];
            }
          }
          return { commandHistory: updated };
        }),

      addRecentConnection: (conn) =>
        set((state) => {
          const key = `${conn.clusterContext}/${conn.namespace}/${conn.pod}/${conn.container || ""}`;
          const filtered = state.recentConnections.filter(
            (c) =>
              `${c.clusterContext}/${c.namespace}/${c.pod}/${c.container || ""}` !== key
          );
          return {
            recentConnections: [conn, ...filtered].slice(0, 20),
          };
        }),
      clearRecentConnections: () => set({ recentConnections: [] }),

      saveProfile: (name) => {
        const state = get();
        const id = `profile-${randomId()}`;
        const profile: TerminalProfile = {
          id,
          name,
          layout: state.layout,
          sessions: state.sessions.map((s) => ({
            namespace: s.namespace,
            pod: s.pod,
            container: s.container,
            clusterContext: s.clusterContext,
            type: s.type,
            shellType: s.shellType,
          })),
          createdAt: Date.now(),
        };
        set({ profiles: [...state.profiles, profile] });
        return id;
      },
      deleteProfile: (id) =>
        set((state) => ({
          profiles: state.profiles.filter((p) => p.id !== id),
        })),

      // On, typing in one shell types in every shell, until shells are taken out.
      setBroadcastMode: (enabled) =>
        set((state) => ({
          broadcastMode: enabled,
          broadcastTargets: enabled
            ? state.sessions.filter((s) => isShellSession(s) && isDockSession(s)).map((s) => s.id)
            : [],
        })),
      toggleBroadcastTarget: (sessionId) =>
        set((state) => ({
          broadcastTargets: state.broadcastTargets.includes(sessionId)
            ? state.broadcastTargets.filter((item) => item !== sessionId)
            : [...state.broadcastTargets, sessionId],
        })),
      setBroadcastTargets: (targets) => set({ broadcastTargets: targets }),

      setTabGroupMode: (mode) => set({ tabGroupMode: mode }),

      startRecording: (sessionId, width, height) => {
        const id = `rec-${randomId()}`;
        const recording: TerminalRecording = {
          id,
          sessionId,
          startedAt: Date.now(),
          entries: [],
          width,
          height,
        };
        set((state) => {
          let recordings = [...state.recordings, recording];
          // Cap total recordings: remove oldest completed recordings beyond limit.
          if (recordings.length > MAX_RECORDINGS) {
            const completed = recordings
              .filter((r) => r.endedAt != null)
              .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
            const toRemove = new Set(
              completed.slice(0, recordings.length - MAX_RECORDINGS).map((r) => r.id)
            );
            recordings = recordings.filter((r) => !toRemove.has(r.id));
          }
          return {
            recordings,
            sessions: state.sessions.map((s) =>
              s.id === sessionId ? { ...s, isRecording: true } : s
            ),
          };
        });
        return id;
      },
      stopRecording: (recordingId) =>
        set((state) => {
          const recording = state.recordings.find((r) => r.id === recordingId);
          const sessionId = recording?.sessionId;
          return {
            recordings: state.recordings.map((r) =>
              r.id === recordingId ? { ...r, endedAt: Date.now() } : r
            ),
            sessions: state.sessions.map((s) =>
              s.id === sessionId ? { ...s, isRecording: false } : s
            ),
          };
        }),
      addRecordingEntry: (recordingId, type, data) => {
        const rec = get().recordings.find((r) => r.id === recordingId);
        if (!rec || rec.endedAt != null) return false;
        // The most entries a recording keeps, to bound memory: at it the
        // recording ends, and the tab stops saying it records.
        const full = rec.entries.length + 1 >= MAX_RECORDING_ENTRIES;
        const time = (Date.now() - rec.startedAt) / 1000;
        set((state) => ({
          recordings: state.recordings.map((r) => (r.id === recordingId
            ? { ...r, entries: [...r.entries, { time, type, data }], ...(full && { endedAt: Date.now(), full: true }) }
            : r)),
          ...(full && { sessions: state.sessions.map((s) => (s.id === rec.sessionId ? { ...s, isRecording: false } : s)) }),
        }));
        return full;
      },
      deleteRecording: (recordingId) =>
        set((state) => ({
          recordings: state.recordings.filter((r) => r.id !== recordingId),
        })),

      // The cluster's color from lib/cluster-colors (the user's pick, else its name);
      // components draw the live color, so this is only the session's starting value.
      getOrAssignClusterColor: (clusterContext) => {
        const app = useAppStore.getState();
        return clusterColor(clusterContext, app.clusterMarks?.[clusterContext]?.color, selectResolvedTheme(app) === "dark").border;
      },
    }),
    {
      name: "kubeglass-terminal-store",
      // Kept apart from the demo's state, see app-storage.
      storage: createJSONStorage(() => appStorage),
      merge: (persistedState, currentState) => {
        const persisted = isRecord(persistedState) ? persistedState : {};
        return {
          ...currentState,
          ...persisted,
          sessions: arrayOr(persisted.sessions, currentState.sessions),
          splitRatios: isRecord(persisted.splitRatios) ? persisted.splitRatios : currentState.splitRatios,
          userCommands: arrayOr(persisted.userCommands, currentState.userCommands),
          recentCommands: arrayOr(persisted.recentCommands, currentState.recentCommands),
          // Kept in memory only: it holds every line typed in a shell,
          // passwords at prompts too.
          commandHistory: currentState.commandHistory,
          recentConnections: arrayOr(persisted.recentConnections, currentState.recentConnections),
          profiles: arrayOr(persisted.profiles, currentState.profiles),
          customThemes: arrayOr(persisted.customThemes, currentState.customThemes),
        } as TerminalState;
      },
      partialize: (state) => ({
        // Session state (restored on refresh with disconnected status);
        // the pages' own shells go with their page.
        sessions: state.sessions.filter(isDockSession),
        activeSessionId: state.activeSessionId,
        isPanelOpen: state.isPanelOpen,
        // Layout & UI
        layout: state.layout,
        splitRatios: state.splitRatios,
        panelHeight: state.panelHeight,
        globalFontSize: state.globalFontSize,
        lineHeight: state.lineHeight,
        copyOnSelect: state.copyOnSelect,
        colorStatuses: state.colorStatuses,
        optionIsMeta: state.optionIsMeta,
        scrollbackLines: state.scrollbackLines,
        bellStyle: state.bellStyle,
        cursorStyle: state.cursorStyle,
        cursorBlink: state.cursorBlink,
        userCommands: state.userCommands,
        recentConnections: state.recentConnections,
        profiles: state.profiles,
        tabGroupMode: state.tabGroupMode,
        customThemes: state.customThemes,
        activeThemeId: state.activeThemeId,
        notifyOnCompletion: state.notifyOnCompletion,
        notifyThresholdSeconds: state.notifyThresholdSeconds,
        wordSeparators: state.wordSeparators,
        tmuxEnabled: state.tmuxEnabled,
        vimModeEnabled: state.vimModeEnabled,
      }),
      version: 1,
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // WebSocket/xterm connections don't survive refresh - mark all
        // sessions as disconnected so the reconnect overlay appears.
        if (state.sessions.length > 0) {
          state.sessions = state.sessions.map((s) => ({
            ...s,
            connected: false,
            disconnected: true,
            isRecording: false,
          }));
        }
      },
    }
  ),
  { name: "TerminalStore" },
  )
);
// Each tab has its own dock, with its own shells.
registerPersistedStore(useTerminalStore, ["sessions", "activeSessionId", "isPanelOpen", "layout"]);
// The commands typed in shells go with the session.
forgetOnSignOut(() => useTerminalStore.setState({ commandHistory: {}, recentCommands: [] }));
