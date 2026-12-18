// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TerminalTabBar - Drag-and-drop tab strip for terminal sessions.
 *
 * Renders sortable tabs via @dnd-kit, supporting rename-on-double-click,
 * close with middle-click, connection-state badges, and overflow scroll
 * for many open sessions. A tab's menus also move it left or right, so tabs
 * can be reordered without dragging them (WCAG 2.5.7).
 */
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowLeft,
  ArrowRight,
  ArrowRightToLine,
  ChevronDown,
  Circle,
  Columns2,
  Copy,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Radio,
  Rows2,
  Unplug,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { t } from "@/i18n";
import { useClusterColorOf } from "@/lib/cluster-colors";
import { withKeyHint } from "@/lib/extension-keys";
import { isShellSession } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { terminalConnections, useDockSessions, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { DockTabIcon, dockTabName } from "./DockTabIcon";
import { closeDockTab, closeDockTabs } from "./dockTabs";
import { TerminalQuickActions } from "./TerminalQuickActions";
import { ToolbarPopover } from "./ToolbarPopover";
/** Hook to detect horizontal scroll overflow and return edge shadow states. */
function useScrollShadows(ref: React.RefObject<HTMLElement | null>) {
  const [showLeft, setShowLeft] = useState(false);
  const [showRight, setShowRight] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => {
      setShowLeft(el.scrollLeft > 4);
      setShowRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    };
    check();
    el.addEventListener("scroll", check, { passive: true });
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => { el.removeEventListener("scroll", check); ro.disconnect(); };
  }, [ref]);

  return { showLeft, showRight };
}

interface TerminalTabBarProps {
  onNewTerminal: () => void;
}

function SortableTab({
  session,
  isActive,
  onSelect,
  onClose,
  onRename,
  onTogglePin,
  onContextMenu,
  onQuickActions,
}: {
  session: TerminalSession;
  isActive: boolean;
  onSelect: () => void;
  onClose: () => void;
  onRename: (label: string) => void;
  onTogglePin: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onQuickActions: (e: React.MouseEvent | React.KeyboardEvent) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState("");
  const colorOf = useClusterColorOf();
  const inputRef = useRef<HTMLInputElement>(null);
  const tabRef = useRef<HTMLDivElement>(null);

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: session.id });

  // Combine dnd-kit ref with our local ref
  const combinedRef = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node);
      tabRef.current = node;
    },
    [setNodeRef],
  );

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.3 : 1,
  };

  const startEditing = () => {
    setEditValue(session.customLabel || session.label);
    setEditing(true);
    setTimeout(() => inputRef.current?.select(), 0);
  };

  // The tab it is on stays in view: on a phone the strip has room for about one.
  useEffect(() => {
    if (isActive) tabRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [isActive]);

  // Listen for custom "start-rename" event from context menu
  useEffect(() => {
    const el = tabRef.current;
    if (!el) return;
    const handler = () => startEditing();
    el.addEventListener("start-rename", handler);
    return () => el.removeEventListener("start-rename", handler);
  });

  const finishEditing = () => {
    setEditing(false);
    if (editValue.trim() && editValue !== session.label) {
      onRename(editValue.trim());
    }
  };

  const label = session.customLabel || session.label;
  const broadcasting = useTerminalStore((s) => s.broadcastMode && s.broadcastTargets.includes(session.id));

  return (
    <div
      ref={combinedRef}
      style={{
        ...style,
        // Active tab: subtle cluster-color accent (VS Code flat style)
        ...(isActive
          ? {
              borderBottom: `1px solid ${colorOf(session.clusterContext).border}`,
              backgroundColor: `color-mix(in srgb, ${colorOf(session.clusterContext).border} 8%, var(--surface))`,
            }
          : {}),
      }}
      {...attributes}
      {...listeners}
      role="tab"
      tabIndex={0}
      aria-selected={isActive}
      aria-label={dockTabName(session, label)}
      className={cn(
        "group flex items-center gap-1.5 text-[0.8125rem] cursor-pointer select-none",
        "transition-colors duration-100 shrink-0",
        "px-2.5 h-[35px]",
        isActive
          ? "font-medium relative terminal-tab-active text-content"
          : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
      )}
      aria-keyshortcuts="Delete Shift+F10"
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(); return; }
        // The close and menu buttons are for the pointer only (a tab can't
        // contain buttons), so the tab itself takes their keys.
        if (e.key === "Delete") { e.preventDefault(); if (session.pinned) onTogglePin(); else onClose(); return; }
        if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) { e.preventDefault(); onSelect(); onQuickActions(e); }
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onTogglePin();
      }}
      onContextMenu={onContextMenu}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          if (!session.pinned) onClose();
        }
      }}
      data-session-id={session.id}
    >
      {/* Cluster color dot */}
      <div
        className="w-2 h-2 rounded-full shrink-0"
        style={{ backgroundColor: colorOf(session.clusterContext).border }}
        title={session.clusterDisplayName}
      />

      {/* Tab icon - always shown */}
      <DockTabIcon type={session.type} />

      {/* Typing here types in the other shells too */}
      {broadcasting && <Radio className="w-3 h-3 shrink-0 text-status-error" aria-label={t("broadcast.target")} />}

      {/* Recording indicator */}
      {session.isRecording && (
        <Circle className="w-2 h-2 fill-status-error text-status-error animate-pulse shrink-0" />
      )}

      {/* Label - always shown; pinned = regular, unpinned = italic */}
      {editing ? (
        <input
          ref={inputRef}
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onBlur={finishEditing}
          onKeyDown={(e) => {
            if (e.key === "Enter") finishEditing();
            if (e.key === "Escape") setEditing(false);
            e.stopPropagation();
          }}
          className="w-24 bg-transparent text-[0.8125rem] font-mono outline-none border-b border-accent focus-visible:ring-1 focus-visible:ring-accent"
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          onClick={(e) => e.stopPropagation()}
        />
      ) : (
        <span className={cn(
          // Narrow, a long name ends in an ellipsis, so the tab's start and its buttons show.
          "min-w-0 max-w-32 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[0.8125rem] leading-tight sm:max-w-none",
          !session.pinned ? "italic pr-0.5" : ""
        )} title={label}>
          {label}
        </span>
      )}

      {/* Disconnected badge (shells; logs and YAML say how they are doing themselves) */}
      {session.disconnected && isShellSession(session) && (
        <Unplug className="w-3 h-3 shrink-0 text-status-warning" aria-label={t("common.disconnected")} />
      )}

      {/* Quick actions chevron - visible on active tab */}
      {isActive && (
        // Pointer shortcut; the tab opens the same menu with Shift+F10.
        <span
          aria-hidden="true"
          className="w-4 h-4 flex items-center justify-center rounded-sm shrink-0 opacity-50 hover:opacity-100 transition-opacity hover:bg-surface-inset cursor-pointer"
          onClick={(e) => {
            e.stopPropagation();
            onQuickActions(e);
          }}
          title={t("terminalTabBar.quickActions")}
        >
          <ChevronDown className="w-3 h-3" />
        </span>
      )}

      {/* Close on hover (VS Code style). Pointer shortcut; the tab closes with Delete. */}
      <span
        aria-hidden="true"
        className={cn(
          "cursor-pointer",
          "group/btn w-5 h-5 flex items-center justify-center rounded-[3px] shrink-0 ml-auto",
          "transition-colors hover:bg-surface-inset",
          isActive
            ? "opacity-60 hover:opacity-100"
            : "opacity-0 group-hover:opacity-100"
        )}
        onClick={(e) => {
          e.stopPropagation();
          if (session.pinned) {
            onTogglePin();
            return;
          }
          onClose();
        }}
        title={session.pinned ? t("terminalTabBar.unpin") : withKeyHint(t("terminalTabBar.close"), "closeTab")}
      >
        {session.pinned ? (
          <span className="relative w-3.5 h-3.5">
            <Pin className="w-3.5 h-3.5 absolute inset-0 group-hover/btn:opacity-0 transition-opacity" aria-hidden="true" />
            <X className="w-3.5 h-3.5 absolute inset-0 opacity-0 group-hover/btn:opacity-100 transition-opacity" aria-hidden="true" />
          </span>
        ) : (
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        )}
      </span>
    </div>
  );
}

interface ContextMenuState {
  x: number;
  y: number;
  sessionId: string;
}

/** Tab scroll container with fade shadows when content overflows. */
function TabScrollContainer({
  sortedSessions, activeSessionId, sessions, setActiveSession, renameSession, togglePinSession, handleContextMenu, onQuickActions,
}: {
  sortedSessions: TerminalSession[];
  activeSessionId: string | null;
  sessions: TerminalSession[];
  setActiveSession: (id: string) => void;
  renameSession: (id: string, label: string) => void;
  togglePinSession: (id: string) => void;
  handleContextMenu: (e: React.MouseEvent, id: string) => void;
  onQuickActions: (sessionId: string, anchor: HTMLElement) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { showLeft, showRight } = useScrollShadows(scrollRef);

  return (
    <div className="relative flex-1 min-w-0">
      {showLeft && (
        <div className="absolute left-0 top-0 bottom-0 w-6 z-10 pointer-events-none bg-gradient-to-r from-surface to-transparent" />
      )}
      <div ref={scrollRef} className="flex items-center gap-0.5 flex-1 overflow-x-auto scrollbar-none" role="tablist" aria-label={t("terminalTabBar.terminalSessions")}>
        {sortedSessions.map((session) => (
          <SortableTab
            key={session.id}
            session={session}
            isActive={activeSessionId === session.id}
            onSelect={() => setActiveSession(session.id)}
            onClose={() => void closeDockTab(session.id)}
            onRename={(label) => renameSession(session.id, label)}
            onTogglePin={() => togglePinSession(session.id)}
            onContextMenu={(e) => handleContextMenu(e, session.id)}
            onQuickActions={(e) => {
              e.stopPropagation();
              onQuickActions(session.id, e.currentTarget as HTMLElement);
            }}
          />
        ))}
      </div>
      {/* Announce tab changes to screen readers. A tablist may hold only tabs, so this sits beside it. */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {activeSessionId && (() => {
          const s = sessions.find(s => s.id === activeSessionId);
          return s ? t("terminalTabBar.activeTerminal", { label: s.customLabel || s.label }) : '';
        })()}
      </div>
      {showRight && (
        <div className="absolute right-0 top-0 bottom-0 w-6 z-10 pointer-events-none bg-gradient-to-l from-surface to-transparent" />
      )}
    </div>
  );
}

export function TerminalTabBar(_props: TerminalTabBarProps) {
  const sessions = useDockSessions();
  const colorOf = useClusterColorOf();
  const activeSessionId = useTerminalStore((s) => s.activeSessionId);
  const setActiveSession = useTerminalStore((s) => s.setActiveSession);
  const togglePinSession = useTerminalStore((s) => s.togglePinSession);
  const renameSession = useTerminalStore((s) => s.renameSession);
  const reorderSessions = useTerminalStore((s) => s.reorderSessions);
  const duplicateSession = useTerminalStore((s) => s.duplicateSession);
  const setLayout = useTerminalStore((s) => s.setLayout);
  const updateSession = useTerminalStore((s) => s.updateSession);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [quickActionsFor, setQuickActionsFor] = useState<string | null>(null);
  const quickActionsAnchor = useRef<HTMLElement | null>(null);
  const openQuickActions = useCallback((sessionId: string, anchor: HTMLElement) => {
    quickActionsAnchor.current = anchor;
    setQuickActionsFor((open) => (open === sessionId ? null : sessionId));
  }, []);
  const [activeDragId, setActiveDragId] = useState<string | null>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor)
  );

  // The store's indices: its sessions include the pages' own shells, which the tab bar leaves out.
  const moveTab = useCallback((id: string, to: string) => {
    const all = useTerminalStore.getState().sessions;
    const fromIndex = all.findIndex((s) => s.id === id);
    const toIndex = all.findIndex((s) => s.id === to);
    if (fromIndex !== -1 && toIndex !== -1) reorderSessions(fromIndex, toIndex);
  }, [reorderSessions]);

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      setActiveDragId(event.active.id as string);
    },
    []
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveDragId(null);
      const { active, over } = event;
      if (over && active.id !== over.id) moveTab(active.id as string, over.id as string);
    },
    [moveTab]
  );

  const handleDragCancel = useCallback(() => {
    setActiveDragId(null);
  }, []);

  // Sort sessions: pinned tabs first (preserving relative order within each group)
  const sortedSessions = useMemo(
    () => [...sessions].sort((a, b) => {
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;
      return 0;
    }),
    [sessions],
  );

  /** The session currently being dragged (for overlay). */
  const activeDragSession = activeDragId
    ? sortedSessions.find((s) => s.id === activeDragId) ?? sessions.find((s) => s.id === activeDragId)
    : null;

  // The tab next to this one, on the side `step` points to. Pinned tabs sit
  // ahead of the rest, so a tab moves only among tabs pinned as it is.
  const neighbor = useCallback((id: string, step: -1 | 1) => {
    const at = sortedSessions.findIndex((s) => s.id === id);
    const next = sortedSessions[at + step];
    return at !== -1 && next && !!next.pinned === !!sortedSessions[at]!.pinned ? next : undefined;
  }, [sortedSessions]);

  /** Moving a tab left or right, where it can go. */
  const moveActions = useCallback((id: string) => {
    const move = (step: -1 | 1) => {
      const next = neighbor(id, step);
      if (!next) return undefined;
      return () => moveTab(id, next.id);
    };
    return { left: move(-1), right: move(1) };
  }, [neighbor, moveTab]);

  const handleContextMenu = (e: React.MouseEvent, sessionId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, sessionId });
  };

  const closeContextMenu = () => setContextMenu(null);

  const contextMenuActions = useMemo(() => {
    if (!contextMenu) return [];

    const session = sessions.find((s) => s.id === contextMenu.sessionId);
    if (!session) return [];

    const isPinned = !!session.pinned;
    const isConnected = !!session.connected;
    const isDisconnected = !!session.disconnected;
    const sessionIdx = sessions.findIndex((s) => s.id === contextMenu.sessionId);
    const hasOtherClosable = sessions.some((s) => s.id !== contextMenu.sessionId && !s.pinned);
    const hasClosableToRight = sessions.some(
      (s, i) => i > sessionIdx && !s.pinned,
    );

    type Action = { label: string; icon?: React.ElementType; shortcut?: string; action: () => void; disabled?: boolean };
    type Separator = { type: "separator" };
    type Item = Action | Separator;
    const items: Item[] = [];

    items.push({
      label: isPinned ? t("terminalTabBar.unpinTab") : t("terminalTabBar.pinTab"),
      icon: isPinned ? PinOff : Pin,
      shortcut: t("terminalTabBar.doubleClick"),
      action: () => {
        togglePinSession(contextMenu.sessionId);
        closeContextMenu();
      },
    });

    items.push({
      label: t("terminalTabBar.rename"),
      icon: Pencil,
      action: () => {
        // Programmatically trigger inline rename via custom event (not double-click, since that now pins)
        const tab = document.querySelector(`[data-session-id="${contextMenu.sessionId}"]`);
        if (tab) {
          tab.dispatchEvent(new CustomEvent("start-rename", { bubbles: true }));
        }
        closeContextMenu();
      },
    });
    // Two editors of one object would each apply over the other.
    if (session.type !== "yaml-edit") {
      items.push({
        label: t("terminalTabBar.duplicate"),
        icon: Copy,
        action: () => {
          duplicateSession(contextMenu.sessionId);
          closeContextMenu();
        },
      });
    }
    const move = moveActions(contextMenu.sessionId);
    items.push({
      label: t("terminalTabBar.moveLeft"),
      icon: ArrowLeft,
      disabled: !move.left,
      action: () => {
        move.left?.();
        closeContextMenu();
      },
    });
    items.push({
      label: t("terminalTabBar.moveRight"),
      icon: ArrowRight,
      disabled: !move.right,
      action: () => {
        move.right?.();
        closeContextMenu();
      },
    });

    items.push({ type: "separator" });
    items.push({
      label: t("terminalTabBar.splitHorizontal"),
      icon: Columns2,
      action: () => {
        setLayout("split-h");
        closeContextMenu();
      },
    });
    items.push({
      label: t("terminalTabBar.splitVertical"),
      icon: Rows2,
      action: () => {
        setLayout("split-v");
        closeContextMenu();
      },
    });

    if (!isShellSession(session)) {
      // Logs and YAML keep themselves up to date.
    } else if (isConnected) {
      items.push({ type: "separator" });
      items.push({
        label: t("terminalTabBar.disconnect"),
        icon: Unplug,
        action: () => {
          terminalConnections[contextMenu.sessionId]?.disconnect();
          closeContextMenu();
        },
      });
    } else if (isDisconnected) {
      items.push({ type: "separator" });
      items.push({
        label: t("terminalTabBar.reconnect"),
        icon: Plug,
        action: () => {
          terminalConnections[contextMenu.sessionId]?.reconnect();
          closeContextMenu();
        },
      });
    }

    items.push({ type: "separator" });
    items.push({
      label: t("common.close"),
      icon: X,
      action: () => {
        void closeDockTab(contextMenu.sessionId);
        closeContextMenu();
      },
    });
    items.push({
      label: t("terminalTabBar.closeOthers"),
      icon: XCircle,
      disabled: !hasOtherClosable,
      action: () => {
        void closeDockTabs(sessions.filter((s) => s.id !== contextMenu.sessionId && !s.pinned).map((s) => s.id));
        closeContextMenu();
      },
    });
    items.push({
      label: t("terminalTabBar.closeToTheRight"),
      icon: ArrowRightToLine,
      disabled: !hasClosableToRight,
      action: () => {
        const idx = sessions.findIndex((s) => s.id === contextMenu.sessionId);
        void closeDockTabs(sessions.filter((s, i) => i > idx && !s.pinned).map((s) => s.id));
        closeContextMenu();
      },
    });

    return items;
  }, [
    contextMenu,
    sessions,
    togglePinSession,
    duplicateSession,
    moveActions,
    setLayout,
  ]);

  return (
    <>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={handleDragStart} onDragEnd={handleDragEnd} onDragCancel={handleDragCancel}>
        <SortableContext items={sortedSessions.map((s) => s.id)} strategy={horizontalListSortingStrategy}>
          <TabScrollContainer sortedSessions={sortedSessions} activeSessionId={activeSessionId} sessions={sessions} setActiveSession={setActiveSession} renameSession={renameSession} togglePinSession={togglePinSession} handleContextMenu={handleContextMenu} onQuickActions={openQuickActions} />
        </SortableContext>

        {/* Floating drag overlay */}
        <DragOverlay dropAnimation={{ duration: 200, easing: "ease" }}>
          {activeDragSession ? (
            <div
              className={cn(
                "flex items-center gap-1.5 text-[0.8125rem] select-none",
                "px-2.5 h-[35px] shrink-0",
                "bg-surface-elevated text-content border border-accent/30",
                "shadow-lg rounded-sm",
                "pointer-events-none font-medium"
              )}
              style={{ opacity: 0.9 }}
            >
              <div
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: colorOf(activeDragSession.clusterContext).border }}
              />
              <DockTabIcon type={activeDragSession.type} />
              <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[0.8125rem] leading-tight">
                {activeDragSession.customLabel || activeDragSession.label}
              </span>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      {/* Context menu. The panel's `contain: layout` makes it the box fixed
          elements sit in, so menus go to <body> to be placed in the window. */}
      {contextMenu && createPortal(
        <>
          <div className="fixed inset-0 z-40" onClick={closeContextMenu} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') closeContextMenu(); }} role="button" tabIndex={0} aria-label={t("terminalTabBar.closeContextMenu")} />
          <div
            className="kg-dropdown-surface fixed z-50 w-max min-w-52 max-w-72 bg-surface-elevated border border-border rounded-lg shadow-dropdown py-1 animate-fade-in"
            style={{
              // As wide as its longest item, up to 18rem, and inside the window.
              left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 296)),
              top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 8 - contextMenuActions.reduce((h, item) => h + ("type" in item ? 9 : 28), 8))),
            }}
            role="menu"
            aria-label={t("terminalTabBar.terminalTabContextMenu")}
          >
            {contextMenuActions.map((item, i) =>
              "type" in item && item.type === "separator" ? (
                <div key={i} role="separator" className="h-px bg-border/60 my-1" />
              ) : (
                <button
                  key={i}
                  role="menuitem"
                  onClick={"action" in item ? item.action : undefined}
                  disabled={"disabled" in item ? !!item.disabled : false}
                  className={cn(
                    "w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 transition-colors",
                    "hover:bg-surface-inset focus-visible:bg-surface-inset focus-visible:outline-none",
                    "disabled" in item && item.disabled
                      ? "opacity-40 cursor-not-allowed"
                      : "text-content"
                  )}
                >
                  {"icon" in item && item.icon
                    ? (() => { const Icon = item.icon; return <Icon className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />; })()
                    : <span className="w-3.5 shrink-0" />}
                  <span className="flex-1">{"label" in item ? item.label : ""}</span>
                  {"shortcut" in item && item.shortcut && (
                    <kbd className="ml-auto shrink-0 whitespace-nowrap pl-2 text-xs text-content-tertiary font-mono">
                      {item.shortcut}
                    </kbd>
                  )}
                </button>
              )
            )}
          </div>
        </>,
        document.body,
      )}
      {/* Quick actions dropdown, from the chevron on the active tab */}
      {(() => {
        const qaSession = quickActionsFor ? sessions.find((s) => s.id === quickActionsFor) : undefined;
        const closeQA = () => setQuickActionsFor(null);
        return (
          <ToolbarPopover anchorRef={quickActionsAnchor} open={!!qaSession} onClose={closeQA} width={224} align="start" className="py-1.5">
            {qaSession && (
              <TerminalQuickActions
                session={qaSession}
                onClose={closeQA}
                onRename={(s) => {
                  const tab = document.querySelector(`[data-session-id="${s.id}"]`);
                  if (tab) tab.dispatchEvent(new CustomEvent("start-rename", { bubbles: true }));
                }}
                onDuplicate={duplicateSession}
                onUpdateSession={updateSession}
                onSetLayout={setLayout}
                showConnectionActions
                onMove={moveActions(qaSession.id)}
              />
            )}
          </ToolbarPopover>
        );
      })()}
    </>
  );
}
