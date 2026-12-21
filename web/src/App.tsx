// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Root application component for KubeGlass.
 *
 * Sets up the top-level layout shell (sidebar, top-bar, status-bar,
 * dock) around the page the router matched (its routes are in AppRoutes).
 * Heavy page components are lazy-loaded with `React.lazy`.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, RotateCw } from "lucide-react";
import { lazy, memo, type MouseEvent, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { NavigationType, Outlet, useLocation, useMatches, useNavigationType } from "react-router";

import { useContexts } from "@/hooks/kube-query";
import { t } from "@/i18n";

import { AskAgentDialog } from "./components/ask-agent/AskAgentDialog";
import { ConnectionBanner } from "./components/cluster/ConnectionBanner";
import { EnvironmentBadge } from "./components/cluster/EnvironmentBadge";
import { PaletteLoading } from "./components/command-palette/PaletteLoading";
import { UnreachableCluster } from "./components/dashboard/UnreachableCluster";
import { ListPlacesProvider } from "./components/data-list/listPlaces";
import { ConfirmProvider } from "./components/dialogs/ConfirmDialog";
import type { CreateResourceDialogProps } from "./components/dialogs/CreateResourceDialog";
import { ExtensionCommandDialog } from "./components/extensions/ExtensionCommandDialog";
import { useExtensionHotkeys } from "./components/extensions/useExtensionHotkeys";
import { ImpersonationBanner } from "./components/layout/ImpersonationBanner";
import { KubeconfigCurrentBanner } from "./components/layout/KubeconfigCurrentBanner";
import { Sidebar } from "./components/layout/Sidebar";
import { TopBar } from "./components/layout/TopBar";
import { KubeToaster } from "./components/notifications/Toast";
import { ConnectionRecoveryState } from "./components/shared/ConnectionRecoveryState";
import { ErrorBoundary, MissingCodeBoundary, SectionErrorBoundary } from "./components/shared/ErrorBoundary";
import { NavigationProgress } from "./components/shared/NavigationProgress";
import { PullToRefreshIndicator } from "./components/shared/PullToRefreshIndicator";
import { markRouteCommitted } from "./components/shared/shellNavigationProgressState";
import { SuspenseWithTimeout } from "./components/shared/SuspenseWithTimeout";
import { CapabilityProfileProvider } from "./contexts/CapabilityProfileContext";
import { useClusterSettingsSync } from "./hooks/cluster/useClusterSettingsSync";
import { useContextNamespaceDefault } from "./hooks/cluster/useContextNamespaceDefault";
import { coversPage, pageHandlesConnection, useClusterAnswered, useClusterDataShown, useServerReach } from "./hooks/cluster/useHealthCheck";
import { useKnownContext, usePageCluster } from "./hooks/cluster/useKnownContext";
import { useGitOpsGlobalState } from "./hooks/operations/useGitOpsProviders";
import { useAppWideWatches } from "./hooks/resources/useAppWideWatches";
import { useGlobalKeyboard } from "./hooks/ui/useGlobalKeyboard";
import { useHistoryTrail } from "./hooks/ui/useHistoryTrail";
import { useIsMobile } from "./hooks/ui/useIsMobile";
import { useLeaveBlocker } from "./hooks/ui/useLeaveBlocker";
import { usePullToRefresh } from "./hooks/ui/usePullToRefresh";
import { useUrlScope } from "./hooks/ui/useUrlScope";
import { I18nProvider } from "./i18n";
import { exitDemoMode } from "./lib/api";
import { appStorage } from "./lib/app-storage";
import { useClusterMarks } from "./lib/cluster-marks";
import { useClusterSetup } from "./lib/cluster-setup";
import { lazyPage } from "./lib/lazy-page";
import { matchedNotFound, pageTitle } from "./lib/navigation";
import { currentRouteLoaded } from "./lib/preload-current-route";
import { trackPreviousNamespace } from "./lib/previous-namespace";
import { refreshEverything } from "./lib/refresh";
import { restoreScroll } from "./lib/scroll-restore";
import { followSessionCluster } from "./lib/session-follow";
import { guardLiveShells } from "./lib/terminal/live-shells";
import { cn } from "./lib/utils";
import { SESSION_CONTEXT_EVENT } from "./lib/ws-url";
import { resourceDetailPage, resourceListPage, resourcesRoute } from "./pages/routes";
import { resolveTheme, themeFromAddress, useAppStore } from "./stores/appStore";
import { useFleetStore } from "./stores/fleetStore";
import { isDockSession, useTerminalStore } from "./stores/terminalStore";
// Dialogs that start closed mount the first time they open (OnceOpened), the
// palette as soon as its code has loaded. Their code loads after the first
// page (see afterFirstPage below), so opening one later doesn't wait for it;
// opened sooner, the palette's box from this bundle (PaletteLoading) stands in.
const commandPalette = lazyPage<object>(() => import("./components/command-palette/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const keyboardShortcuts = lazyPage<object>(() => import("./components/dialogs/KeyboardShortcuts").then((m) => ({ default: m.KeyboardShortcuts })));
const createResourceDialog = lazyPage<CreateResourceDialogProps>(() => import("./components/dialogs/CreateResourceDialog").then((m) => ({ default: m.CreateResourceDialog })));
const CommandPalette = commandPalette.Page;
const KeyboardShortcuts = keyboardShortcuts.Page;
const CreateResourceDialog = createResourceDialog.Page;
const ProblemInbox = lazy(() => import("./components/notifications/ProblemInbox").then(m => ({ default: m.ProblemInbox })));
const ProblemAlerts = lazy(() => import("./components/notifications/ProblemAlerts").then(m => ({ default: m.ProblemAlerts })));
const OnboardingTooltips = lazy(() => import("./components/onboarding/OnboardingTooltips").then(m => ({ default: m.OnboardingTooltips })));
const GuidedTour = lazy(() => import("./components/onboarding/GuidedTour").then(m => ({ default: m.GuidedTour })));
const UndoToast = lazy(() => import("./components/notifications/UndoToast").then(m => ({ default: m.UndoToast })));
const TerminalPanel = lazy(() => import("./components/terminal/TerminalPanel").then(m => ({ default: m.TerminalPanel })));

const WhatsNewBanner = lazy(() => import("./components/layout/WhatsNewBanner").then(m => ({ default: m.WhatsNewBanner })));
const UpdateBanner = lazy(() => import("./components/updates/UpdateBanner").then(m => ({ default: m.UpdateBanner })));
const UpdateDialogHost = lazy(() => import("./components/updates/UpdateDialog").then(m => ({ default: m.UpdateDialogHost })));

/**
 * A skip link's click: focus moves to the element with id, without the
 * history entry an in-page link adds, which the router didn't make and so
 * couldn't ask about on Back.
 */
const skipTo = (id: string) => (e: MouseEvent<HTMLAnchorElement>) => {
  const target = document.getElementById(id);
  if (!target) return;
  e.preventDefault();
  target.focus();
};

/** Settles when the browser is idle after the first page has had a second to load its data. */
const afterFirstPage = new Promise<void>((resolve) => {
  const whenIdle = () => ("requestIdleCallback" in window ? window.requestIdleCallback(() => resolve(), { timeout: 3000 }) : resolve());
  void currentRouteLoaded.then(() => setTimeout(whenIdle, 1000));
});

// The dialogs above and the pages people open right after the first one:
// load their code after the first page, so opening them doesn't wait for it.
void afterFirstPage.then(() => {
  for (const code of [commandPalette, keyboardShortcuts, createResourceDialog, resourcesRoute, resourceListPage, resourceDetailPage]) {
    code.load().catch(() => undefined);
  }
});

/** True once the palette's code has loaded after the first page; it then mounts closed, so the first Cmd+K only draws it. */
const paletteLoaded = afterFirstPage.then(() => commandPalette.load()).then(() => true, () => false);

/**
 * Keeps the context shown in the UI in step with the server, which owns the
 * active kube context. Without this the UI shows whatever was last persisted
 * in the browser, even after the server switched clusters.
 */
function useServerContextSync() {
  const { data: contexts, isError, isPlaceholderData } = useContexts();
  // Right after a switch the list is the one from before it, which still
  // names the old cluster as current: following it would switch back.
  const serverContext = isPlaceholderData ? undefined : contexts?.find((c) => c.isCurrent)?.name;
  const shownContext = useAppStore((s) => s.currentContext);
  const loaded = contexts !== undefined || isError;
  // Before the context is set below: it opens in its kubeconfig namespace
  // when none is remembered for it, as kubectl and k9s start there.
  useEffect(() => {
    if (!contexts) return;
    useAppStore.getState().setKubeconfigNamespaces(Object.fromEntries(contexts.flatMap((c) => (c.namespace ? [[c.name, c.namespace]] : []))));
  }, [contexts]);
  useEffect(() => {
    const store = useAppStore.getState();
    if (store.isSwitchingContext) return;
    if (serverContext && serverContext !== shownContext) {
      store.setCurrentContext(serverContext);
    }
    // From here on WebSockets name the cluster, and the server refuses one
    // for another cluster than the session's (lib/ws-url.ts).
    if (loaded && !store.contextConfirmed) store.setContextConfirmed(true);
  }, [serverContext, shownContext, loaded]);
}

/**
 * When the server refuses a socket or a request because this tab's session
 * is on another cluster than the one shown (the cluster was switched in a
 * copy of this tab, the server restarted or replaced the session, or the
 * cluster left the kubeconfig), the tab moves to the session's cluster, so
 * what it shows is what its requests reach.
 */
function useFollowSessionContext() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const follow = (e: Event) => void followSessionCluster(queryClient, (e as CustomEvent<string>).detail);
    window.addEventListener(SESSION_CONTEXT_EVENT, follow);
    return () => window.removeEventListener(SESSION_CONTEXT_EVENT, follow);
  }, [queryClient]);
}

/**
 * Global WebSocket resource watches.
 *
 * Called once at the App level so that pods and events watches stay open
 * across page navigations, eliminating the constant connect/disconnect
 * churn that occurs when individual page components each manage their own
 * WebSocket connections.
 */
function useGlobalWatches() {
  useServerContextSync();
  useFollowSessionContext();
  useContextNamespaceDefault();
  useClusterSettingsSync();
  useActAsReset();
  // Closing or reloading the page while a shell is connected asks first: the shell ends.
  useEffect(() => guardLiveShells(), []);
  // For ":ns -": each cluster's namespace before its current one.
  useEffect(() => trackPreviousNamespace(), []);

  // Pre-warm GitOps provider data (discovery and the ownership index).
  // Data lands in React Query cache - all hooks read from the same cache.
  useGitOpsGlobalState();

  // Once the server has said which cluster this tab is on: opened before,
  // they went out without the cluster and were opened again with it.
  const contextConfirmed = useAppStore((s) => s.contextConfirmed);
  useAppWideWatches(contextConfirmed);
}

/** Refetches everything when "Act As" starts, changes or stops. */
function useActAsReset() {
  const queryClient = useQueryClient();
  const actAs = useAppStore((s) => (s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""));
  const previous = useRef(actAs);
  useEffect(() => {
    if (previous.current === actAs) return;
    previous.current = actAs;
    void queryClient.resetQueries();
  }, [actAs, queryClient]);
}

function RouteCommitSignal({ routeKey }: { routeKey: string }) {
  useLayoutEffect(() => {
    markRouteCommitted(routeKey);
  }, [routeKey]);

  return null;
}

/** Wraps OnboardingTooltips so it can read location without re-rendering siblings. */
function OnboardingTooltipsWrapper() {
  const location = useLocation();
  return <OnboardingTooltips pathname={location.pathname} />;
}

// Overlays sit outside the main render tree so a route change doesn't
// re-render them.

/**
 * What covers the page while it can't show anything, inside `<main>` so the
 * sidebar and top bar stay usable: "Connecting to …" while the first check
 * is on its way (nothing has failed yet, so nothing is red), the unreachable
 * cluster's own screen when only the cluster doesn't answer, and a lost
 * connection when the KubeGlass server stops answering. It goes away by
 * itself when the answers come back.
 *
 * Skipped on Settings and on the Add cluster tab, where people fix the
 * connection.
 */
const DisconnectedOverlay = memo(function DisconnectedOverlay() {
  const { reach, retry, retrying } = useServerReach();
  const serverAnswered = useClusterSetup((s) => s.serverAnswered);
  const answered = useClusterAnswered();
  const dataShown = useClusterDataShown();
  // The cluster being connected to: during a switch, the one switched to.
  const context = useAppStore((s) => (s.isSwitchingContext && s.switchingContextName ? s.switchingContextName : s.currentContext));
  const location = useLocation();

  if (pageHandlesConnection(location.pathname, location.search)) return null;
  if (reach === "connecting" && dataShown) {
    // The page has its objects: it shows, and this says the check goes on.
    return (
      <p role="status" className="pointer-events-none absolute right-3 top-3 z-10 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-1 text-xs text-content-secondary shadow-dropdown">
        <Loader2 className="size-3.5 animate-spin" aria-hidden /> {t("app.connectingTo", { name: context || window.location.host })}
      </p>
    );
  }
  if (!coversPage(reach, answered, dataShown)) return null;
  if (reach === "cluster") {
    return (
      <div className="absolute inset-0 z-10 overflow-auto bg-surface-secondary p-3 md:p-4">
        <UnreachableCluster onRetry={retry} retrying={retrying} />
      </div>
    );
  }
  if (reach === "connecting") {
    return <ConnectionRecoveryState variant="overlay" tone="neutral" title={t("app.connectingTo", { name: serverAnswered && context ? context : window.location.host })} statusLabel={null} />;
  }
  if (reach === "offline") {
    return (
      <ConnectionRecoveryState
        variant="overlay"
        title={t("connectionBanner.offline")}
        description={t("app.offlineDetail")}
        primaryAction={{ label: t("connectionBanner.retryNow"), onClick: retry, icon: RotateCw }}
      />
    );
  }
  return (
    <ConnectionRecoveryState
      variant="overlay"
      title={t("app.lostConnection")}
      description={t("app.lostConnectionDetail", { host: window.location.host })}
      primaryAction={{ label: t("connectionBanner.retryNow"), onClick: retry, icon: RotateCw }}
    />
  );
});

/** Suspense wrapper for overlays - renders nothing while loading (overlays are hidden by default). */
const overlaySuspense = null;

/** An overlay whose code didn't load (after an update) is left out, not the whole app with it; other errors go on up. */
function Optional({ children }: { children: ReactNode }) {
  return <MissingCodeBoundary>{children}</MissingCodeBoundary>;
}

/** Full-screen overlay shown during Kubernetes context switches. */
const ContextSwitchOverlay = memo(function ContextSwitchOverlay() {
  const isSwitching = useAppStore((s) => s.isSwitchingContext);
  const contextName = useAppStore((s) => s.switchingContextName);

  // Auto-dismiss after 5s as a safety net
  useEffect(() => {
    if (!isSwitching) return;
    const timer = setTimeout(() => {
      useAppStore.getState().setContextSwitching(false);
    }, 5000);
    return () => clearTimeout(timer);
  }, [isSwitching]);

  if (!isSwitching) return null;

  return (
    <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-surface/80 backdrop-blur-sm animate-fade-in" role="status">
      <div className="flex flex-col items-center gap-3 text-center">
        <Loader2 className="w-8 h-8 text-accent animate-spin" />
        <div>
          <p className="text-sm font-medium text-content">{t("app.switchingContext")}</p>
          <p className="text-xs text-content-secondary mt-1 font-mono">{contextName}</p>
        </div>
      </div>
    </div>
  );
});

/**
 * Renders a dialog from the first time it opens, and keeps it mounted after
 * that. Until then the app neither runs it nor needs its code at startup.
 * fallback stands in for it while its code loads.
 */
function OnceOpened({ open, fallback = overlaySuspense, children }: { open: boolean; fallback?: ReactNode; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened ? <Suspense fallback={fallback}>{children}</Suspense> : null;
}

const AppOverlays = memo(function AppOverlays() {
  const paletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const [paletteReady, setPaletteReady] = useState(false);
  useEffect(() => {
    let live = true;
    void paletteLoaded.then((ok) => { if (live && ok) setPaletteReady(true); });
    return () => { live = false; };
  }, []);
  const shortcutsOpen = useAppStore((s) => s.shortcutsModalOpen);
  return (
    <>
      {/* Eagerly loaded - always visible */}
      <KubeToaster />
      <ConfirmProvider />
      <ExtensionCommandDialog />
      <AskAgentDialog />
      {/* Dialogs that start closed */}
      <OnceOpened open={paletteOpen || paletteReady} fallback={<PaletteLoading />}><CommandPalette /></OnceOpened>
      <OnceOpened open={shortcutsOpen}><KeyboardShortcuts /></OnceOpened>
      {/* Lazy overlays - they watch for work while hidden, so they mount at once */}
      <Suspense fallback={overlaySuspense}>
        <Optional><ProblemInbox /></Optional>
        <Optional><ProblemAlerts /></Optional>
        <Optional><OnboardingTooltipsWrapper /></Optional>
        <Optional><GuidedTour /></Optional>
        <Optional><UndoToast /></Optional>
      </Suspense>
    </>
  );
});

/**
 * Primary application shell.
 *
 * Renders the Chrome (sidebar, top-bar, status-bar), the terminal
 * panel, and the matched page in an `<Outlet>`.
 * Overlays are rendered via the memoized `AppOverlays` component.
 */
export default function App() {
  useGlobalWatches();

  const queryClient = useQueryClient();
  const [globalCreateResourceOpen, setGlobalCreateResourceOpen] = useState(false);
  const [globalCreateResourceTemplate, setGlobalCreateResourceTemplate] = useState<string | undefined>(undefined);
  const locale = useAppStore((s) => s.locale);
  const demoActive = useAppStore((s) => s.demoActive);
  const { production } = useClusterMarks();
  const isMobile = useIsMobile();
  const sidebarShown = useAppStore((s) => !isMobile || s.sidebarOpen);
  const isPanelOpen = useTerminalStore((s) => s.isPanelOpen);
  const hasDockTabs = useTerminalStore((s) => s.sessions.some(isDockSession));
  const isFullscreen = useTerminalStore((s) => s.isFullscreen);
  // Once the dock has opened on this page, hiding it keeps its tabs running.
  // (Tabs from before a reload wait until it opens.)
  const dockShown = isPanelOpen || isFullscreen;
  const [dockStarted, setDockStarted] = useState(dockShown);
  if (dockShown && !dockStarted) setDockStarted(true);
  const location = useLocation();
  const navigationType = useNavigationType();

  // Synchronously initialize HTML theme class on mount so there is no flash
  // if localStorage has a stale value that differs from the store default.
  // URL param ?theme=dark|light overrides stored preference (used for embeds).
  useLayoutEffect(() => {
    try {
      const stored = JSON.parse(appStorage.getItem("kubeglass-store") || "{}") as { state?: { theme?: unknown } } | null;
      const rawTheme = stored?.state?.theme;
      const storedTheme = typeof rawTheme === 'string' && (rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'system') ? rawTheme : undefined;
      const effectiveTheme = themeFromAddress() ?? storedTheme ?? "system";
      document.documentElement.classList.toggle("dark", resolveTheme(effectiveTheme) === "dark");
    } catch {
      // localStorage parse failed - fall through to effect below
    }
  }, []);

  // Global keyboard shortcuts (Cmd+K, Ctrl+`, Cmd+B, etc.)
  useGlobalKeyboard();
  // The extensions file's hotkeys (Shift-1 → :dp).
  useExtensionHotkeys();
  // Cluster and namespace in the address, so links and back/forward keep them.
  useUrlScope();
  // Route changes, Back and Forward included, ask before they drop unsaved work.
  useLeaveBlocker();
  // Where each history entry came from: Esc on an object goes back to its list.
  useHistoryTrail();

  // Track visit count for onboarding features.
  useEffect(() => {
    useFleetStore.getState().incrementVisitCount();
  }, []);

  const mainRef = useRef<HTMLElement>(null);
  const routeAnnouncerRef = useRef<HTMLDivElement>(null);
  const prevPathRef = useRef(location.pathname);
  // Scroll positions keyed by pathname for back-navigation restoration,
  // kept as <main> scrolls: by the time a route change is seen, a shorter
  // new page has already clamped scrollTop, so reading it then saved 0.
  const scrollPositions = useRef<Map<string, number>>(new Map());
  const scrolledPath = useRef(location.pathname);
  // Before the browser clamps scrollTop for the new page, so that scroll is the new page's.
  useLayoutEffect(() => {
    scrolledPath.current = location.pathname;
  }, [location.pathname]);
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const onScroll = () => scrollPositions.current.set(scrolledPath.current, el.scrollTop);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);
  const stopRestoring = useRef<(() => void) | null>(null);

  // Pull-to-refresh for touch devices: everything on screen is read again.
  const handlePullRefresh = useCallback(() => refreshEverything(queryClient), [queryClient]);
  const { pullDistance, refreshing } = usePullToRefresh(mainRef, handlePullRefresh);

  useEffect(() => {
    const handleOpenCreateResource = (event: Event) => {
      const detail = (event as CustomEvent<{ template?: string }>).detail;
      setGlobalCreateResourceTemplate(detail?.template);
      setGlobalCreateResourceOpen(true);
    };

    window.addEventListener("kubeglass:create-resource", handleOpenCreateResource);
    return () => window.removeEventListener("kubeglass:create-resource", handleOpenCreateResource);
  }, []);

  // The 404 page by its heading; any other by its address.
  const notFound = matchedNotFound(useMatches());
  const pageName = useMemo(() => (notFound ? t("notFound.noPageHere") : pageTitle(location.pathname, location.search)), [notFound, location.pathname, location.search]);

  // Memoize route section key for animation boundaries.
  const routeSectionKey = useMemo(
    () => location.pathname.split('/').slice(0, 2).join('/'),
    [location.pathname],
  );
  const routeProgressKey = useMemo(
    () => `${location.pathname}${location.search}`,
    [location.pathname, location.search],
  );

  // While the page is covered (connecting, the cluster or server not
  // answering), what is under the cover can't be reached by keyboard or
  // screen reader.
  const { reach } = useServerReach();
  const answered = useClusterAnswered();
  const dataShown = useClusterDataShown();
  const covered = coversPage(reach, answered, dataShown) && !pageHandlesConnection(location.pathname, location.search);

  // The top bar shows the new cluster; screen readers hear it here. Only a
  // switch is news: not the server's cluster replacing the remembered one
  // at startup.
  const cluster = useKnownContext();
  // Not the known cluster: the list naming the one the page already reads isn't a new cluster.
  const pageCluster = usePageCluster();
  const [clusterNews, setClusterNews] = useState("");
  const prevCluster = useRef(cluster);
  useEffect(() => {
    if (prevCluster.current && cluster && cluster !== prevCluster.current) setClusterNews(t("context.switchedToContext", { contextName: cluster }));
    prevCluster.current = cluster;
  }, [cluster]);

  // Announce route changes to screen readers and manage focus.
  // Uses the View Transitions API for smooth cross-page animations
  // when supported, with instant fallback otherwise.
  useEffect(() => {
    document.title = `${pageName} - KubeGlass`;
    if (routeAnnouncerRef.current) {
      routeAnnouncerRef.current.textContent = t("app.navigatedTo", { page: pageName });
    }
    if (mainRef.current && prevPathRef.current !== location.pathname) {
      mainRef.current.focus({ preventScroll: true });
      stopRestoring.current?.();
      stopRestoring.current = null;
      // On POP (back/forward), restore saved position, once the page is tall
      // enough for it; otherwise scroll to top.
      if (navigationType === NavigationType.Pop) {
        const saved = scrollPositions.current.get(location.pathname);
        if (saved) stopRestoring.current = restoreScroll(mainRef.current, saved);
      } else {
        mainRef.current.scrollTo({ top: 0, behavior: "instant" });
      }
    }
    prevPathRef.current = location.pathname;
  }, [location.pathname, pageName, navigationType]);

  return (
    <I18nProvider locale={locale}>
    <ErrorBoundary>
    <CapabilityProfileProvider>
    <ListPlacesProvider>
    {/* overflow-clip, not hidden: a hidden box still scrolls from script (scrollIntoView, focus), and nothing can scroll it back. */}
    <div className="relative flex h-dvh min-h-dvh w-screen overflow-clip bg-surface-secondary text-content">
      {/* Thin accent progress bar on route transitions */}
      <NavigationProgress />
      {/* Skip links - multiple targets for power users (WCAG 2.4.1) */}
      <a
        href="#main-content"
        onClick={skipTo("main-content")}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[9999] focus:px-4 focus:py-2 focus:bg-accent focus:text-accent-contrast focus:rounded-lg focus:text-sm focus:font-medium focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-accent"
      >
        {t("app.skipToMainContent")}
      </a>
      {/* On a phone the sidebar is a menu that isn't there until it opens: no link to it then. */}
      {sidebarShown && <a
        href="#sidebar-navigation"
        onClick={skipTo("sidebar-navigation")}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-48 focus:z-[9999] focus:px-4 focus:py-2 focus:bg-accent focus:text-accent-contrast focus:rounded-lg focus:text-sm focus:font-medium focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-accent"
      >
        {t("app.skipToNavigation")}
      </a>}

      {/* Route change announcer for screen readers */}
      <div
        ref={routeAnnouncerRef}
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      />
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{clusterNews}</div>

      {/* Sidebar */}
      <Sidebar />

      {/* Main area */}
      <div className="flex flex-1 flex-col min-w-0 min-h-0">
        {/* Top bar */}
        <TopBar />

        {/* Connection lost banner */}
        <ConnectionBanner />

        {/* The kubeconfig's current context can't be used; KubeGlass opened another */}
        <KubeconfigCurrentBanner />

        {/* Impersonation banner - shown when "Act As" is active */}
        <Suspense fallback={null}>
          <ImpersonationBanner />
        </Suspense>

        {/* What's New banner - shown once per version after upgrade */}
        <Suspense fallback={null}>
          <WhatsNewBanner />
        </Suspense>

        {/* For admins: a newer release is out, and how to update to it */}
        <Suspense fallback={null}>
          <UpdateBanner />
          <UpdateDialogHost />
        </Suspense>

        {/* Demo mode exit banner - shown when browsing sample data */}
        {demoActive && (
          // A landmark of its own, as everything on the page is in one (between the top bar and <main>).
          <div role="region" aria-label={t("app.demoMode")} className="flex items-center justify-between gap-2 sm:gap-3 px-3 sm:px-4 py-1.5 bg-status-warning/10 border-b border-status-warning/20 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex items-center gap-1 font-semibold text-status-warning shrink-0">
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2" /><path d="M8.5 2h7" /></svg>
                {t("app.demoMode")}
              </span>
              <span className="text-content-secondary hidden sm:inline">{t("app.browsingSampleDataConnect")}</span>
              <span className="text-content-secondary sm:hidden truncate">{t("app.sampleData")}</span>
            </div>
            <button
              onClick={() => {
                useTerminalStore.getState().clearAllSessions();
                exitDemoMode("/");
              }}
              className="shrink-0 px-2.5 py-0.5 rounded-md border border-status-warning/30 text-status-warning hover:bg-status-warning/10 font-medium transition-colors cursor-pointer"
            >
              {t("app.exitDemo")}
            </button>
          </div>
        )}

        {/* Environment safety indicator */}
        <EnvironmentBadge>

        {/* Content */}
        <main
          id="main-content"
          ref={mainRef}
          tabIndex={-1}
          // A production cluster's page says so where a screen reader enters it.
          aria-label={production ? t("app.pageContentProduction") : t("app.pageContent")}
          className={cn(
            "relative flex-1 min-h-0 overflow-auto p-3 sm:p-3 md:p-4 transition-[padding] duration-150 focus-visible:outline-none kg-container-main",
            /* On phones without a visible status bar, add bottom safe-area padding */
            "pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:pb-3 md:pb-4",
            isPanelOpen && !isFullscreen && "!pb-0",
            isFullscreen && "hidden"
          )}
        >
          {/* Pull-to-refresh indicator for touch devices */}
          <PullToRefreshIndicator pullDistance={pullDistance} refreshing={refreshing} />
          <SectionErrorBoundary>
          <SuspenseWithTimeout timeoutMs={10_000}>
          {/* A new cluster gets a new page, so nothing shows the last cluster's data while the new one's loads. */}
          <div className="animate-fade-in-flat h-full" key={`${pageCluster}\n${routeSectionKey}`} inert={covered}>
          <RouteCommitSignal routeKey={routeProgressKey} />
          <Outlet />
          </div>
          </SuspenseWithTimeout>
          </SectionErrorBoundary>
          <DisconnectedOverlay />
        </main>

        {/* The dock - lazy-loaded (xterm alone is 427 KiB + addons). With
            tabs it stays mounted while hidden, so its shells and logs go on. */}
        {(dockShown || (dockStarted && hasDockTabs)) && (
          <SectionErrorBoundary>
            <Suspense fallback={dockShown ? <div className="flex items-center justify-center h-48 text-content-secondary text-sm">{t("app.loadingTerminal")}</div> : null}>
              <TerminalPanel />
            </Suspense>
          </SectionErrorBoundary>
        )}

        </EnvironmentBadge>
      </div>

      {/* Global overlays - isolated from route re-renders */}
      <AppOverlays />
      <OnceOpened open={globalCreateResourceOpen}>
        <CreateResourceDialog
          open={globalCreateResourceOpen}
          onClose={() => setGlobalCreateResourceOpen(false)}
          initialTemplateKey={globalCreateResourceTemplate}
        />
      </OnceOpened>
      <ContextSwitchOverlay />
    </div>
    </ListPlacesProvider>
    </CapabilityProfileProvider>
    </ErrorBoundary>
    </I18nProvider>
  );
}
