// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TerminalPaneContainer - Resizable split-pane container for terminal instances.
 *
 * Renders one or more Terminal components side-by-side with draggable
 * dividers for horizontal/vertical splits, and keeps every session's
 * Terminal mounted whichever layout shows it. Supports adding and removing
 * panes while keeping focus on the active pane. A pane's menu grows or
 * shrinks it too, so panes can be resized without dragging (WCAG 2.5.7).
 */
import { ChevronDown, Eraser, Maximize2, Minimize2, MoreVertical, Plus, Radio, Search, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { useClusterColorOf } from "@/lib/cluster-colors";
import { withKeyHint } from "@/lib/extension-keys";
import { isLogsSession, isShellSession } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { terminalClearCallbacks, terminalSearchToggles, useDockSessions, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalLayout, TerminalSession } from "@/types/terminal";

import { DockLogs } from "./DockLogs";
import { DockTabIcon } from "./DockTabIcon";
import { DockYaml } from "./DockYaml";
import { Terminal } from "./Terminal";
import { TerminalQuickActions } from "./TerminalQuickActions";
import { MAX_SPLIT_RATIO, MIN_SPLIT_RATIO, resizePane } from "./terminalSizes";
import { ToolbarPopover } from "./ToolbarPopover";
/**
 * External data source for TerminalPaneContainer.
 * When provided, overrides the global store values - allowing the same
 * split-pane renderer to be used by InlinePodTerminal with local state.
 */
interface PaneDataSource {
  sessions: TerminalSession[];
  activeSessionId: string | null;
  layout: TerminalLayout;
  focusedPaneId: string | null;
  setFocusedPane: (id: string | null) => void;
  zoomedPaneId: string | null;
  splitRatios: Record<string, number>;
  setSplitRatio: (key: string, ratio: number) => void;
}

function ResizeDivider({ orientation, onDrag }: { orientation: "horizontal" | "vertical"; onDrag: (delta: number) => void }) {
  const [active, setActive] = useState(false);
  const lastPos = useRef(0);
  // Keep a ref to the latest onDrag so the document-level mousemove handler
  // always calls the current callback (avoids stale-closure split ratio).
  const onDragRef = useLatest(onDrag);

  const startDrag = useCallback(
    (clientPos: number) => {
      setActive(true);
      lastPos.current = clientPos;
      document.body.style.userSelect = "none";
      document.body.style.cursor = orientation === "vertical" ? "col-resize" : "row-resize";

      const handleMove = (ev: MouseEvent | TouchEvent) => {
        const pos = "touches" in ev
          ? (orientation === "vertical" ? ev.touches[0]!.clientX : ev.touches[0]!.clientY)
          : (orientation === "vertical" ? ev.clientX : ev.clientY);
        const delta = pos - lastPos.current;
        lastPos.current = pos;
        onDragRef.current(delta);
      };

      const handleUp = () => {
        setActive(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", handleMove);
        document.removeEventListener("mouseup", handleUp);
        document.removeEventListener("touchmove", handleMove);
        document.removeEventListener("touchend", handleUp);
      };

      document.addEventListener("mousemove", handleMove);
      document.addEventListener("mouseup", handleUp);
      document.addEventListener("touchmove", handleMove, { passive: false });
      document.addEventListener("touchend", handleUp);
    },
    [orientation, onDragRef]
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      startDrag(orientation === "vertical" ? e.clientX : e.clientY);
    },
    [orientation, startDrag]
  );

  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      e.preventDefault();
      startDrag(orientation === "vertical" ? e.touches[0]!.clientX : e.touches[0]!.clientY);
    },
    [orientation, startDrag]
  );

  const isVert = orientation === "vertical";

  return (
    <button
      type="button"
      className={cn(
        "relative flex items-center justify-center shrink-0 z-10 group border-0 bg-transparent p-0 touch-none",
        isVert ? "w-1 cursor-col-resize" : "h-1 cursor-row-resize"
      )}
      onMouseDown={handleMouseDown}
      onTouchStart={handleTouchStart}
      aria-label={isVert ? t("terminalPane.resizePanesHorizontally") : t("terminalPane.resizePanesVertically")}
    >
      <div className={cn("absolute", isVert ? "inset-y-0 -left-1 -right-1" : "inset-x-0 -top-1 -bottom-1")} />
      <div
        className={cn(
          "transition-colors duration-150 rounded-full",
          isVert ? "w-px h-full" : "h-px w-full",
          active ? "bg-accent" : "bg-border group-hover:bg-accent/60"
        )}
      />
      <div
        className={cn(
          "absolute rounded-full transition-colors duration-150",
          "w-1.5 h-1.5",
          active ? "bg-accent" : "bg-border group-hover:bg-accent/60"
        )}
      />
    </button>
  );
}

/**
 * Each session's Terminal renders once, through a portal into an element of
 * its own that the pane showing the session adopts (TerminalSlot). A
 * Terminal that unmounts closes its socket and the shell with it, so this
 * keeps shells and their scrollback when the layout changes, a pane is
 * zoomed, sessions swap panes or a split hides a session.
 */
const terminalHosts = new Map<string, HTMLDivElement>();

function hostFor(id: string): HTMLDivElement {
  let host = terminalHosts.get(id);
  if (!host) {
    host = document.createElement("div");
    host.className = "h-full w-full";
    terminalHosts.set(id, host);
  }
  return host;
}

function releaseHost(id: string) {
  terminalHosts.get(id)?.remove();
  terminalHosts.delete(id);
}

/**
 * Where a session's terminal shows: the pane adopts the session's host
 * element, and gives it back to the hidden parking element when the pane
 * goes. The pane's focus handler is a DOM listener because the terminal is
 * a portal, whose React events skip the pane.
 */
function TerminalSlot({ host, park, onFocus }: { host: HTMLElement; park: React.RefObject<HTMLElement | null>; onFocus?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const onFocusRef = useLatest(onFocus);
  useLayoutEffect(() => {
    const slot = ref.current;
    const parking = park.current;
    if (!slot) return undefined;
    slot.appendChild(host);
    const focus = () => onFocusRef.current?.();
    slot.addEventListener("focusin", focus);
    return () => {
      slot.removeEventListener("focusin", focus);
      if (host.parentElement === slot) parking?.appendChild(host);
    };
  }, [host, park, onFocusRef]);
  return <div ref={ref} className="h-full w-full" />;
}

interface TerminalPaneContainerProps {
  onNewTerminal: () => void;
  onCloseTerminal: (id: string) => void;
  children?: React.ReactNode;
  /** When provided, overrides global store values for session/layout data. */
  source?: PaneDataSource;
}

export function TerminalPaneContainer({ onNewTerminal, onCloseTerminal, children, source }: TerminalPaneContainerProps) {
  // Always subscribe to store (hooks must be unconditional), then override.
  // The dock's tabs, unless a page's Shell tab gives its own (source).
  const storeSessions = useDockSessions();
  // The cluster's color as it is now (Settings › Clusters), not as it was when the session started.
  const colorOf = useClusterColorOf();
  const storeActiveSessionId = useTerminalStore((s) => s.activeSessionId);
  const storeLayout = useTerminalStore((s) => s.layout);
  const storeFocusedPaneId = useTerminalStore((s) => s.focusedPaneId);
  const storeSetFocusedPane = useTerminalStore((s) => s.setFocusedPane);
  const storeZoomedPaneId = useTerminalStore((s) => s.zoomedPaneId);
  const storeSplitRatios = useTerminalStore((s) => s.splitRatios);
  const storeSetSplitRatio = useTerminalStore((s) => s.setSplitRatio);

  // Resolve: source overrides -> store fallback
  const sessions = source?.sessions ?? storeSessions;
  const activeSessionId = source?.activeSessionId ?? storeActiveSessionId;
  const layout = source?.layout ?? storeLayout;
  const focusedPaneId = source?.focusedPaneId ?? storeFocusedPaneId;
  const setFocusedPane = source?.setFocusedPane ?? storeSetFocusedPane;
  const zoomedPaneId = source?.zoomedPaneId ?? storeZoomedPaneId;
  const splitRatios = source?.splitRatios ?? storeSplitRatios;
  const setSplitRatio = source?.setSplitRatio ?? storeSetSplitRatio;

  const storeSetZoomedPane = useTerminalStore((s) => s.setZoomedPane);
  const storeSetActiveSession = useTerminalStore((s) => s.setActiveSession);
  const storeUpdateSession = useTerminalStore((s) => s.updateSession);
  const storeDuplicateSession = useTerminalStore((s) => s.duplicateSession);
  const storeRenameSession = useTerminalStore((s) => s.renameSession);
  const storeSetLayout = useTerminalStore((s) => s.setLayout);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  // See hostFor. After the panes have taken their hosts, the rest wait in
  // the hidden parking element, so every terminal opens attached to the page.
  const parkRef = useRef<HTMLDivElement>(null);
  const shownIds = useRef<string[]>([]);
  useLayoutEffect(() => {
    for (const s of sessions) {
      const host = hostFor(s.id);
      if (!host.isConnected) parkRef.current?.appendChild(host);
    }
  });
  useEffect(() => {
    const ids = sessions.map((s) => s.id);
    for (const id of shownIds.current) if (!ids.includes(id)) releaseHost(id);
    shownIds.current = ids;
  }, [sessions]);
  const slot = (id: string, onFocus?: () => void) => <TerminalSlot host={hostFor(id)} park={parkRef} onFocus={onFocus} />;

  const getSplitRatio = (key: string) => splitRatios[key] ?? 0.5;
  /** A divider's new ratio after dragging it `delta` px across a split `size` px long. */
  const draggedRatio = (key: string, delta: number, size: number) =>
    Math.min(Math.max(getSplitRatio(key) + delta / size, MIN_SPLIT_RATIO), MAX_SPLIT_RATIO);

  /** Growing and shrinking a pane from its menu, where it can still go. */
  const paneSize = (pane: number) => {
    if (layout === "tabs" || zoomedPaneId || pane < 0) return undefined;
    const step = (grow: 1 | -1) => {
      const next = resizePane(splitRatios, layout, pane, grow);
      if (!next) return undefined;
      return () => { for (const [key, ratio] of Object.entries(next)) setSplitRatio(key, ratio); };
    };
    return { smaller: step(-1), larger: step(1) };
  };

  const visibleTerminals = (() => {
    if (zoomedPaneId) {
      const s = sessions.find((s) => s.id === zoomedPaneId);
      return s ? [s] : sessions.slice(0, 1);
    }
    if (layout === "tabs") return sessions;
    if (layout === "split-h" || layout === "split-v") return sessions.slice(0, 2);
    if (layout === "grid") return sessions.slice(0, 4);
    return sessions;
  })();

  const [paneMenuOpen, setPaneMenuOpen] = useState<string | null>(null);
  // The pane whose quick actions are open, and the button they open from.
  const [paneQuickActions, setPaneQuickActions] = useState<string | null>(null);
  const paneQuickActionsAnchor = useRef<HTMLElement | null>(null);

  // Sessions NOT currently visible in other panes (available to swap into this slot)
  const visibleSessionIds = useMemo(() => new Set(visibleTerminals.map((s) => s.id)), [visibleTerminals]);

  const getSwappableSessions = useCallback(
    (currentId: string) =>
      sessions.filter((s) => !visibleSessionIds.has(s.id) || s.id === currentId),
    [sessions, visibleSessionIds]
  );

  const handleSwapSession = useCallback(
    (paneIndex: number, newSessionId: string) => {
      // Move the chosen session to the pane's slot, where the session shown
      // there is. By the store's indices: its sessions include the pages' own
      // shells (or the dock's tabs), which these panes leave out.
      const { sessions: all, reorderSessions: storeReorder } = useTerminalStore.getState();
      const fromIndex = all.findIndex((s) => s.id === newSessionId);
      const toIndex = all.findIndex((s) => s.id === sessions[paneIndex]?.id);
      if (fromIndex === -1 || toIndex === -1) return;
      storeReorder(fromIndex, toIndex);
      storeSetActiveSession(newSessionId);
      setPaneMenuOpen(null);
    },
    [sessions, storeSetActiveSession]
  );

  const handlePaneSearch = useCallback((sessionId: string) => {
    const toggle = terminalSearchToggles[sessionId];
    if (toggle) toggle();
  }, []);

  const handlePaneClear = useCallback((sessionId: string) => {
    const cb = terminalClearCallbacks[sessionId];
    if (cb) cb();
  }, []);

  const handlePaneZoom = useCallback((sessionId: string) => {
    storeSetZoomedPane(sessionId);
  }, [storeSetZoomedPane]);

  const broadcastMode = useTerminalStore((s) => s.broadcastMode);
  const broadcastTargets = useTerminalStore((s) => s.broadcastTargets);

  const renderPane = (session: typeof sessions[0], style?: React.CSSProperties, paneIndex?: number) => {
    const isFocused = focusedPaneId === session.id;
    const showPaneHeader = layout !== "tabs" && !zoomedPaneId;
    const isZoomed = zoomedPaneId === session.id;
    const hasMultipleSessions = sessions.length > visibleTerminals.length;
    const swappable = getSwappableSessions(session.id);
    const isMenuOpen = paneMenuOpen === session.id;

    return (
      <div
        key={session.id}
        className={cn(
          "min-w-0 min-h-0 overflow-hidden flex flex-col relative",
        )}
        style={{
          ...style,
          // Active pane: bold 2px colored border using cluster color
          ...(isFocused
            ? {
                border: `2px solid ${colorOf(session.clusterContext).border}`,
                borderRadius: '6px',
              }
            : {
                border: '1px solid var(--border)',
                borderRadius: '6px',
              }),
        }}
        tabIndex={-1}
        onFocus={() => setFocusedPane(session.id)}
        role="group"
        aria-label={t(isFocused ? "terminalPane.ariaFocused" : "terminalPane.aria", { label: session.customLabel || session.label })}
      >
        {/* Pane header (split/grid only) - with per-pane tab strip and actions */}
        {showPaneHeader && (
          <div
            className="flex items-center h-8 px-1 shrink-0 gap-0.5 transition-colors duration-150"
            style={{
              borderBottom: `1px solid ${isFocused ? colorOf(session.clusterContext).border : 'var(--border)'}`,
              backgroundColor: isFocused ? `color-mix(in srgb, ${colorOf(session.clusterContext).border} 5%, var(--surface-secondary))` : 'var(--surface-secondary)',
            }}
          >
            <div className="relative">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setPaneMenuOpen(isMenuOpen ? null : session.id);
                }}
                className={cn(
                  "flex items-center gap-1.5 pl-1.5 pr-1 py-0.5 rounded-md text-xs font-medium transition-all cursor-pointer max-w-[180px]",
                  isFocused
                    ? "text-content font-semibold"
                    : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset",
                )}
                style={isFocused ? { color: colorOf(session.clusterContext).border } : undefined}
                title={hasMultipleSessions ? t("terminalPane.switchSessionInThis") : (session.customLabel || session.label)}
              >
                <div
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: colorOf(session.clusterContext).border }}
                />
                <DockTabIcon type={session.type} />
                <span className="font-mono truncate">{session.customLabel || session.label}</span>
                {hasMultipleSessions && <ChevronDown className="w-3 h-3 shrink-0 opacity-50" />}
              </button>

              {/* Session picker dropdown */}
              {isMenuOpen && hasMultipleSessions && (
                <>
                  <div
                    className="fixed inset-0 z-30"
                    role="button"
                    tabIndex={0}
                    aria-label={t("terminalPane.closeSessionMenu")}
                    onClick={() => setPaneMenuOpen(null)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setPaneMenuOpen(null); }}
                  />
                  <div className="kg-dropdown-surface absolute left-0 top-full mt-1 z-40 w-56 max-w-[calc(100vw-1.5rem)] bg-surface-elevated border border-border rounded-lg shadow-dropdown py-1 animate-fade-in">
                    <div className="px-2 py-1 text-xs text-content-tertiary font-medium">{t("terminalPane.switchSession")}</div>
                    {swappable.map((s) => (
                      <button
                        key={s.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (paneIndex !== undefined) handleSwapSession(paneIndex, s.id);
                        }}
                        className={cn(
                          "w-full flex items-center gap-2 px-2 py-1.5 text-xs transition-colors cursor-pointer",
                          s.id === session.id
                            ? "bg-surface-inset text-content font-medium"
                            : "text-content-secondary hover:bg-surface-inset hover:text-content"
                        )}
                      >
                        <div
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: colorOf(s.clusterContext).border }}
                        />
                        <DockTabIcon type={s.type} />
                        <span className="font-mono truncate">{s.customLabel || s.label}</span>
                        {s.id === session.id && <span className="ml-auto text-xs text-content-tertiary">{t("terminalPane.current")}</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            {session.isRecording && (
              <div className="w-2 h-2 rounded-full bg-status-error animate-pulse" />
            )}
            {broadcastMode && broadcastTargets.includes(session.id) && (
              <Radio className="w-3 h-3 shrink-0 text-status-error" aria-label={t("broadcast.target")} />
            )}

            <div className="flex-1" />

            <div className={cn(
              "flex items-center gap-0.5 transition-opacity duration-150",
              isFocused ? "opacity-100" : "opacity-0 group-hover:opacity-70",
            )}>
              {/* A shell's own search and clear; logs and YAML have theirs in their toolbars. */}
              {isShellSession(session) && (
                <>
                  <button
                    onClick={(e) => { e.stopPropagation(); handlePaneSearch(session.id); }}
                    className="inline-flex items-center justify-center w-5 h-5 rounded text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
                    title={withKeyHint(t("terminalPane.searchTerminal"), "search")}
                    aria-label={t("terminalPane.searchTerminal")}
                  >
                    <Search className="w-3 h-3" />
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); handlePaneClear(session.id); }}
                    className="inline-flex items-center justify-center w-5 h-5 rounded text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
                    title={withKeyHint(t("terminalPane.clearTerminal"), "clear")}
                    aria-label={t("terminalPane.clearTerminal")}
                  >
                    <Eraser className="w-3 h-3" />
                  </button>
                </>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); handlePaneZoom(session.id); }}
                className="inline-flex items-center justify-center w-5 h-5 rounded text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
                title={isZoomed ? t("terminalPane.restore") : t("terminalPane.maximize")}
                aria-label={isZoomed ? t("terminalPane.restorePane") : t("terminalPane.maximizePane")}
              >
                {isZoomed ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); onCloseTerminal(session.id); }}
                className="inline-flex items-center justify-center w-5 h-5 rounded text-content-tertiary hover:text-status-error transition-colors cursor-pointer"
                title={t("common.close")}
                aria-label={t("terminalPane.closePane")}
              >
                <X className="w-3 h-3" />
              </button>
              {/* Quick actions */}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  paneQuickActionsAnchor.current = e.currentTarget;
                  setPaneQuickActions(paneQuickActions === session.id ? null : session.id);
                }}
                className={cn(
                  "inline-flex items-center justify-center w-5 h-5 rounded transition-all cursor-pointer",
                  paneQuickActions === session.id
                    ? "bg-accent/10 text-accent"
                    : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset",
                )}
                title={t("terminalPane.quickActions")}
                aria-label={t("terminalPane.quickTerminalActions")}
                aria-haspopup="menu"
                aria-expanded={paneQuickActions === session.id}
              >
                <MoreVertical className="w-3 h-3" />
              </button>
            </div>
          </div>
        )}
        <div className={showPaneHeader ? "flex-1 min-h-0" : "h-full"}>
          {slot(session.id, () => setFocusedPane(session.id))}
        </div>
      </div>
    );
  };

  const emptyPane = (
    <div className="flex-1 flex items-center justify-center text-xs text-content-tertiary">
      <Button onClick={onNewTerminal} variant="ghost" size="xs" className="gap-1">
        <Plus className="w-3.5 h-3.5" /> {t("terminalPane.addTerminal")}
      </Button>
    </div>
  );

  return (
    <div className="flex-1 relative overflow-hidden bg-[var(--surface)]" role="tabpanel" aria-label={t("terminalPane.terminalPanes")}>
      {/* The tabs' content, each shown by the slot of the pane that has it */}
      {sessions.map((s) => createPortal(
        isLogsSession(s) ? <DockLogs session={s} />
          : s.type === "yaml-edit" ? <DockYaml session={s} />
            : <Terminal sessionId={s.id} namespace={s.namespace} pod={s.pod} container={s.container} shell={s.customCommand || s.shellType} type={s.type} />,
        hostFor(s.id),
        s.id,
      ))}
      <div ref={parkRef} hidden />

      {/* TABS layout: the active tab's terminal */}
      {layout === "tabs" && !zoomedPaneId && (() => {
        const s = sessions.find((s) => s.id === activeSessionId);
        return s ? (
          <div key={s.id} className="absolute inset-0 overflow-hidden">
            {/* Active tab accent - colored top border using cluster color */}
            <div
              className="absolute inset-x-0 top-0 h-[2px] z-10 transition-colors duration-300"
              style={{ backgroundColor: colorOf(s.clusterContext).border }}
            />
            {slot(s.id)}
          </div>
        ) : null;
      })()}

      {/* SPLIT-H layout */}
      {layout === "split-h" && !zoomedPaneId && (
        <div className="flex h-full gap-0.5 p-0.5" ref={splitContainerRef}>
          {visibleTerminals.length >= 1 && visibleTerminals[0] && renderPane(visibleTerminals[0], {
            width: visibleTerminals.length >= 2 ? `${getSplitRatio("h") * 100}%` : "100%",
          }, 0)}
          {visibleTerminals.length >= 2 && (
            <>
              <ResizeDivider
                orientation="vertical"
                onDrag={(delta) => {
                  const container = splitContainerRef.current;
                  if (!container) return;
                  const w = container.getBoundingClientRect().width;
                  setSplitRatio("h", draggedRatio("h", delta, w));
                }}
              />
              {visibleTerminals[1] && renderPane(visibleTerminals[1], { width: `${(1 - getSplitRatio("h")) * 100}%` }, 1)}
            </>
          )}
          {visibleTerminals.length < 2 && emptyPane}
        </div>
      )}

      {/* SPLIT-V layout */}
      {layout === "split-v" && !zoomedPaneId && (
        <div className="flex flex-col h-full gap-0.5 p-0.5" ref={splitContainerRef}>
          {visibleTerminals.length >= 1 && visibleTerminals[0] && renderPane(visibleTerminals[0], {
            height: visibleTerminals.length >= 2 ? `${getSplitRatio("v") * 100}%` : "100%",
          }, 0)}
          {visibleTerminals.length >= 2 && (
            <>
              <ResizeDivider
                orientation="horizontal"
                onDrag={(delta) => {
                  const container = splitContainerRef.current;
                  if (!container) return;
                  const h = container.getBoundingClientRect().height;
                  setSplitRatio("v", draggedRatio("v", delta, h));
                }}
              />
              {visibleTerminals[1] && renderPane(visibleTerminals[1], { height: `${(1 - getSplitRatio("v")) * 100}%` }, 1)}
            </>
          )}
          {visibleTerminals.length < 2 && emptyPane}
        </div>
      )}

      {/* GRID layout - each row has independent column widths (gx-top / gx-bottom) */}
      {layout === "grid" && !zoomedPaneId && (
        <div className="flex flex-col h-full gap-0.5 p-0.5" ref={splitContainerRef}>
          <div className="flex min-h-0 overflow-hidden gap-0.5" style={{ height: `${getSplitRatio("gy") * 100}%` }}>
            {visibleTerminals[0]
              ? renderPane(visibleTerminals[0], { width: `${getSplitRatio("gx-top") * 100}%` }, 0)
              : <div style={{ width: `${getSplitRatio("gx-top") * 100}%` }}>{emptyPane}</div>}
            <ResizeDivider
              orientation="vertical"
              onDrag={(delta) => {
                const container = splitContainerRef.current;
                if (!container) return;
                const w = container.getBoundingClientRect().width;
                setSplitRatio("gx-top", draggedRatio("gx-top", delta, w));
              }}
            />
            {visibleTerminals[1]
              ? renderPane(visibleTerminals[1], { width: `${(1 - getSplitRatio("gx-top")) * 100}%` }, 1)
              : <div style={{ width: `${(1 - getSplitRatio("gx-top")) * 100}%` }}>{emptyPane}</div>}
          </div>
          <ResizeDivider
            orientation="horizontal"
            onDrag={(delta) => {
              const container = splitContainerRef.current;
              if (!container) return;
              const h = container.getBoundingClientRect().height;
              setSplitRatio("gy", draggedRatio("gy", delta, h));
            }}
          />
          <div className="flex min-h-0 overflow-hidden gap-0.5" style={{ height: `${(1 - getSplitRatio("gy")) * 100}%` }}>
            {visibleTerminals[2]
              ? renderPane(visibleTerminals[2], { width: `${getSplitRatio("gx-bottom") * 100}%` }, 2)
              : <div style={{ width: `${getSplitRatio("gx-bottom") * 100}%` }}>{emptyPane}</div>}
            <ResizeDivider
              orientation="vertical"
              onDrag={(delta) => {
                const container = splitContainerRef.current;
                if (!container) return;
                const w = container.getBoundingClientRect().width;
                setSplitRatio("gx-bottom", draggedRatio("gx-bottom", delta, w));
              }}
            />
            {visibleTerminals[3]
              ? renderPane(visibleTerminals[3], { width: `${(1 - getSplitRatio("gx-bottom")) * 100}%` }, 3)
              : <div style={{ width: `${(1 - getSplitRatio("gx-bottom")) * 100}%` }}>{emptyPane}</div>}
          </div>
        </div>
      )}

      {/* Zoomed pane (any layout) */}
      {zoomedPaneId && (() => {
        const s = sessions.find((s) => s.id === zoomedPaneId);
        return s ? (
          <div key={s.id} className="absolute inset-0 overflow-hidden">
            {slot(s.id)}
          </div>
        ) : null;
      })()}

      {/* Per-pane quick actions, in a popover on <body>: the dock's
          `contain: layout` would otherwise place a fixed menu inside it. */}
      {(() => {
        const qaSession = paneQuickActions ? sessions.find((s) => s.id === paneQuickActions) : undefined;
        const closeQA = () => setPaneQuickActions(null);
        return (
          <ToolbarPopover anchorRef={paneQuickActionsAnchor} open={!!qaSession} onClose={closeQA} width={224} className="py-1.5">
            {qaSession && (
              <TerminalQuickActions
                session={qaSession}
                onClose={closeQA}
                onRename={(s) => {
                  const result = window.prompt("Rename terminal", s.customLabel || s.label);
                  if (result && result.trim()) storeRenameSession(s.id, result.trim());
                }}
                onDuplicate={storeDuplicateSession}
                onUpdateSession={storeUpdateSession}
                onSetLayout={storeSetLayout}
                paneSize={paneSize(visibleTerminals.findIndex((s) => s.id === qaSession.id))}
              />
            )}
          </ToolbarPopover>
        );
      })()}

      {children}
    </div>
  );
}
