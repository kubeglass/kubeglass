// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Bell, ChevronDown, Eye, Menu, Search, ShieldAlert, Star, Terminal, User, X } from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { NamespacePickerFallback, namespaceToAdd } from "@/components/layout/NamespacePickerFallback";
import { PortForwardsMenu } from "@/components/layout/PortForwardsMenu";
import { RBACScopeBadge } from "@/components/layout/RBACScopeBadge";
import { getUserInitial, UserMenu } from "@/components/layout/UserMenu";
import { useNamespaceFavorites } from "@/components/resource-list/namespaceFavorites";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { isAppModAt } from "@/hooks/ui/useTerminalShortcuts";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useOnChange } from "@/hooks/useOnChange";

// These only render when their respective dropdowns are opened, so we
// defer loading ~3,000 lines of component code + @tanstack/react-virtual.
const FleetClusterSwitcher = lazy(() => import("@/components/cluster/FleetClusterSwitcher").then(m => ({ default: m.FleetClusterSwitcher })));
import { reachRow, shortReason, shortWhy } from "@/components/fleet/fleetRows";
import { ShellStatusChip } from "@/components/shared/ShellStatusChip";
import { toggleDockFromButton } from "@/components/terminal/dockFocus";
import { distinctTailMax, MiddleTruncate } from "@/components/ui/MiddleTruncate";
import { Tooltip } from "@/components/ui/Tooltip";
import { useClusterName, useClusterNameOf } from "@/hooks/cluster/useClusterName";
import { useHealthCheck } from "@/hooks/cluster/useHealthCheck";
import { useKnownContext } from "@/hooks/cluster/useKnownContext";
import { alertInboxKey, inboxKey, useProblemInbox } from "@/hooks/cluster/useProblemInbox";
import { useAllowedNamespaces, useContexts, useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useWhoAmI } from "@/hooks/security/usePermissions";
import { t } from "@/i18n";
import { ApiError, DEMO_RESET_EVENT } from "@/lib/api";
import { OPEN_CLUSTER_SWITCHER_EVENT } from "@/lib/app-events";
import { useClusterColor } from "@/lib/cluster-colors";
import { useClusterMarks } from "@/lib/cluster-marks";
import { shortClusterName } from "@/lib/cluster-names";
import { dockKeyHint, keyHere, withKeyHint } from "@/lib/extension-keys";
import { changeDialogOpen, focusOwnsKeys, HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { useListClusters } from "@/lib/list-clusters";
import { matchRank } from "@/lib/match-rank";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { isDockSession, useTerminalStore } from "@/stores/terminalStore";

/** The key that picks a namespace in a list: 0 for all, 1-9 for the favorites. */
function NamespaceKey({ index }: { index: number }) {
  return (
    <kbd className="ml-auto shrink-0 font-mono text-xs tabular-nums text-content-tertiary" title={t("resourceList.namespaceChips.key", { key: index })}>
      {index}
    </kbd>
  );
}

/**
 * Application top bar.
 *
 * Contains the mobile hamburger, connection health indicator, color-coded
 * context pill, namespace selector dropdown, global search trigger (⌘K),
 * terminal toggle, notifications bell, and user avatar. The theme is in the
 * user menu.
 */
/**
 * The arrows from the namespace filter go into the list from the row Enter
 * would take: down to the one after it, up to the one before (the first or
 * the last row when nothing is typed).
 */
function focusNamespaceFrom(list: Element | null | undefined, from: string | undefined, step: 1 | -1) {
  const items = [...(list?.querySelectorAll<HTMLElement>("[data-ns-option]") ?? [])];
  if (items.length === 0) return;
  const at = from === undefined ? -1 : items.findIndex((el) => el.dataset.nsOption === from);
  const next = at < 0 ? (step === 1 ? items[0] : items[items.length - 1]) : items[at + step] ?? items[step === 1 ? 0 : items.length - 1];
  next?.focus();
}

export const TopBar = memo(function TopBar() {
  // Until the server's list of clusters says which one this is, the pill is a skeleton.
  const knownContext = useKnownContext();
  const currentContext = knownContext ?? "";
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const isPanelOpen = useTerminalStore((s) => s.isPanelOpen);
  // Hidden, the dock's tabs keep running; the button says how many there are.
  const dockTabs = useTerminalStore((s) => s.sessions.filter(isDockSession).length);
  const notificationsPanelOpen = useAppStore((s) => s.notificationsPanelOpen);
  const setNotificationsPanelOpen = useAppStore((s) => s.setNotificationsPanelOpen);
  const impersonation = useAppStore((s) => s.impersonation);
  const demoActive = useAppStore((s) => s.demoActive);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const isMobile = useIsMobile();

  // After a switch, placeholder data is the last cluster's namespaces: not this one's.
  const { data: namespacesData, error: namespacesError, isPlaceholderData: namespacesStale } = useNamespaces();
  const namespaces = namespacesStale ? undefined : namespacesData;
  const namespacesForbidden = namespacesError instanceof ApiError && namespacesError.status === 403;
  const allowedNamespaces = useAllowedNamespaces();
  const setAllowedNamespaces = useAppStore((s) => s.setAllowedNamespaces);
  // The badge counts problems that started since you last looked.
  const { rows: problemRows, alerts: problemAlerts, unseen } = useProblemInbox();
  const newProblems = unseen.size;
  const newErrors = useMemo(() => problemRows.some((r) => r.summary.tone === "error" && unseen.has(inboxKey(r)))
    || problemAlerts.some((a) => a.tone === "error" && unseen.has(alertInboxKey(a))), [problemRows, problemAlerts, unseen]);

  // Connection health - shared React Query key with StatusBar
  const { data: connHealth, isError: connError } = useHealthCheck();
  const isConnected = connHealth?.healthy === true && !connError;
  // Before the first check answers nothing has failed: a gray dot, not a red one.
  const connecting = connHealth === undefined && !connError;
  // A slow cluster isn't down: amber, as the status chip and the Clusters page have it.
  const slowCluster = !isConnected && connHealth?.reason === "cluster" && connHealth.why?.reason === "slow";
  // One that answers but refuses its credentials stays connected, in amber, saying why.
  const refused = isConnected && connHealth.why ? shortWhy(connHealth.why) : undefined;
  const dot = refused ? "bg-status-warning" : isConnected ? "bg-status-success" : connecting ? "bg-content-tertiary animate-pulse" : slowCluster ? "bg-status-warning animate-pulse" : "bg-status-error animate-pulse";
  // Why the cluster can't be used, as the Clusters page says it: "Plugin not installed", "Slow to answer".
  const clusterWhy = refused ?? (!isConnected && connHealth?.reason === "cluster" ? (connHealth.why ? shortWhy(connHealth.why) : shortReason(reachRow(knownContext ?? "", undefined))) : undefined);
  const dotLabel = refused ?? (isConnected ? t("topBar.connectedToCluster") : connecting ? t("topBar.connecting") : clusterWhy ?? t("topBar.connectionLost"));


  const [fleetSwitcherOpen, setFleetSwitcherOpen] = useState(false);
  // The palette opening closes the switcher, as ⌘⇧K closes the palette.
  const paletteOpen = useAppStore((s) => s.commandPaletteOpen);
  useOnChange(paletteOpen, (open) => { if (open) setFleetSwitcherOpen(false); });
  const [nsOpen, setNsOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [nsFilter, setNsFilter] = useState("");
  const nsRef = useRef<HTMLDivElement>(null);
  const fleetTriggerRef = useRef<HTMLButtonElement>(null);
  const nsInputRef = useRef<HTMLInputElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeShellChrome = useCallback(() => {
    setFleetSwitcherOpen(false);
    setNsOpen(false);
    setUserMenuOpen(false);
    setNsFilter("");
    setNotificationsPanelOpen(false);
    setCommandPaletteOpen(false);
    setShortcutsModalOpen(false);
    setSidebarOpen(false);
    previousFocusRef.current = null;
  }, [setCommandPaletteOpen, setNotificationsPanelOpen, setShortcutsModalOpen, setSidebarOpen]);

  // Fetch current user identity for the avatar
  const { data: whoami } = useWhoAmI();
  const userInitial = getUserInitial(whoami?.user);
  const serverReadOnly = whoami?.readOnly === true;
  const marks = useClusterMarks();
  const showHeaderAccessBadge = !isMobile && (!!impersonation || demoActive);

  // Fleet switcher hotkey: ⌘⇧K on a Mac, Ctrl+Shift+K elsewhere
  useEffect(() => {
    function handleFleetKey(e: KeyboardEvent) {
      if (isAppModAt(e) && e.shiftKey && e.key === 'K') {
        e.preventDefault();
        // Not over a dialog that holds a change, which would go to the cluster
        // picked; from the palette, as its >cluster switcher row does.
        if (changeDialogOpen()) return;
        const app = useAppStore.getState();
        if (app.commandPaletteOpen) app.setCommandPaletteOpen(false);
        setFleetSwitcherOpen(true);
      }
    }
    // The palette's >cluster switcher.
    const openSwitcher = () => setFleetSwitcherOpen(true);
    window.addEventListener('keydown', handleFleetKey);
    window.addEventListener(OPEN_CLUSTER_SWITCHER_EVENT, openSwitcher);
    return () => {
      window.removeEventListener('keydown', handleFleetKey);
      window.removeEventListener(OPEN_CLUSTER_SWITCHER_EVENT, openSwitcher);
    };
  }, []);

  useEffect(() => {
    window.addEventListener(DEMO_RESET_EVENT, closeShellChrome);
    return () => window.removeEventListener(DEMO_RESET_EVENT, closeShellChrome);
  }, [closeShellChrome]);

  // Close dropdowns on outside click
  useEffect(() => {
    if (!nsOpen && !userMenuOpen) return;
    // Capture the element that was focused when any dropdown opened
    if (!previousFocusRef.current) {
      previousFocusRef.current = document.activeElement as HTMLElement;
    }
    function handlePointerDown(e: PointerEvent) {
      if (nsOpen && nsRef.current && !nsRef.current.contains(e.target as Node)) {
        setNsOpen(false);
        setNsFilter("");
      }
      if (userMenuOpen && userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [nsOpen, userMenuOpen]);

  // Restore focus when all dropdowns close
  useEffect(() => {
    if (!nsOpen && !userMenuOpen && previousFocusRef.current) {
      previousFocusRef.current.focus();
      previousFocusRef.current = null;
    }
  }, [nsOpen, userMenuOpen]);

  // Auto-focus ns search when opened
  useEffect(() => {
    if (nsOpen) nsInputRef.current?.focus();
  }, [nsOpen]);

  // Listen for global `n` key to open namespace picker, except in a view
  // whose n is its own (the log viewer's next match).
  useEffect(() => {
    const handleOpenNs = () => { if (focusOwnsKeys()) return; setNsOpen(true); setNsFilter(""); };
    window.addEventListener("kubeglass:open-namespace-picker", handleOpenNs);
    return () => window.removeEventListener("kubeglass:open-namespace-picker", handleOpenNs);
  }, []);

  const pinnedNamespaces = useAppStore((s) => s.pinnedNamespaces);
  const pinNamespace = useAppStore((s) => s.pinNamespace);
  const unpinNamespace = useAppStore((s) => s.unpinNamespace);

  const pinnedSet = useMemo(() => new Set(pinnedNamespaces), [pinnedNamespaces]);
  // The favorites (starred, then recent) come first, numbered as keys 1-9 pick them in lists.
  const favorites = useNamespaceFavorites();
  const favoriteIndex = useMemo(() => new Map(favorites.map((ns, i) => [ns, i])), [favorites]);

  // Typed, the best matches come first (the name itself, then names that
  // start with it), the favorites first among equals: Enter takes the first.
  const filteredNamespaces = useMemo(() => {
    const all = namespaces ?? [];
    const query = nsFilter.trim().toLowerCase();
    const filtered = query
      ? all.filter((ns: { metadata?: { name?: string } }) => ns.metadata?.name?.toLowerCase().includes(query))
      : all;
    const rank = (n: string) => favoriteIndex.get(n) ?? favorites.length;
    return [...filtered].sort((a, b) => {
      const x = a.metadata?.name ?? "";
      const y = b.metadata?.name ?? "";
      return matchRank(x, query) - matchRank(y, query) || rank(x) - rank(y);
    });
  }, [namespaces, nsFilter, favoriteIndex, favorites.length]);
  // "All namespaces" stays while the filter could mean it.
  const nsQuery = nsFilter.trim().toLowerCase();
  const showAllNamespaces = !nsQuery || t("common.allNamespaces").toLowerCase().includes(nsQuery);
  // What Enter in the filter takes, once something is typed: the best match,
  // a namespace before "All namespaces" when both match as well.
  const nsHighlight = useMemo(() => {
    if (!nsQuery) return undefined;
    const best = filteredNamespaces[0]?.metadata?.name;
    const allRank = showAllNamespaces ? matchRank(t("common.allNamespaces"), nsQuery) : Infinity;
    return best !== undefined && matchRank(best, nsQuery) <= allRank ? best : showAllNamespaces ? "all" : undefined;
  }, [nsQuery, filteredNamespaces, showAllNamespaces]);

  const addAllowedNamespace = useCallback((name: string) => {
    setAllowedNamespaces(currentContext, [...allowedNamespaces, name]);
    setCurrentNamespace(name);
    setNsOpen(false);
    setNsFilter("");
  }, [allowedNamespaces, currentContext, setAllowedNamespaces, setCurrentNamespace]);

  const isNamespaceSheetOpen = isMobile && nsOpen;
  const namespaceSheetRef = useFocusTrap<HTMLDivElement>(isNamespaceSheetOpen);
  const mobileNamespaceListId = useId();

  const closeNamespacePicker = useCallback(() => {
    setNsOpen(false);
    setNsFilter("");
  }, []);

  useEffect(() => {
    if (!isNamespaceSheetOpen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeNamespacePicker();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [closeNamespacePicker, isNamespaceSheetOpen]);

  const contextColor = useClusterColor();
  // A name the user or Headlamp gave the cluster; the context name is the tooltip.
  const { name: shownName, renamed } = useClusterName(currentContext);
  const nameOf = useClusterNameOf();
  const { data: knownContexts } = useContexts();
  // The pill shows a cloud context's cluster part ("prod-payments" of an EKS ARN), and keeps as much
  // of the name's end as tells it from the other clusters'. Its label and tooltip have all of it.
  const { pillName, tailMax } = useMemo(() => {
    const contextNames = (knownContexts ?? []).map((c) => c.name);
    const name = renamed ? shownName : shortClusterName(shownName, contextNames);
    const others = contextNames.map((c) => { const n = nameOf(c); return n.renamed ? n.name : shortClusterName(n.name, contextNames); });
    return { pillName: name, tailMax: distinctTailMax(name, others) };
  }, [shownName, renamed, knownContexts, nameOf]);
  // Lists also show the clusters picked in the switcher: the pill says how many more (on a phone, its name only: there is no room).
  const listsAlso = useListClusters().others.length;
  // The pill's name starts with what it shows, in its order (WCAG 2.5.3): the cluster's name, the
  // whole of it when the pill shows its cluster part, how many more clusters lists show, and production.
  const pillShows = `${pillName}${pillName !== shownName ? ` (${shownName})` : ""}${listsAlso ? ` +${listsAlso}` : ""}`;
  const pillLabel = [
    t(marks.production ? "topBar.clusterPillProduction" : "topBar.clusterPill", { name: pillShows }),
    clusterWhy,
    listsAlso ? t("topBar.listsAlsoShow", { count: listsAlso }) : undefined,
  ].filter(Boolean).join(". ");
  const namespaceShown = currentNamespace === "all" ? t("common.allNamespaces") : currentNamespace;
  const namespaceCount = namespaces?.length ?? 0;
  const listsBadge = listsAlso > 0 && (
    <span className="shrink-0 rounded border px-1 text-xs font-semibold leading-4 tabular-nums" style={{ borderColor: contextColor.border }} aria-hidden="true">
      +{listsAlso}
    </span>
  );

  return (
    <header data-view-transition="topbar" className="@container flex items-center h-12 px-2 md:px-4 border-b border-border bg-surface shrink-0 gap-1.5 md:gap-3 relative z-30">
      {/* Mobile: menu, then cluster and namespace. The brand and the live
          chip don't fit at 390px: the connection dot stands in for the chip. */}
      {isMobile && (
        <button
          // The drawer gives the focus back to it (Sidebar's SIDEBAR_MENU_BUTTON_ID).
          id="sidebar-menu-button"
          // The tour's sidebar step, while the drawer is closed.
          data-tour="sidebar"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          className="inline-flex items-center justify-center w-10 h-10 -ml-1 rounded-md text-content-secondary hover:bg-surface-inset active:bg-surface-inset transition-colors cursor-pointer shrink-0"
          title={sidebarOpen ? t("topBar.closeMenu") : t("topBar.openMenu")}
          aria-label={sidebarOpen ? t("topBar.closeMenu") : t("topBar.openMenu")}
          aria-expanded={sidebarOpen}
        >
          {sidebarOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
        </button>
      )}

      {isMobile && (
        <div className="flex min-w-0 shrink items-center gap-1">
          <span
            className={cn(
              "ml-1 w-2 h-2 rounded-full shrink-0",
              dot
            )}
            role="status"
            aria-label={refused ?? (isConnected ? t("common.connected") : connecting ? t("topBar.connecting") : clusterWhy ?? t("common.disconnected"))}
            title={clusterWhy}
          />
          {!knownContext ? (
            <span className="kg-skeleton inline-block h-7 w-24" role="status" aria-label={t("overview.loadingCluster")} />
          ) : (
            <button
              ref={fleetTriggerRef}
              onClick={() => setFleetSwitcherOpen(true)}
              className="inline-flex min-w-16 max-w-[10rem] items-center gap-1 overflow-hidden rounded-md border px-1.5 py-1 text-xs font-medium transition-colors cursor-pointer"
              style={{ background: contextColor.bg, borderColor: `${contextColor.border}40`, color: contextColor.text }}
              aria-label={pillLabel}
              aria-haspopup="dialog"
            >
              {marks.production && <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />}
              {/* Cut in the middle: two clusters of one account differ at the end ("…-us-east-1", "…-eu-west-1"). */}
              <span className="min-w-0 overflow-hidden" title={currentContext}><MiddleTruncate text={pillName} max={tailMax} /></span>
            </button>
          )}
        </div>
      )}

      {/* Offline is worth the space where there is some; at a phone's width the
          cluster's name needs it, and the dot says it, with why in its label. */}
      {isMobile && !isConnected && !connecting && <ShellStatusChip className="hidden shrink-0 sm:inline-flex" />}

      {/* "All" is never cut short: the cluster's name, which has a tooltip, gives way instead. Another
          namespace's name gives way first, down to a few letters: which cluster this is matters more. */}
      {isMobile && (
        <button
          onClick={() => { setNsOpen(true); setNsFilter(""); }}
          className={cn(
            "inline-flex items-center gap-1 h-8 max-w-[6.5rem] rounded-md border border-border-secondary px-2 text-xs font-medium text-content-secondary hover:text-content active:bg-surface-inset transition-colors cursor-pointer",
            currentNamespace === "all" ? "shrink-0" : "min-w-[3.5rem] shrink-[4]",
          )}
          aria-label={t("topBar.namespaceLabel", { namespace: currentNamespace === "all" ? t("common.allNamespaces") : currentNamespace })}
          title={t("topBar.namespaceEverywhereKey")}
          aria-controls={mobileNamespaceListId}
          aria-haspopup="dialog"
          aria-expanded={nsOpen}
        >
          <span className="truncate">{currentNamespace === "all" ? t("common.all") : currentNamespace}</span>
          <ChevronDown className="w-3 h-3 shrink-0 opacity-50" aria-hidden="true" />
        </button>
      )}

      {/* Context pill - color-coded per cluster (desktop only). When the bar is
          short of room it gives way first, down to about 96 px. */}
      {!isMobile && (
      <div className="flex min-w-24 shrink-100 items-center gap-2 relative">
        {!knownContext ? (
          <span className="kg-skeleton inline-block h-7 w-36" role="status" aria-label={t("overview.loadingCluster")} />
        ) : (
        <button
          ref={fleetTriggerRef}
          onClick={() => setFleetSwitcherOpen(true)}
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-1.5 h-7 rounded-md text-xs font-semibold transition-colors cursor-pointer",
            "border pl-0 pr-2.5",
          )}
          style={{
            background: contextColor.bg,
            borderColor: `${contextColor.border}40`,
            color: contextColor.text,
          }}
          aria-label={pillLabel}
          aria-haspopup="dialog"
        >
          <span
            className={cn("ml-2.5 h-2 w-2 shrink-0 rounded-full", dot)}
            role="status"
            aria-label={dotLabel}
            title={dotLabel}
          />
          <span className="min-w-0 max-w-60" title={currentContext}><MiddleTruncate text={pillName} max={tailMax} /></span>
          {/* Spaces between the pill's words in its text, as on screen: the name has to contain them (WCAG 2.5.3). */}
          {listsBadge && <>{" "}{listsBadge}</>}
          {" "}
          {marks.production && (
            // In the pill's own colors: red is for what is failing.
            <span className="ml-0.5 inline-flex shrink-0 items-center gap-0.5 rounded border px-1 text-xs font-semibold leading-4" style={{ borderColor: contextColor.border }}>
              <ShieldAlert className="size-2.5" aria-hidden="true" />
              {/* Narrow, the shield alone; the button's name says production. */}
              <span className="hidden @5xl:inline" aria-hidden="true">{t("topBar.production")}</span>
            </span>
          )}
          <ChevronDown className="w-3 h-3 shrink-0 opacity-50" aria-hidden="true" />
          <span className="sr-only">{t("topBar.switchCluster")}</span>
        </button>
        )}
      </div>
      )}

      {serverReadOnly ? (
        <span
          className="hidden sm:inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-inset px-2 text-xs font-medium text-content-secondary"
          title={t("topBar.readOnlyHint")}
        >
          <Eye className="h-3 w-3" aria-hidden="true" />
          {t("topBar.readOnly")}
        </span>
      ) : marks.readOnly && (
        <Link
          to="/clusters"
          className="hidden sm:inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-inset px-2 text-xs font-medium text-content-secondary hover:text-content"
          title={t("topBar.markedReadOnlyHint", { cluster: currentContext })}
        >
          <Eye className="h-3 w-3" aria-hidden="true" />
          {t("topBar.readOnly")}
        </Link>
      )}

      {/* Namespace selector (desktop and tablet) */}
      {!isMobile && (
      <div className="hidden md:flex min-w-20 items-center relative" ref={nsRef}>
        <button
          onClick={() => { setNsOpen((o) => !o); setNsFilter(""); }}
          data-namespace-selector="true"
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 h-7 px-2.5 rounded-md border border-border-secondary text-xs font-medium text-content hover:bg-surface-inset transition-colors cursor-pointer"
          // With the count it shows (WCAG 2.5.3).
          aria-label={namespaceCount > 0 ? t("topBar.namespaceLabelCount", { namespace: namespaceShown, count: namespaceCount }) : t("topBar.namespaceLabel", { namespace: namespaceShown })}
          title={t("topBar.namespaceEverywhereKey")}
          aria-expanded={nsOpen}
        >
          <span className="hidden shrink-0 @5xl:inline text-content-tertiary">{t("common.namespace")}</span>
          {" "}
          <span className="min-w-0 max-w-36 truncate">{namespaceShown}</span>
          {namespaceCount > 0 && (
            <>
              {" "}
              <span className="shrink-0 text-xs tabular-nums text-content-tertiary">{namespaceCount}</span>
            </>
          )}
          <ChevronDown className={cn("w-3 h-3 shrink-0 opacity-50 transition-transform", nsOpen && "rotate-180")} />
        </button>

        {nsOpen && (
          <div className="kg-dropdown top-full left-0 mt-1 w-64 animate-fade-in">
            <div className="px-2 py-1.5 border-b border-border">
              <div className="relative">
                <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-content-tertiary" />
                <input
                  ref={nsInputRef}
                  type="text"
                  value={nsFilter}
                  onChange={(e) => setNsFilter(e.target.value)}
                  placeholder={t("topBar.searchNamespacesPlaceholder")}
                  aria-label={t("topBar.searchNamespaces")}
                  aria-controls="ns-listbox"
                  className="w-full pl-7 pr-2 py-1 text-xs bg-transparent outline-none focus-visible:ring-1 focus-visible:ring-border-focus text-content placeholder:text-content-tertiary"
                  aria-describedby="ns-picks"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") { e.preventDefault(); setNsOpen(false); setNsFilter(""); }
                    // Enter takes the first match; a namespace the list doesn't have, typed in full, is used as the row under the field offers.
                    if (e.key === "Enter" && nsHighlight) {
                      e.preventDefault();
                      setCurrentNamespace(nsHighlight);
                      setNsOpen(false);
                      setNsFilter("");
                      return;
                    }
                    const typed = e.key === "Enter" ? namespaceToAdd(nsFilter, namespacesForbidden, allowedNamespaces.length > 0, filteredNamespaces.length) : undefined;
                    if (typed) {
                      e.preventDefault();
                      addAllowedNamespace(typed);
                    }
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const listbox = (e.target as HTMLElement).closest('.kg-dropdown')?.querySelector('[id="ns-listbox"]');
                      focusNamespaceFrom(listbox, nsHighlight, e.key === "ArrowDown" ? 1 : -1);
                    }
                  }}
                />
              </div>
            </div>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- arrow keys move between the namespace buttons in the list */}
            <div className="max-h-64 overflow-y-auto py-1" id="ns-listbox" role="group" tabIndex={-1} aria-label={t("topBar.namespaces")} onKeyDown={(e) => {
              // Closes the picker only, not the page under it as well.
              if (e.key === "Escape") { e.preventDefault(); setNsOpen(false); setNsFilter(""); nsInputRef.current?.focus(); }
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const items = Array.from((e.currentTarget).querySelectorAll<HTMLElement>("[data-ns-option]"));
                const idx = items.indexOf(e.target as HTMLElement);
                const next = e.key === "ArrowDown" ? items[idx + 1] ?? items[0] : items[idx - 1] ?? items[items.length - 1];
                next?.focus();
              }
            }}>
              {showAllNamespaces && (
              <button
                onClick={() => { setCurrentNamespace("all"); setNsOpen(false); setNsFilter(""); }}
                data-ns-option="all"
                data-highlighted={nsHighlight === "all" || undefined}
                aria-current={currentNamespace === "all" || undefined}
                className={cn(
                  "w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-surface-inset transition-colors cursor-pointer data-[highlighted]:bg-surface-inset",
                  currentNamespace === "all" && "bg-accent-subtle/50 text-accent font-medium"
                )}
              >
                <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", currentNamespace === "all" ? "bg-accent" : "bg-border")} />
                {t("common.allNamespaces")}
                <NamespaceKey index={0} />
              </button>
              )}
              {filteredNamespaces.map((ns: { metadata?: { name?: string } }, idx: number) => {
                const name = ns.metadata?.name ?? "";
                const isCurrent = name === currentNamespace;
                const isPinned = pinnedSet.has(name);
                const fav = favoriteIndex.get(name);
                // A line between the favorites and the rest
                const prevName = idx > 0 ? (filteredNamespaces[idx - 1]?.metadata?.name ?? "") : "";
                const showDivider = idx > 0 && fav === undefined && favoriteIndex.has(prevName);
                return (
                  <div key={name}>
                    {showDivider && <div className="mx-2 my-1 border-t border-border" />}
                    <div className="group flex items-center">
                      <button
                        onClick={() => { setCurrentNamespace(name); setNsOpen(false); setNsFilter(""); }}
                        data-ns-option={name}
                        data-highlighted={nsHighlight === name || undefined}
                        aria-current={isCurrent || undefined}
                        className={cn(
                          "flex-1 flex items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-surface-inset transition-colors cursor-pointer font-mono data-[highlighted]:bg-surface-inset",
                          isCurrent && "bg-accent-subtle/50 text-accent font-semibold"
                        )}
                      >
                        <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", isCurrent ? "bg-accent" : "bg-border")} />
                        <span className="truncate">{name}</span>
                        {fav !== undefined && <NamespaceKey index={fav + 1} />}
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isPinned) {
                            unpinNamespace(name);
                          } else {
                            pinNamespace(name);
                          }
                        }}
                        className={cn(
                          "shrink-0 p-1.5 mr-1 rounded transition-colors",
                          isPinned
                            ? "text-accent-amber hover:text-accent-amber"
                            : "text-transparent group-hover:text-content-tertiary focus-visible:text-content-tertiary hover:!text-accent-amber"
                        )}
                        aria-label={isPinned ? t("topBar.unpinNamespace", { name }) : t("topBar.pinNamespace", { name })}
                      >
                        <Star className={cn("w-3 h-3", isPinned && "fill-current")} />
                      </button>
                    </div>
                  </div>
                );
              })}
              <NamespacePickerFallback
                filter={nsFilter}
                forbidden={namespacesForbidden}
                limited={allowedNamespaces.length > 0}
                matches={filteredNamespaces.length}
                onAdd={addAllowedNamespace}
              />
            </div>
            <span id="ns-picks" className="sr-only" role="status">{nsHighlight ? t("topBar.enterPicks", { name: nsHighlight === "all" ? t("common.allNamespaces") : nsHighlight }) : ""}</span>
          </div>
        )}
      </div>
      )}

      {isMobile && nsOpen && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/40 md:hidden"
            aria-hidden="true"
            onClick={closeNamespacePicker}
          />
          <div
            ref={namespaceSheetRef}
            className="fixed inset-x-0 bottom-0 z-50 max-h-[75vh] overflow-hidden rounded-t-2xl border-t border-border bg-surface shadow-2xl md:hidden animate-slide-up-full"
            role="dialog"
            aria-modal="true"
            aria-label={t("topBar.selectNamespace")}
            {...{ [HOLDS_NO_CHANGE]: "" }}
            aria-describedby="mobile-namespace-picker-description"
          >
            <div className="flex justify-center py-2" aria-hidden="true">
              <div className="h-1 w-8 rounded-full bg-content-tertiary/30" />
            </div>
            <div className="px-4 pb-3">
              <div className="mb-2 flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-content">{t("common.namespace")}</div>
                  <div id="mobile-namespace-picker-description" className="text-xs text-content-tertiary">{t("topBar.namespaceEverywhere")}</div>
                </div>
                <button
                  onClick={closeNamespacePicker}
                  className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-content-secondary hover:bg-surface-inset active:bg-surface-inset transition-colors cursor-pointer"
                  aria-label={t("topBar.closeNamespacePicker")}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="relative rounded-xl border border-border bg-surface-inset px-3">
                <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-content-tertiary" />
                <input
                  ref={nsInputRef}
                  type="text"
                  value={nsFilter}
                  onChange={(e) => setNsFilter(e.target.value)}
                  placeholder={t("topBar.searchNamespacesPlaceholder")}
                  aria-label={t("topBar.searchNamespaces")}
                  aria-controls={mobileNamespaceListId}
                  className="h-11 w-full bg-transparent pl-7 pr-2 text-sm outline-none placeholder:text-content-tertiary"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      closeNamespacePicker();
                    }
                    if (e.key === "Enter" && nsHighlight) {
                      e.preventDefault();
                      setCurrentNamespace(nsHighlight);
                      closeNamespacePicker();
                      return;
                    }
                    const typed = e.key === "Enter" ? namespaceToAdd(nsFilter, namespacesForbidden, allowedNamespaces.length > 0, filteredNamespaces.length) : undefined;
                    if (typed) {
                      e.preventDefault();
                      addAllowedNamespace(typed);
                      closeNamespacePicker();
                    }
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      focusNamespaceFrom(document.getElementById(mobileNamespaceListId), nsHighlight, e.key === "ArrowDown" ? 1 : -1);
                    }
                  }}
                />
              </div>
            </div>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- arrow keys move between the namespace buttons in the list */}
            <div
              className="max-h-[50vh] overflow-y-auto pb-[max(0.75rem,env(safe-area-inset-bottom))]"
              id={mobileNamespaceListId}
              role="group"
              tabIndex={-1}
              aria-label={t("topBar.namespaces")}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeNamespacePicker();
                  nsInputRef.current?.focus();
                }
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-ns-option]"));
                  const idx = items.indexOf(e.target as HTMLElement);
                  const next = e.key === "ArrowDown"
                    ? items[idx + 1] ?? items[0]
                    : items[idx - 1] ?? items[items.length - 1];
                  next?.focus();
                }
              }}
            >
              {showAllNamespaces && (
              <button
                onClick={() => { setCurrentNamespace("all"); closeNamespacePicker(); }}
                data-ns-option="all"
                data-highlighted={nsHighlight === "all" || undefined}
                aria-current={currentNamespace === "all" || undefined}
                className={cn(
                  "flex w-full items-center gap-2 px-4 py-3 text-left text-sm transition-colors cursor-pointer hover:bg-surface-inset data-[highlighted]:bg-surface-inset",
                  currentNamespace === "all" && "bg-accent-subtle/50 text-accent font-medium"
                )}
              >
                <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", currentNamespace === "all" ? "bg-accent" : "bg-border")} />
                {t("common.allNamespaces")}
              </button>
              )}
              {filteredNamespaces.map((ns: { metadata?: { name?: string } }, idx: number) => {
                const name = ns.metadata?.name ?? "";
                const isCurrent = name === currentNamespace;
                const isPinned = pinnedSet.has(name);
                const prevName = idx > 0 ? (filteredNamespaces[idx - 1]?.metadata?.name ?? "") : "";
                const showDivider = idx > 0 && !favoriteIndex.has(name) && favoriteIndex.has(prevName);
                return (
                  <div key={name}>
                    {showDivider && <div className="mx-4 my-1 border-t border-border" />}
                    <div className="group flex items-center">
                      <button
                        onClick={() => { setCurrentNamespace(name); closeNamespacePicker(); }}
                        data-ns-option={name}
                        data-highlighted={nsHighlight === name || undefined}
                        aria-current={isCurrent || undefined}
                        className={cn(
                          "flex flex-1 items-center gap-2 px-4 py-3 text-left text-sm font-mono transition-colors cursor-pointer hover:bg-surface-inset data-[highlighted]:bg-surface-inset",
                          isCurrent && "bg-accent-subtle/50 text-accent font-semibold"
                        )}
                      >
                        <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", isCurrent ? "bg-accent" : "bg-border")} />
                        <span className="truncate">{name}</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isPinned) {
                            unpinNamespace(name);
                          } else {
                            pinNamespace(name);
                          }
                        }}
                        className={cn(
                          "mr-3 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors cursor-pointer",
                          isPinned ? "text-accent-amber" : "text-content-tertiary hover:text-accent-amber"
                        )}
                        aria-label={isPinned ? t("topBar.unpinNamespace", { name }) : t("topBar.pinNamespace", { name })}
                      >
                        <Star className={cn("w-3.5 h-3.5", isPinned && "fill-current")} />
                      </button>
                    </div>
                  </div>
                );
              })}
              <NamespacePickerFallback
                filter={nsFilter}
                forbidden={namespacesForbidden}
                limited={allowedNamespaces.length > 0}
                matches={filteredNamespaces.length}
                onAdd={addAllowedNamespace}
                size="md"
              />
            </div>
          </div>
        </>
      )}

      {fleetSwitcherOpen && (
        <Suspense fallback={null}>
          <FleetClusterSwitcher
            open={true}
            onClose={() => setFleetSwitcherOpen(false)}
            triggerRef={fleetTriggerRef}
          />
        </Suspense>
      )}

      <div className="flex-1" />

      {/* Search trigger - primary navigation surface. A box with its shortcut
          when the bar has room, an icon when it doesn't (and on phones). */}
      {isMobile ? (
        <button
          data-tour="command-palette"
          onClick={() => setCommandPaletteOpen(true)}
          className="inline-flex shrink-0 items-center justify-center w-10 h-10 rounded-md text-content-secondary hover:bg-surface-inset transition-colors cursor-pointer"
          aria-label={t("topBar.searchLabelKey", { key: keyHere("Mod-K") })}
          title={t("topBar.searchTitle")}
        >
          <Search className="w-4 h-4" />
        </button>
      ) : (
        <button
          data-tour="command-palette"
          onClick={() => setCommandPaletteOpen(true)}
          className={cn(
            "inline-flex shrink-0 items-center justify-center size-8 rounded-md text-content-secondary",
            "hover:bg-surface-inset hover:text-content transition-colors cursor-pointer",
            "@5xl:h-8 @5xl:min-w-[8.5rem] @5xl:basis-60 @5xl:grow-2 @5xl:shrink @5xl:max-w-xl @5xl:justify-start @5xl:gap-2 @5xl:px-3",
            "@5xl:bg-surface-inset @5xl:border @5xl:border-border @5xl:hover:border-border-secondary",
          )}
          aria-label={t("topBar.searchLabelKey", { key: keyHere("Mod-K") })}
          title={t("topBar.searchTitle")}
        >
          <Search className="size-4 shrink-0 @5xl:size-3.5" />
          <span className="hidden flex-1 text-left text-xs truncate @5xl:inline">{t("topBar.searchPlaceholder")}</span>
          {" "}
          <kbd className="hidden @5xl:inline-flex items-center gap-0.5 rounded border border-border bg-surface px-1.5 py-[1px] text-xs font-medium text-content-secondary">
            {keyHere("Mod-K")}
          </kbd>
        </button>
      )}

      {/* Right actions */}
      <div className="flex items-center gap-0.5 md:gap-1 shrink-0">
        {/* Keyboard shortcuts hint (desktop only) */}
        {!isMobile && (
        <Tooltip content={t("topBar.shortcutsTitle")} placement="bottom-end" className="hidden xl:inline-flex">
        <button
          onClick={() => useAppStore.getState().setShortcutsModalOpen(true)}
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
          aria-label={t("topBar.shortcuts")}
        >
          <kbd className="text-xs font-mono font-semibold">?</kbd>
        </button>
        </Tooltip>
        )}

        <PortForwardsMenu />

        {/* Terminal toggle (desktop only - no use on mobile; read-only mode has no shells) */}
        {!isMobile && !serverReadOnly && (
        <Tooltip content={withKeyHint(t("topBar.terminal"), "togglePanel")} placement="bottom-end">
        <button
          // Opening puts the focus in the dock; closing leaves it here.
          onClick={(e) => toggleDockFromButton(e.currentTarget)}
          className={cn(
            "relative inline-flex items-center justify-center w-8 h-8 rounded-lg transition-all cursor-pointer",
            isPanelOpen
              ? "bg-accent-muted text-accent"
              : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
          )}
          aria-label={!isPanelOpen && dockTabs > 0 ? `${t("topBar.terminal")}, ${t("dock.tabsOpen", { count: dockTabs })}` : t("topBar.terminal")}
          aria-keyshortcuts={dockKeyHint("togglePanel")?.aria}
          aria-expanded={isPanelOpen}
        >
          <Terminal className="w-4 h-4" />
          {!isPanelOpen && dockTabs > 0 && (
            <span aria-hidden className="absolute -top-1 -right-1 min-w-4.5 h-4.5 px-1 rounded-full bg-accent text-xs leading-none text-accent-contrast font-bold tabular-nums flex items-center justify-center">
              {dockTabs}
            </span>
          )}
        </button>
        </Tooltip>
        )}

        {/* Notifications */}
        <button
          onClick={() => setNotificationsPanelOpen(!notificationsPanelOpen)}
          className={cn(
            "relative inline-flex items-center justify-center rounded-lg transition-all cursor-pointer",
            isMobile ? "w-10 h-10" : "w-8 h-8",
            notificationsPanelOpen
              ? "bg-accent-muted text-accent"
              : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
          )}
          title={t("topBar.notifications")}
          aria-label={newProblems > 0 ? t("topBar.newProblems", { count: newProblems }) : t("topBar.notifications")}
          aria-expanded={notificationsPanelOpen}
        >
          <Bell className="w-4 h-4" />
          {newProblems > 0 && (
            <span className={cn("absolute -top-1 -right-1 min-w-4.5 h-4.5 px-1 rounded-full text-xs leading-none text-accent-contrast font-bold tabular-nums flex items-center justify-center motion-safe:animate-scale-in", newErrors ? "bg-status-error" : "bg-status-warning")}>
              {newProblems > 9 ? "9+" : newProblems}
            </span>
          )}
        </button>

        {showHeaderAccessBadge && (
          <div className="hidden @5xl:flex items-center gap-1">
            <div className="w-px h-5 bg-border mx-1" />
            <RBACScopeBadge />
            <div className="w-px h-5 bg-border mx-1" />
          </div>
        )}

        {/* User avatar + menu */}
        <div className="relative" ref={userMenuRef}>
          <button
            onClick={() => setUserMenuOpen((o) => !o)}
            className={cn(
              "inline-flex items-center justify-center rounded-lg text-xs font-semibold transition-all cursor-pointer",
              isMobile ? "w-10 h-10" : "w-8 h-8",
              userMenuOpen
                ? "bg-accent text-accent-contrast"
                : whoami?.user
                  ? "bg-accent-muted text-accent hover:bg-accent-subtle"
                  : "bg-surface-inset text-content-tertiary hover:bg-surface-inset hover:text-content-secondary border border-border",
            )}
            title={whoami?.user ?? t("common.notConnected")}
            aria-label={whoami?.user ? t("topBar.userMenu", { user: whoami.user }) : t("topBar.userMenuNotConnected")}
            aria-expanded={userMenuOpen}
            aria-haspopup="menu"
          >
            {whoami?.user ? userInitial : <User className="w-3.5 h-3.5" />}
          </button>
          <Suspense fallback={null}>
            <UserMenu open={userMenuOpen} onClose={() => setUserMenuOpen(false)} />
          </Suspense>
        </div>
      </div>
    </header>
  );
});
