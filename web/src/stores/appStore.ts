// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Central app store - cluster context, UI preferences, notifications, and
// WebSocket watch state. Persisted fields survive page reloads via localStorage.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { detectLocale } from "@/i18n";
import { appStorage, registerPersistedStore } from "@/lib/app-storage";
import type { AgentCli } from "@/lib/ask-agent";
import { isDemoMode, servedByLiveServer } from "@/lib/demoMode";
import { isNamespaceChoice } from "@/lib/namespace-name";
import { getSessionId } from "@/lib/sessionInterceptor";
import { devtoolsInDev } from "@/lib/store-middleware";

/** Time display format preference. */
export type TimeFormat = "24h" | "12h";

/** How large the UI is: a fixed percentage, or "auto", which grows it on very wide screens. */
export type TextSize = "auto" | "100" | "125" | "150" | "200";
export const TEXT_SIZES: readonly TextSize[] = ["auto", "100", "125", "150", "200"];

/** What the user said about a cluster; unset fields fall back to a guess (lib/cluster-marks.ts). */
export interface ClusterMark {
  production?: boolean;
  readOnly?: boolean;
  /** A name from lib/cluster-colors.ts; unset, the cluster's name picks one. */
  color?: string;
  /** The name to show instead of the context's (lib/cluster-names.ts). */
  displayName?: string;
  /** The namespace switching to the cluster opens, instead of the last one used there. */
  defaultNamespace?: string;
}

/** Where in-app toasts appear on screen. */
export type ToastPosition = "bottom-right" | "top-right" | "bottom-left" | "top-left";

/** How long toasts stay visible before auto-dismissing. */
type ToastDuration = "short" | "normal" | "long";

/** Which event severities trigger notifications (toasts, sound, desktop). */

/** Map duration labels to milliseconds. */
export const TOAST_DURATION_MS: Record<ToastDuration, number> = {
  short: 3000,
  normal: 5000,
  long: 8000,
};

/** A Kubernetes resource bookmarked by the user. */
export interface FavoriteResource {
  /** Composite key: `${kind}/${namespace}/${name}` */
  id: string;
  kind: string;
  namespace: string;
  name: string;
  /** Timestamp (ms) when the favorite was added. */
  addedAt: number;
  /** Display order (lower = higher in list). When absent, sort by addedAt desc. */
  order?: number;
}

/** A recently visited Kubernetes resource for quick access. */
export interface RecentResource {
  /** The cluster (kubeconfig context) it was opened in: prod and staging can both have shop/web. */
  cluster: string;
  /** The kind as the detail page had it: "pod" for built-in kinds, the kind ("Addon") for custom resources. */
  kind: string;
  namespace: string;
  name: string;
  /** Timestamp (ms) when the resource was last visited. */
  visitedAt: number;
  /** Router path to the resource detail page. */
  path: string;
  /** Number of times this resource has been reopened. */
  visitCount?: number;
}

/**
 * How many problems a cluster's seen list keeps. It holds only problems
 * still there, so this is more than a cluster has at once: on a cluster's
 * first answer, every problem it has counts as seen.
 */
const MAX_SEEN_PROBLEMS = 2000;

/** One recently opened object: the same name in another cluster is another object. */
export const recentKey = (r: Pick<RecentResource, "cluster" | "kind" | "namespace" | "name">) => `${r.cluster}/${r.kind}/${r.namespace}/${r.name}`;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sanitizeRecentResource(resource: unknown): RecentResource | null {
  if (!resource || typeof resource !== "object") return null;

  const candidate = resource as Partial<RecentResource>;
  const cluster = isNonEmptyString(candidate.cluster) ? candidate.cluster.trim() : "";
  const kind = isNonEmptyString(candidate.kind) ? candidate.kind.trim() : "";
  const name = isNonEmptyString(candidate.name) ? candidate.name.trim() : "";
  const path = isNonEmptyString(candidate.path) ? candidate.path.trim() : "";
  const rawNamespace = typeof candidate.namespace === "string" ? candidate.namespace.trim() : "";
  // A cluster-scoped object has none; its detail route says "_".
  const namespace = rawNamespace === "_" ? "" : rawNamespace;
  const visitedAt =
    typeof candidate.visitedAt === "number" && Number.isFinite(candidate.visitedAt)
      ? candidate.visitedAt
      : 0;

  if (!cluster || !kind || !name || !path || visitedAt <= 0) return null;

  const visitCount =
    typeof candidate.visitCount === "number" && Number.isFinite(candidate.visitCount) && candidate.visitCount > 0
      ? candidate.visitCount
      : 1;

  return {
    cluster,
    kind,
    namespace,
    name,
    path,
    visitedAt,
    visitCount,
  };
}

/**
 * Global application state for KubeGlass.
 *
 * Contains cluster context, UI chrome preferences, favorites, recent
 * resources, notification preferences, transient WebSocket state, and a stable session identity for cluster-context isolation.
 */
interface AppState {
  // Session identity - stable UUID for per-session cluster context isolation.
  sessionId: string;

  // Cluster context
  currentContext: string;
  currentNamespace: string;
  /** Map of context -> last-used namespace. Restored on context switch (K9s parity). */
  namespaceByContext: Record<string, string>;
  /**
   * Map of context -> the namespaces picked lately, k9s's favorites on keys
   * 1-9, in the order first used: each keeps its number, and a new one past
   * nine takes the number of the one used least lately.
   */
  recentNamespaces: Record<string, string[]>;
  /** Map of context -> recentNamespaces' namespaces, the last used first. */
  namespacesByUse: Record<string, string[]>;
  /**
   * Map of context -> the namespace its kubeconfig entry sets, the one
   * kubectl and k9s start in (from /api/v1/contexts; not saved). Opening a
   * context with no namespace remembered or set as its default starts there.
   */
  kubeconfigNamespaces: Record<string, string>;
  setKubeconfigNamespaces: (namespaces: Record<string, string>) => void;
  /**
   * Shows context, on namespace when given (a link's), else on the one it
   * opens in: its default, the last used there, its kubeconfig's or all.
   */
  setCurrentContext: (context: string, namespace?: string) => void;
  setCurrentNamespace: (namespace: string) => void;
  /**
   * The namespace of the address the app opened on, shown before the
   * cluster it is for is known: the one the address names (context), or
   * whichever the server is on (null). setCurrentContext opens that
   * cluster on it rather than on its own, so the page's first lists are
   * the address's; the first namespace set or cluster shown ends it.
   */
  addressNamespace: { context: string | null; namespace: string } | null;
  openAddressNamespace: (context: string | null, namespace: string) => void;
  /**
   * Map of context -> namespaces the user works in. When set for a context,
   * namespace pickers and all-namespace lists use only these, one request per
   * namespace, so users without cluster-wide list rights still see their data.
   */
  allowedNamespacesByContext: Record<string, string[]>;
  setAllowedNamespaces: (context: string, namespaces: string[]) => void;
  /** How the user wants each cluster treated: production, read-only, its color, name and default namespace (lib/cluster-marks.ts). */
  clusterMarks: Record<string, ClusterMark>;
  setClusterMark: (context: string, mark: ClusterMark) => void;

  // Sidebar
  /**
   * The user's own choice of a full sidebar or the narrow rail, kept across
   * visits. Without one the sidebar is full from 1280 px and a rail below.
   */
  sidebarChoice: SidebarChoice | null;
  /** The drawer on a phone, or the full sidebar over the page beside a rail, is open. */
  sidebarOpen: boolean;
  /** What the sidebar's toggle (and ⌘B) does at the current width. */
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;

  // Command palette
  commandPaletteOpen: boolean;
  commandPaletteInitialSearch: string;
  setCommandPaletteOpen: (open: boolean, initialSearch?: string) => void;

  // Shortcuts modal
  shortcutsModalOpen: boolean;
  setShortcutsModalOpen: (open: boolean) => void;

  // Theme - "system" follows the OS `prefers-color-scheme` preference
  theme: "dark" | "light" | "system";
  setTheme: (theme: "dark" | "light" | "system") => void;

  // Locale / i18n (persisted)
  locale: string;
  setLocale: (locale: string) => void;

  // Time display format (persisted)
  timeFormat: TimeFormat;
  /** On wide screens, objects open beside their list instead of on a page of their own. */
  detailPane: boolean;
  setDetailPane: (on: boolean) => void;
  setTimeFormat: (format: TimeFormat) => void;
  toggleTimeFormat: () => void;

  /** Higher contrast: 7:1 text (WCAG 1.4.6). Sets [data-contrast="aaa"] on <html>. */
  enhancedContrast: boolean;
  setEnhancedContrast: (enabled: boolean) => void;
  /** Easier reading: taller lines and wider spacing (WCAG 1.4.8, 1.4.12). Sets [data-a11y-text="enhanced"] on <html>. */
  enhancedText: boolean;
  setEnhancedText: (enabled: boolean) => void;
  /** UI size; see {@link TextSize}. Sets [data-text-size] on <html>. */
  textSize: TextSize;
  setTextSize: (size: TextSize) => void;
  /** Turns animation off whatever the OS says (WCAG 2.3.3). Sets [data-a11y-motion="reduce"] on <html>. */
  reducedMotionOverride: boolean;
  setReducedMotionOverride: (enabled: boolean) => void;

  /** Highlight matched characters in command palette search results. */
  cmdkHighlightMatches: boolean;
  setCmdkHighlightMatches: (enabled: boolean) => void;
  /** Show resource-kind colored badges in command palette results. */
  cmdkKindBadges: boolean;
  setCmdkKindBadges: (enabled: boolean) => void;
  /** Enhanced diff indicators - higher opacity backgrounds + colored gutter borders. */
  diffEnhancedIndicators: boolean;
  setDiffEnhancedIndicators: (enabled: boolean) => void;
  /** Visible border + background for DEBUG-level log lines (opt-in). */
  logDebugStyling: boolean;
  setLogDebugStyling: (enabled: boolean) => void;
  /** Rich log colors, opt-in: every line's text in its level's color and every level tinted. Off, only warnings and errors are tinted. */
  logEnhancedColors: boolean;
  setLogEnhancedColors: (enabled: boolean) => void;
  /** Log viewers wrap long lines (w). */
  logWrap: boolean;
  setLogWrap: (enabled: boolean) => void;
  /** Log viewers show each line's time (t). */
  logTimes: boolean;
  setLogTimes: (enabled: boolean) => void;
  /** Log viewers lay out JSON lines over several lines (j). */
  logJson: boolean;
  setLogJson: (enabled: boolean) => void;
  /** Terminal shell colorization - auto-color kubectl/helm output with status-aware ANSI codes. Disable to use only your own shell customizations. */
  terminalShellColorize: boolean;
  setTerminalShellColorize: (enabled: boolean) => void;
  /** Local shell start directory - the working directory the local shell opens in. Empty string = server cwd (default). */
  localShellStartDir: string;
  setLocalShellStartDir: (dir: string) => void;
  /** The agent CLI that Ask your agent starts in a local shell tab (Settings › AI clients). */
  askAgent: AgentCli;
  setAskAgent: (agent: AgentCli) => void;
  /** Enhanced event row coloring - tint entire event rows by type (Warning/Normal) and colorize reasons. */
  eventEnhancedColors: boolean;
  setEventEnhancedColors: (enabled: boolean) => void;

  // Recent resources
  recentResources: RecentResource[];
  addRecentResource: (resource: RecentResource) => void;
  /** Forgets the entry with this recentKey. */
  removeRecentResource: (key: string) => void;
  clearRecentResources: () => void;

  // Favorites
  favorites: FavoriteResource[];
  addFavorite: (fav: FavoriteResource) => void;
  removeFavorite: (id: string) => void;
  reorderFavorites: (orderedIds: string[]) => void;
  clearAllFavorites: () => void;
  isFavorite: (kind: string, namespace: string, name: string) => boolean;

  // Pinned namespaces (persisted) - fast access in namespace picker
  pinnedNamespaces: string[];
  pinNamespace: (ns: string) => void;
  unpinNamespace: (ns: string) => void;

  // Notifications panel (transient - not persisted)
  notificationsPanelOpen: boolean;
  setNotificationsPanelOpen: (open: boolean) => void;

  // Notification preferences (persisted)
  soundEnabled: boolean;
  setSoundEnabled: (enabled: boolean) => void;
  toastsEnabled: boolean;
  setToastsEnabled: (enabled: boolean) => void;
  toastPosition: ToastPosition;
  setToastPosition: (position: ToastPosition) => void;
  toastDuration: ToastDuration;
  setToastDuration: (duration: ToastDuration) => void;
  quietHoursEnabled: boolean;
  setQuietHoursEnabled: (enabled: boolean) => void;
  quietHoursStart: string; // "HH:MM" 24h format
  setQuietHoursStart: (time: string) => void;
  quietHoursEnd: string;   // "HH:MM" 24h format
  setQuietHoursEnd: (time: string) => void;
  /** A desktop notification when a problem starts (with the browser's permission). */
  notifyDesktop: boolean;
  setNotifyDesktop: (on: boolean) => void;
  /**
   * Problems are told (toast, chime, desktop notification) from every
   * namespace; off, from the namespace in view and objects in none (nodes).
   */
  notifyAllNamespaces: boolean;
  setNotifyAllNamespaces: (on: boolean) => void;
  /** Problems the user has seen in the bell's panel, by cluster (inboxKey, hooks/cluster/useProblemInbox.ts). */
  seenProblems: Record<string, string[]>;
  markProblemsSeen: (cluster: string, keys: string[]) => void;

  // WebSocket watch connections (transient - not persisted)
  watchConnectedCount: number;
  incrementWatchConnected: () => void;
  decrementWatchConnected: () => void;

  /** Resource keys with active WebSocket watches (e.g. "pods/" or "deployments/default"). */
  activeWatchResources: Set<string>;
  registerWatchResource: (key: string) => void;
  unregisterWatchResource: (key: string) => void;
  // Demo mode active flag (transient - not persisted).
  // Reactive mirror of isDemoMode() so components can re-render
  // when demo mode is activated or deactivated.
  demoActive: boolean;
  setDemoActive: (active: boolean) => void;

  // Backend health (transient - not persisted).
  // Drives TanStack Query's onlineManager so all queries auto-pause
  // when the backend is unreachable, eliminating failed poll storms.
  backendHealthy: boolean;
  setBackendHealthy: (healthy: boolean) => void;

  // Prometheus availability (transient - not persisted)
  prometheusUnavailable: boolean;
  setPrometheusUnavailable: (value: boolean) => void;

  // Port forwards (global tracking)

  // User impersonation (transient - not persisted)
  /** When set, all API calls include Impersonate-User / Impersonate-Group headers. */
  impersonation: { user: string; groups: string[] } | null;
  startImpersonating: (user: string, groups: string[]) => void;
  stopImpersonating: () => void;


  // Polling speed multiplier (persisted) - scales all refetchInterval values
  // 0.5 = fast (2x rate), 1 = normal, 2 = relaxed (0.5x rate), 4 = slow
  pollSpeedMultiplier: number;
  setPollSpeedMultiplier: (multiplier: number) => void;

  // Auto-refresh pause (transient - not persisted)
  isRefreshPaused: boolean;
  toggleRefreshPause: () => void;

  /**
   * True once the server has said which cluster this tab's session is on
   * and currentContext shows it (transient). WebSocket URLs name the
   * cluster only then, so the server can refuse a socket for another one
   * (lib/ws-url.ts).
   */
  contextConfirmed: boolean;
  setContextConfirmed: (confirmed: boolean) => void;

  // Context switch loading overlay (transient - not persisted)
  isSwitchingContext: boolean;
  switchingContextName: string;
  setContextSwitching: (switching: boolean, name?: string) => void;

  /**
   * Resets all transient (non-persisted) state to defaults. The persisted
   * state (favorites, recent resources, cluster marks, namespaces) is kept.
   *
   * Call this on logout, context switch, or when reconnecting after
   * an extended idle period to ensure stale runtime state does not
   * leak into the new session.
   */
  resetTransientState: () => void;
  /**
   * Clears what belongs to the cluster you leave (open panels, watches, Act
   * As) and keeps what's yours: favorites, pinned namespaces, recent
   * resources and demo mode.
   */
  resetForContextSwitch: () => void;
}

export type SidebarChoice = "expanded" | "rail";

/** The widths the sidebar changes at: a drawer below 768 px, a rail below 1280 px unless chosen otherwise. */
export type SidebarViewport = "phone" | "narrow" | "wide";

function viewport(): SidebarViewport {
  if (typeof window === "undefined" || !window.matchMedia) return "wide";
  if (window.matchMedia("(max-width: 767px)").matches) return "phone";
  return window.matchMedia("(min-width: 1280px)").matches ? "wide" : "narrow";
}

/** Whether the sidebar is full in the page's flow: the user's choice, else wide screens only. */
export function sidebarExpanded(choice: SidebarChoice | null, at: SidebarViewport): boolean {
  if (at === "phone") return false;
  return choice ? choice === "expanded" : at === "wide";
}

/**
 * The toggle: on a phone it opens and closes the drawer; a full sidebar
 * becomes the rail, and that is remembered; a rail on a wide screen becomes
 * full, remembered too; a rail below 1280 px opens the full sidebar over the
 * page for now.
 */
export function sidebarToggle(state: { sidebarChoice: SidebarChoice | null; sidebarOpen: boolean }, at: SidebarViewport): Partial<{ sidebarChoice: SidebarChoice | null; sidebarOpen: boolean }> {
  if (at === "phone") return { sidebarOpen: !state.sidebarOpen };
  if (sidebarExpanded(state.sidebarChoice, at)) return { sidebarChoice: "rail", sidebarOpen: false };
  if (at === "wide") return { sidebarChoice: "expanded", sidebarOpen: false };
  return { sidebarOpen: !state.sidebarOpen };
}

/** Namespaces remembered per cluster: as many as keys 1-9 reach. */
const RECENT_NAMESPACES = 9;

/**
 * namespace as the one picked on cluster ctx: shown, remembered for ctx,
 * and among ctx's recent namespaces (keys 1-9) and their use order.
 */
function pickNamespace(state: Pick<AppState, "namespaceByContext" | "recentNamespaces" | "namespacesByUse">, ctx: string, namespace: string): Partial<AppState> {
  const picked = { currentNamespace: namespace, namespaceByContext: { ...state.namespaceByContext, [ctx]: namespace } };
  if (namespace === "all") return picked;
  const slots = state.recentNamespaces?.[ctx] ?? [];
  const byUse = (state.namespacesByUse?.[ctx] ?? []).filter((n) => slots.includes(n));
  let next = slots;
  if (!slots.includes(namespace)) {
    // The one used least lately; a slot with no use kept counts as used least.
    const leastUsed = slots.find((n) => !byUse.includes(n)) ?? byUse[byUse.length - 1];
    next = slots.length < RECENT_NAMESPACES ? [...slots, namespace] : slots.map((n) => (n === leastUsed ? namespace : n));
  }
  return {
    ...picked,
    recentNamespaces: next === slots ? state.recentNamespaces : { ...state.recentNamespaces, [ctx]: next },
    namespacesByUse: byUse[0] === namespace ? state.namespacesByUse : { ...state.namespacesByUse, [ctx]: [namespace, ...byUse.filter((n) => n !== namespace && next.includes(n))] },
  };
}

/** Maximum bookmarked resources to prevent unbounded localStorage growth. */
const MAX_FAVORITES = 500;

export const useAppStore = create<AppState>()(
  devtoolsInDev(
  persist(
    (set, get) => ({
      // Session identity - initialized from localStorage (or freshly generated).
      sessionId: getSessionId(),

      // Cluster context
      // Empty until the server says which cluster this is.
      currentContext: "",
      currentNamespace: "all",
      namespaceByContext: {},
      kubeconfigNamespaces: {},
      setKubeconfigNamespaces: (namespaces) =>
        set((state) => {
          const ctx = state.currentContext;
          const ns = namespaces[ctx];
          // The list came after the context opened (the first load): it
          // starts there too, unless a namespace was chosen or set for it.
          const opensThere = !!ctx && !!ns && isNamespaceChoice(ns) && state.currentNamespace === "all" && state.namespaceByContext[ctx] === undefined && !state.clusterMarks?.[ctx]?.defaultNamespace && !state.addressNamespace;
          if (opensThere) return { kubeconfigNamespaces: namespaces, currentNamespace: ns };
          // The list is fetched again now and then, mostly the same.
          const had = state.kubeconfigNamespaces ?? {};
          const same = Object.keys(namespaces).length === Object.keys(had).length && Object.entries(namespaces).every(([c, n]) => had[c] === n);
          return same ? state : { kubeconfigNamespaces: namespaces };
        }),
      setCurrentContext: (context, namespace) =>
        set((state) => {
          const address = state.addressNamespace;
          // Save current namespace for the old context before switching,
          // unless it is an address's, which wasn't the old context's.
          const updated = { ...state.namespaceByContext };
          if (state.currentContext && state.currentNamespace !== "all" && !address) {
            updated[state.currentContext] = state.currentNamespace;
          }
          const given = namespace ?? (address && (address.context === null || address.context === context) ? address.namespace : undefined);
          if (given !== undefined && isNamespaceChoice(given)) {
            return { ...pickNamespace({ ...state, namespaceByContext: updated }, context, given), currentContext: context, addressNamespace: null };
          }
          // The cluster's default namespace if the user set one, else the
          // one last used there, else the kubeconfig's for it, else all.
          const fromKubeconfig = state.kubeconfigNamespaces?.[context];
          const restoredNs = state.clusterMarks?.[context]?.defaultNamespace ?? updated[context] ?? (fromKubeconfig && isNamespaceChoice(fromKubeconfig) ? fromKubeconfig : "all");
          return {
            currentContext: context,
            currentNamespace: restoredNs,
            namespaceByContext: updated,
            addressNamespace: null,
          };
        }),
      recentNamespaces: {},
      namespacesByUse: {},
      setCurrentNamespace: (namespace) =>
        set((state) => {
          // Kept out: the API server refuses every request for it, so every page would fail.
          if (!isNamespaceChoice(namespace)) return state;
          return { ...pickNamespace(state, state.currentContext, namespace), addressNamespace: null };
        }),
      addressNamespace: null,
      openAddressNamespace: (context, namespace) =>
        set((state) => (isNamespaceChoice(namespace) ? { currentNamespace: namespace, addressNamespace: { context, namespace } } : state)),
      allowedNamespacesByContext: {},
      setAllowedNamespaces: (context, namespaces) =>
        set((state) => {
          const next = { ...state.allowedNamespacesByContext };
          const cleaned = [...new Set(namespaces.map((n) => n.trim()).filter(Boolean))].sort();
          if (cleaned.length > 0) next[context] = cleaned;
          else delete next[context];
          return { allowedNamespacesByContext: next };
        }),
      clusterMarks: {},
      setClusterMark: (context, mark) =>
        set((state) => {
          const merged = { ...state.clusterMarks[context], ...mark };
          const kept = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined && v !== "")) as ClusterMark;
          const next = { ...state.clusterMarks };
          if (Object.keys(kept).length > 0) next[context] = kept;
          else delete next[context];
          return { clusterMarks: next };
        }),

      // Sidebar
      sidebarChoice: null,
      sidebarOpen: false,
      toggleSidebar: () => set((state) => sidebarToggle(state, viewport())),
      setSidebarOpen: (open) => set({ sidebarOpen: open }),

      // Command palette
      commandPaletteOpen: false,
      commandPaletteInitialSearch: "",
      setCommandPaletteOpen: (open, initialSearch) => set((state) => ({
        commandPaletteOpen: open,
        commandPaletteInitialSearch: open ? (initialSearch ?? "") : "",
        shortcutsModalOpen: open ? false : state.shortcutsModalOpen,
      })),

      // Shortcuts modal
      shortcutsModalOpen: false,
      setShortcutsModalOpen: (open) => set((state) => ({
        shortcutsModalOpen: open,
        commandPaletteOpen: open ? false : state.commandPaletteOpen,
        commandPaletteInitialSearch: open ? "" : state.commandPaletteInitialSearch,
      })),

      // Notifications panel
      notificationsPanelOpen: false,
      setNotificationsPanelOpen: (open) => set({ notificationsPanelOpen: open }),

      // Notification preferences
      soundEnabled: false,
      setSoundEnabled: (enabled) => set({ soundEnabled: enabled }),
      toastsEnabled: true,
      setToastsEnabled: (enabled) => set({ toastsEnabled: enabled }),
      toastPosition: "bottom-right",
      setToastPosition: (position) => set({ toastPosition: position }),
      toastDuration: "normal",
      setToastDuration: (duration) => set({ toastDuration: duration }),
      quietHoursEnabled: false,
      setQuietHoursEnabled: (enabled) => set({ quietHoursEnabled: enabled }),
      quietHoursStart: "22:00",
      setQuietHoursStart: (time) => set({ quietHoursStart: time }),
      quietHoursEnd: "08:00",
      setQuietHoursEnd: (time) => set({ quietHoursEnd: time }),
      notifyDesktop: false,
      setNotifyDesktop: (on) => set({ notifyDesktop: on }),
      notifyAllNamespaces: false,
      setNotifyAllNamespaces: (on) => set({ notifyAllNamespaces: on }),
      seenProblems: {},
      // Only problems that still exist are kept, so the list stays small.
      // The newest last: a cluster with more problems than are kept keeps the ones just seen.
      // A mark (a key without a slash, as useProblemInbox's ALERTS_KNOWN_KEY) stays where it is.
      markProblemsSeen: (cluster, keys) => set((state) => {
        let over = keys.length - MAX_SEEN_PROBLEMS;
        const kept = over > 0 ? keys.filter((k) => !k.includes("/") || over-- <= 0) : keys;
        return { seenProblems: { ...state.seenProblems, [cluster]: kept } };
      }),

      // WebSocket watch connections (transient)
      watchConnectedCount: 0,
      incrementWatchConnected: () =>
        set((state) => ({ watchConnectedCount: state.watchConnectedCount + 1 })),
      decrementWatchConnected: () =>
        set((state) => ({ watchConnectedCount: Math.max(0, state.watchConnectedCount - 1) })),

      activeWatchResources: new Set<string>(),
      registerWatchResource: (key) =>
        set((state) => {
          const next = new Set(state.activeWatchResources);
          next.add(key);
          return { activeWatchResources: next };
        }),
      unregisterWatchResource: (key) =>
        set((state) => {
          const next = new Set(state.activeWatchResources);
          next.delete(key);
          return { activeWatchResources: next };
        }),
      // Backend health (transient). The onlineManager pauses queries while it
      // is false. A page served by a live server starts healthy, so data loads
      // without waiting for the first health check; otherwise queries wait
      // for it, which avoids a burst of 502s while nothing answers.
      demoActive: isDemoMode(),
      setDemoActive: (active) => set({ demoActive: active }),

      backendHealthy: isDemoMode() || servedByLiveServer(),
      setBackendHealthy: (healthy) => set({ backendHealthy: healthy }),

      // Prometheus availability (transient)
      prometheusUnavailable: false,
      setPrometheusUnavailable: (value) => set({ prometheusUnavailable: value }),

      // User impersonation (transient)
      impersonation: null,
      startImpersonating: (user, groups) => set({ impersonation: { user, groups } }),
      stopImpersonating: () => set({ impersonation: null }),

      // Polling speed multiplier
      pollSpeedMultiplier: 1,
      setPollSpeedMultiplier: (multiplier) => set({ pollSpeedMultiplier: multiplier }),

      // Port forwards

      // Auto-refresh pause
      isRefreshPaused: false,
      toggleRefreshPause: () =>
        set((state) => ({ isRefreshPaused: !state.isRefreshPaused })),

      contextConfirmed: false,
      setContextConfirmed: (confirmed) => set({ contextConfirmed: confirmed }),

      // Context switch loading overlay
      isSwitchingContext: false,
      switchingContextName: "",
      setContextSwitching: (switching, name = "") =>
        set({ isSwitchingContext: switching, switchingContextName: name }),

      // Transient state reset - clears all non-persisted state to defaults.
      resetForContextSwitch: () =>
        set({
          commandPaletteOpen: false,
          commandPaletteInitialSearch: "",
          shortcutsModalOpen: false,
          notificationsPanelOpen: false,
          watchConnectedCount: 0,
          activeWatchResources: new Set<string>(),
          prometheusUnavailable: false,
          impersonation: null,
          isSwitchingContext: false,
          switchingContextName: "",
        }),

      resetTransientState: () =>
        set({
          commandPaletteOpen: false,
          commandPaletteInitialSearch: "",
          shortcutsModalOpen: false,
          notificationsPanelOpen: false,
          watchConnectedCount: 0,
          activeWatchResources: new Set<string>(),
          demoActive: false,
          backendHealthy: false,
          prometheusUnavailable: false,
          impersonation: null,
          isSwitchingContext: false,
          switchingContextName: "",
          isRefreshPaused: false,
          contextConfirmed: false,
          addressNamespace: null,
          // Persisted fields are the user's and stay. The demo keeps its
          // own copy (see app-storage), so leaving it needs no wipe here.
        }),

      // Theme - "system" is the default so the app respects the OS preference
      theme: "system",
      setTheme: (theme) => {
        // Trigger smooth color crossfade on theme change
        const root = document.documentElement;
        root.classList.add("theme-transitioning");
        set({ theme });
        // Remove transition class after animation completes
        setTimeout(() => root.classList.remove("theme-transitioning"), 450);
      },

      // Locale / i18n
      locale: detectLocale(),
      setLocale: (locale) => set({ locale }),

      // Time display format
      timeFormat: "24h",
      setTimeFormat: (format) => set({ timeFormat: format }),
      detailPane: true,
      setDetailPane: (on) => set({ detailPane: on }),
      toggleTimeFormat: () => set((state) => ({ timeFormat: state.timeFormat === "24h" ? "12h" : "24h" })),

      enhancedContrast: false,
      setEnhancedContrast: (enabled) => set({ enhancedContrast: enabled }),
      enhancedText: false,
      setEnhancedText: (enabled) => set({ enhancedText: enabled }),
      textSize: "auto",
      setTextSize: (size) => set({ textSize: size }),
      reducedMotionOverride: false,
      setReducedMotionOverride: (enabled) => set({ reducedMotionOverride: enabled }),

      cmdkHighlightMatches: true,
      setCmdkHighlightMatches: (enabled) => set({ cmdkHighlightMatches: enabled }),
      cmdkKindBadges: true,
      setCmdkKindBadges: (enabled) => set({ cmdkKindBadges: enabled }),
      diffEnhancedIndicators: true,
      setDiffEnhancedIndicators: (enabled) => set({ diffEnhancedIndicators: enabled }),
      logDebugStyling: false,
      setLogDebugStyling: (enabled) => set({ logDebugStyling: enabled }),
      logEnhancedColors: false,
      setLogEnhancedColors: (enabled) => set({ logEnhancedColors: enabled }),
      logWrap: true,
      setLogWrap: (enabled) => set({ logWrap: enabled }),
      logTimes: true,
      setLogTimes: (enabled) => set({ logTimes: enabled }),
      logJson: false,
      setLogJson: (enabled) => set({ logJson: enabled }),
      terminalShellColorize: true,
      setTerminalShellColorize: (enabled) => set({ terminalShellColorize: enabled }),
      localShellStartDir: '',
      setLocalShellStartDir: (dir) => set({ localShellStartDir: dir }),
      askAgent: "claude",
      setAskAgent: (agent) => set({ askAgent: agent }),
      eventEnhancedColors: true,
      setEventEnhancedColors: (enabled) => set({ eventEnhancedColors: enabled }),

      // Recent resources
      recentResources: [],
      addRecentResource: (resource) =>
        set((state) => {
          const nextResource = sanitizeRecentResource(resource);
          if (!nextResource) return state;

          const key = recentKey(nextResource);
          // One object, one entry: the same address is the same object,
          // whatever kind name the entry was saved with.
          const same = (r: RecentResource) => recentKey(r) === key || (r.cluster === nextResource.cluster && r.path === nextResource.path);
          const existing = state.recentResources.find(same);
          const filtered = state.recentResources.filter((r) => !same(r));
          return {
            recentResources: [
              {
                ...nextResource,
                visitCount: existing ? (existing.visitCount ?? 1) + 1 : (nextResource.visitCount ?? 1),
              },
              ...filtered,
            ].slice(0, 20),
          };
        }),
      removeRecentResource: (key) =>
        set((state) => ({
          recentResources: state.recentResources.filter((resource) => recentKey(resource) !== key),
        })),
      clearRecentResources: () => set({ recentResources: [] }),

      // Favorites
      favorites: [],
      addFavorite: (fav) =>
        set((state) => {
          if (state.favorites.some((f) => f.id === fav.id)) return state;
          const next = [...state.favorites, fav];
          return { favorites: next.length > MAX_FAVORITES ? next.slice(-MAX_FAVORITES) : next };
        }),
      removeFavorite: (id) =>
        set((state) => ({
          favorites: state.favorites.filter((f) => f.id !== id),
        })),
      reorderFavorites: (orderedIds) =>
        set((state) => {
          const byId = new Map(state.favorites.map((f) => [f.id, f]));
          const reordered = orderedIds
            .map((id, i) => {
              const f = byId.get(id);
              return f ? { ...f, order: i } : undefined;
            })
            .filter(Boolean) as FavoriteResource[];
          // Append any favorites not in orderedIds (shouldn't happen, but safe)
          for (const f of state.favorites) {
            if (!orderedIds.includes(f.id)) reordered.push(f);
          }
          return { favorites: reordered };
        }),
      clearAllFavorites: () => set({ favorites: [] }),
      /**
       * Check whether a resource is in the favorites list.
       *
       * Uses `get()` (imperative read), so not reactive in selectors.
       */
      isFavorite: (kind, namespace, name) => {
        const id = `${kind}/${namespace}/${name}`;
        return get().favorites.some((f) => f.id === id);
      },

      // Pinned namespaces
      pinnedNamespaces: [],
      pinNamespace: (ns) =>
        set((state) => ({
          pinnedNamespaces: state.pinnedNamespaces.includes(ns)
            ? state.pinnedNamespaces
            : [...state.pinnedNamespaces, ns],
        })),
      unpinNamespace: (ns) =>
        set((state) => ({
          pinnedNamespaces: state.pinnedNamespaces.filter((n) => n !== ns),
        })),
    }),
    {
      name: "kubeglass-store",
      // Kept apart from the demo's state, see app-storage.
      storage: createJSONStorage(() => appStorage),
      partialize: (state) => ({
        currentContext: state.currentContext,
        currentNamespace: state.currentNamespace,
        namespaceByContext: state.namespaceByContext,
        recentNamespaces: state.recentNamespaces,
        namespacesByUse: state.namespacesByUse,
        allowedNamespacesByContext: state.allowedNamespacesByContext,
        clusterMarks: state.clusterMarks,
        sidebarChoice: state.sidebarChoice,
        theme: state.theme,
        locale: state.locale,
        timeFormat: state.timeFormat,
        detailPane: state.detailPane,
        enhancedContrast: state.enhancedContrast,
        enhancedText: state.enhancedText,
        textSize: state.textSize,
        reducedMotionOverride: state.reducedMotionOverride,
        recentResources: state.recentResources,
        favorites: state.favorites,
        soundEnabled: state.soundEnabled,
        toastsEnabled: state.toastsEnabled,
        toastPosition: state.toastPosition,
        toastDuration: state.toastDuration,
        quietHoursEnabled: state.quietHoursEnabled,
        quietHoursStart: state.quietHoursStart,
        quietHoursEnd: state.quietHoursEnd,
        notifyDesktop: state.notifyDesktop,
        notifyAllNamespaces: state.notifyAllNamespaces,
        seenProblems: state.seenProblems,
        cmdkHighlightMatches: state.cmdkHighlightMatches,
        cmdkKindBadges: state.cmdkKindBadges,
        diffEnhancedIndicators: state.diffEnhancedIndicators,
        logDebugStyling: state.logDebugStyling,
        logEnhancedColors: state.logEnhancedColors,
        logWrap: state.logWrap,
        logTimes: state.logTimes,
        logJson: state.logJson,
        terminalShellColorize: state.terminalShellColorize,
        pinnedNamespaces: state.pinnedNamespaces,
        pollSpeedMultiplier: state.pollSpeedMultiplier,
        localShellStartDir: state.localShellStartDir,
        askAgent: state.askAgent,
        eventEnhancedColors: state.eventEnhancedColors,
      }),
      version: 1,
    }
  ),
  { name: "AppStore" },
  )
);
// Each tab shows its own cluster and namespace.
registerPersistedStore(useAppStore, ["currentContext", "currentNamespace"]);

/**
 * The theme the address asks for (?theme=dark or light, for embeds), which
 * goes over the one picked in this browser as the page starts. Read as
 * public/theme-boot.js reads it before the first paint.
 */
export function themeFromAddress(search: string = typeof window === "undefined" ? "" : window.location.search): "dark" | "light" | undefined {
  const asked = new URLSearchParams(search).get("theme");
  return asked === "dark" || asked === "light" ? asked : undefined;
}

/**
 * Resolve the effective theme: for "system", query the OS preference.
 * This is a pure function used by both the DOM sync subscriber and
 * components that need the actual applied theme (e.g. Monaco editors).
 */
export function resolveTheme(theme: "dark" | "light" | "system"): "dark" | "light" {
  if (theme !== "system") return theme;
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Convenience selector: `useAppStore(selectResolvedTheme)` */
export const selectResolvedTheme = (s: AppState): "dark" | "light" => resolveTheme(s.theme);

// Sync theme to DOM - supports "system" by resolving against `prefers-color-scheme`
if (typeof document !== "undefined") {
  const applyTheme = (asked?: "dark" | "light") => {
    const resolved = resolveTheme(asked ?? useAppStore.getState().theme);
    document.documentElement.classList.toggle("dark", resolved === "dark");
  };

  // Sync WCAG AAA accessibility attributes to DOM
  const applyA11y = () => {
    const state = useAppStore.getState();
    const el = document.documentElement;

    // Enhanced contrast - WCAG 1.4.6 (7:1 ratios)
    if (state.enhancedContrast) {
      el.setAttribute("data-contrast", "aaa");
    } else {
      el.removeAttribute("data-contrast");
    }

    // Easier reading - WCAG 1.4.8
    if (state.enhancedText) {
      el.setAttribute("data-a11y-text", "enhanced");
    } else {
      el.removeAttribute("data-a11y-text");
    }

    // UI size: base.css scales the root font size, which every rem follows.
    el.setAttribute("data-text-size", TEXT_SIZES.includes(state.textSize) ? state.textSize : "auto");

    // Reduced motion whatever the OS says - WCAG 2.3.3
    if (state.reducedMotionOverride) {
      el.setAttribute("data-a11y-motion", "reduce");
    } else {
      el.removeAttribute("data-a11y-motion");
    }
  };

  // React to store changes
  useAppStore.subscribe((state, prevState) => {
    if (state.theme !== prevState?.theme) applyTheme();
    if (
      state.enhancedContrast !== prevState?.enhancedContrast ||
      state.enhancedText !== prevState?.enhancedText ||
      state.textSize !== prevState?.textSize ||
      state.reducedMotionOverride !== prevState?.reducedMotionOverride
    ) {
      applyA11y();
    }
  });

  // React to OS preference changes (only matters when theme === "system")
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => {
      if (useAppStore.getState().theme !== "system") return;
      applyTheme();
      // Wake subscribers so components reading selectResolvedTheme (Monaco
      // editors, the cluster pill) switch too; the stored theme didn't change.
      useAppStore.setState({});
    });

  // Apply on initial load, ?theme= first, as theme-boot.js did before the first paint
  applyTheme(themeFromAddress());
  applyA11y();
}
