// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { ChevronLeft, ChevronRight, Pin, Search } from "lucide-react";
import { memo, useEffect, useMemo, useRef } from "react";
import { NavLink, useLocation } from "react-router";

import { BrandHexagon } from "@/components/brand/BrandHexagon";
import { ExtensionLinks } from "@/components/extensions/ExtensionLinks";
import { Kbd } from "@/components/ui";
import { useDashboardSummary } from "@/hooks/kube-query/resource-hooks";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useWideScreen } from "@/hooks/ui/useMediaQuery";
import { useNavContext } from "@/hooks/ui/useNavContext";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { usePrefetch } from "@/hooks/usePrefetch";
import { t } from "@/i18n";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { type NavItem, navItemForPath, SETTINGS_ITEM, visibleSections } from "@/lib/navigation";
import { type PodProblem, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";
import { cn, isMac } from "@/lib/utils";
import { sidebarExpanded, useAppStore } from "@/stores/appStore";

import { KindTree } from "./KindTree";

type Health = "warn" | "error";

const SidebarLink = memo(function SidebarLink({ item, active, collapsed, health }: {
  item: NavItem;
  active: boolean;
  collapsed: boolean;
  health?: Health;
}) {
  const { linkProps } = usePrefetch();
  const healthLabel = health === "error" ? t("sidebar.issuesDetected") : health === "warn" ? t("sidebar.warnings") : undefined;
  return (
    <NavLink
      to={item.path}
      {...linkProps(item.path)}
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? [item.label, healthLabel].filter(Boolean).join(", ") : undefined}
      title={collapsed ? item.label : item.description}
      className={cn(
        "group relative flex h-8 items-center gap-2.5 rounded-md px-2 text-[0.8125rem] font-medium transition-colors",
        active ? "bg-accent-muted text-accent" : "text-content-secondary hover:bg-surface-inset hover:text-content",
        collapsed && "justify-center px-0",
      )}
    >
      <item.icon className={cn("h-4 w-4 shrink-0", active ? "text-accent" : "text-content-tertiary group-hover:text-content-secondary")} aria-hidden="true" />
      {!collapsed && <span className="min-w-0 flex-1 truncate">{item.label}</span>}
      {health && (
        <span
          className={cn(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            health === "error" ? "bg-status-error" : "bg-status-warning",
            collapsed && "absolute right-1.5 top-1.5",
          )}
          title={healthLabel}
        />
      )}
    </NavLink>
  );
});

/** The top bar's menu button on a phone, which the drawer gives the focus back to. */
export const SIDEBAR_MENU_BUTTON_ID = "sidebar-menu-button";
/** The narrow rail's Expand button, which goes while the rail is open over the page and comes back when it closes. */
const SIDEBAR_EXPAND_BUTTON_ID = "sidebar-expand-button";
/** The Collapse button of the sidebar beside the page, which stands where Keep the sidebar open was. */
const SIDEBAR_COLLAPSE_BUTTON_ID = "sidebar-collapse-button";
/**
 * Where the focus goes back to when the sidebar over the page closes: the
 * control that opens it again, or, when Keep the sidebar open docked it,
 * its Collapse button.
 */
const opener = () => document.getElementById(SIDEBAR_MENU_BUTTON_ID) ?? document.getElementById(SIDEBAR_EXPAND_BUTTON_ID) ?? document.getElementById(SIDEBAR_COLLAPSE_BUTTON_ID);

/**
 * The app's navigation: every page in one list, grouped into a few
 * sections, with health dots where something needs attention. From 1280 px
 * it is full width; below, a 56 px rail that opens over the page; on a
 * phone, a drawer. Collapsing or expanding it is remembered and wins over
 * the width.
 */
export const Sidebar = memo(function Sidebar() {
  const choice = useAppStore((s) => s.sidebarChoice);
  const open = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const location = useLocation();
  const isMobile = useIsMobile();
  const wide = useWideScreen();
  const ctx = useNavContext();
  const sections = useMemo(() => visibleSections(ctx), [ctx]);
  const activeId = navItemForPath(location.pathname)?.id;
  // Placeholder data is the last cluster's after a switch: no dots until this one answers.
  const { data: summaryData, isPlaceholderData } = useDashboardSummary();
  const summary = isPlaceholderData ? undefined : summaryData;

  // Health dots by kind id, for the kind tree.
  const health = useMemo((): Record<string, Health> => {
    if (!summary) return {};
    const out: Record<string, Health> = {};
    const { pods, deployments, nodes } = summary;
    const severe = Object.entries(pods.problems ?? {}).some(([p, n]) => n && SEVERE_POD_PROBLEMS.has(p as PodProblem));
    if (severe) out.pods = "error";
    else if (pods.needAttention > 0) out.pods = "warn";
    if (deployments.degraded > 0) out.deployments = "warn";
    if (nodes.total > 0 && nodes.ready < nodes.total) out.nodes = "error";
    return out;
  }, [summary]);

  const inFlow = sidebarExpanded(choice, isMobile ? "phone" : wide ? "wide" : "narrow");
  // Full over the page: the phone's drawer, or the rail opened below 1280 px.
  const over = open && !inFlow;
  const narrow = !isMobile && !inFlow && !over;
  // Beside the page on a wide screen, the top bar shows its search box (from a 1024 px bar).
  const searchInTopBar = wide && !isMobile && !over;

  // A choice of width or a page opened closes what is over the page.
  useEffect(() => {
    if (inFlow) setSidebarOpen(false);
  }, [inFlow, setSidebarOpen]);
  const lastPath = useRef(location.pathname + location.search);
  useEffect(() => {
    const current = location.pathname + location.search;
    if (current !== lastPath.current) setSidebarOpen(false);
    lastPath.current = current;
  }, [location.pathname, location.search, setSidebarOpen]);
  // Opened over the page it is a modal dialog: the keyboard goes into its
  // links and stays there, Escape closes it, and the focus goes back to what
  // opened it (the phone's menu button, or the rail's Expand button), unless
  // a link's page took it. After Keep the sidebar open, which goes with the
  // overlay as the Expand button did, it goes to the Collapse button.
  const panelRef = useFocusTrap<HTMLDivElement>(over, { onlyIfLost: true, fallback: opener });
  useEffect(() => {
    if (!over) return;
    // Its links, not the Keep open button the trap starts on.
    const nav = panelRef.current?.querySelector("nav");
    if (!nav?.contains(document.activeElement)) nav?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Closes the sidebar only, not the page under it as well.
      e.preventDefault();
      setSidebarOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [over, setSidebarOpen, panelRef]);

  if (isMobile && !open) return null;

  return (
    <>
      {/* Beside the page the rail keeps its room, so the page doesn't move when the sidebar opens over it. */}
      {over && !isMobile && <div className="w-14 shrink-0 border-r border-border bg-surface" aria-hidden="true" />}
      {over && (
        <div className={cn("fixed inset-0 z-40", isMobile ? "bg-black/50" : "bg-black/20")} aria-hidden="true" onClick={() => setSidebarOpen(false)} />
      )}
      <aside
        className={cn(
          "flex shrink-0 flex-col border-r border-border bg-surface",
          narrow ? "w-14" : "w-56",
          over && "fixed inset-y-0 left-0 z-50 shadow-2xl",
          isMobile && "w-[min(80vw,16rem)]",
        )}
      >
        {/* The dialog over the page; an aside can't take that role itself. */}
        <div
          ref={panelRef}
          role={over ? "dialog" : undefined}
          aria-modal={over || undefined}
          {...{ [HOLDS_NO_CHANGE]: over ? "" : undefined }}
          aria-label={over ? t("sidebar.mainNavigation") : undefined}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className={cn("flex h-12 shrink-0 items-center gap-2 border-b border-border px-3", narrow && "justify-center px-0")}>
            <BrandHexagon className="h-6 w-6 shrink-0" />
            {!narrow && <span className="flex-1 text-[0.9375rem] font-semibold tracking-tight text-content">Kube<span className="kg-brand-glass">Glass</span></span>}
            {over && !isMobile && (
              <button
                type="button"
                onClick={() => useAppStore.setState({ sidebarChoice: "expanded", sidebarOpen: false })}
                className="kg-hit rounded-md p-1 text-content-tertiary hover:bg-surface-inset hover:text-content"
                aria-label={t("sidebar.keepOpen")}
                title={t("sidebar.keepOpen")}
              >
                <Pin className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
            {!isMobile && !narrow && (
              <button
                id={SIDEBAR_COLLAPSE_BUTTON_ID}
                type="button"
                onClick={toggleSidebar}
                className="kg-hit rounded-md p-1 text-content-tertiary hover:bg-surface-inset hover:text-content"
                aria-label={t("sidebar.collapseSidebar")}
                title={t("sidebar.collapseSidebar")}
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* relative: the links' sr-only text is placed in the scroller, not below the window in the app's shell. */}
          <nav id="sidebar-navigation" tabIndex={-1} data-tour="sidebar" aria-label={t("sidebar.mainNavigation")} className="relative flex-1 space-y-4 overflow-y-auto px-2 py-3 scrollbar-thin focus-visible:outline-none">
            {sections.map((section, i) => (
              <div key={section.id} className="space-y-0.5">
                {section.label && !narrow ? (
                  <div className="px-2 pb-1 text-xs font-medium text-content-tertiary">{section.label}</div>
                ) : i > 0 && <div className="mx-2 mb-2 h-px bg-border" aria-hidden="true" />}
                {section.kinds ? (
                  <KindTree narrow={narrow} attention={health} />
                ) : (
                  section.items.map((it) => (
                    <SidebarLink key={it.id} item={it} active={it.id === activeId} collapsed={narrow} />
                  ))
                )}
              </div>
            ))}
            <ExtensionLinks narrow={narrow} />
          </nav>

          <div className="shrink-0 space-y-0.5 border-t border-border px-2 py-2">
            <SidebarLink item={SETTINGS_ITEM} active={activeId === SETTINGS_ITEM.id} collapsed={narrow} />
            {/* On a wide screen the top bar beside it has the search box; below that its search is an icon, and over the page the drawer covers it. */}
            {!searchInTopBar && (
              <button
                type="button"
                onClick={() => setCommandPaletteOpen(true)}
                className={cn(
                  "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-[0.75rem] text-content-tertiary hover:bg-surface-inset hover:text-content",
                  narrow && "justify-center px-0",
                )}
                aria-label={t("sidebar.openCommandPalette")}
                title={t("sidebar.openCommandPalette")}
              >
                <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
                {!narrow && (
                  <>
                    <span className="flex-1 text-left">{t("sidebar.searchOrJump")}</span>
                    <Kbd className="pointer-coarse:hidden">{isMac ? "⌘K" : t("common.ctrlK")}</Kbd>
                  </>
                )}
              </button>
            )}
            {narrow && (
              <button
                id={SIDEBAR_EXPAND_BUTTON_ID}
                type="button"
                onClick={toggleSidebar}
                aria-expanded={false}
                className="flex h-8 w-full items-center justify-center rounded-md text-content-tertiary hover:bg-surface-inset hover:text-content"
                aria-label={t("sidebar.expandSidebar")}
                title={t("sidebar.expandSidebar")}
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </aside>
    </>
  );
});
