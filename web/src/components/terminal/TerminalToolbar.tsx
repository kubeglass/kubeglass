// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TerminalToolbar - Action bar above the terminal pane area.
 *
 * Primary actions (search, clear, new, fullscreen, close) stay visible.
 * Less-frequent actions are grouped in an overflow "More" menu to reduce
 * clutter and improve discoverability. All menus use portal-based
 * viewport-aware positioning to prevent edge clipping.
 */
import {
  Columns, Eraser, Expand,
  LayoutGrid, MoreVertical, Plus, Rows, Search, Shrink, Square, X,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { t } from "@/i18n";
import { dockKeyHint, withKeyHint } from "@/lib/extension-keys";
import { isShellSession } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { useDockSessions, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalLayout } from "@/types/terminal";

import { BroadcastIndicator } from "./BroadcastMode";
import { CommandHistory } from "./CommandHistory";
import { toggleRecording } from "./SessionRecorder";
import { TerminalMoreMenu } from "./TerminalMoreMenu";
import { TerminalTabBar } from "./TerminalTabBar";
import { ToolbarPopover } from "./ToolbarPopover";
const layoutOptions: { key: TerminalLayout; icon: React.ElementType; label: string; shortLabel: string }[] = [
  { key: "tabs", icon: Square, get label() { return t("terminalToolbar.singleTerminal"); }, get shortLabel() { return t("terminalToolbar.single"); } },
  { key: "split-h", icon: Columns, get label() { return t("terminalToolbar.splitSideBySide"); }, get shortLabel() { return t("terminalToolbar.split"); } },
  { key: "split-v", icon: Rows, get label() { return t("terminalToolbar.stackVertically"); }, get shortLabel() { return t("terminalToolbar.stack"); } },
  { key: "grid", icon: LayoutGrid, get label() { return t("terminalToolbar.fourTerminals"); }, get shortLabel() { return t("terminalToolbar.quad"); } },
];

interface TerminalToolbarProps {
  onNewTerminal: () => void;
  onShowQuickCmds: () => void;
  onShowColonCmds: () => void;
  onSearch: () => void;
  onClear: () => void;
  showQuickCmds: boolean;
  showColonCmds: boolean;
  activeSessionId: string | null;
}

/** Which sub-panel is visible from the overflow menu */
type SubPanel = "history" | null;

export function TerminalToolbar({
  onNewTerminal,
  onShowQuickCmds,
  onShowColonCmds,
  onSearch,
  onClear,
  showQuickCmds,
  showColonCmds,
  activeSessionId,
}: TerminalToolbarProps) {
  const layout = useTerminalStore((s) => s.layout);
  const setLayout = useTerminalStore((s) => s.setLayout);
  const isFullscreen = useTerminalStore((s) => s.isFullscreen);
  const setFullscreen = useTerminalStore((s) => s.setFullscreen);
  const setPanelOpen = useTerminalStore((s) => s.setPanelOpen);
  const broadcastMode = useTerminalStore((s) => s.broadcastMode);
  const sessions = useDockSessions();
  const navigate = useNavigate();

  const isSinglePane = layout === "tabs";
  const sessionCount = sessions.length;

  // Overflow menu state
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [subPanel, setSubPanel] = useState<SubPanel>(null);

  // Whether any sub-panel is showing from the More menu
  const anySubPanel = subPanel !== null;

  // Recording state for the active session
  const session = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : null;
  const isRecording = session?.isRecording ?? false;
  // Search and clear are a shell's; logs and YAML have their own.
  const shellTab = !!session && isShellSession(session);

  const handleMoreClick = useCallback(() => {
    if (anySubPanel) {
      setSubPanel(null);
    } else {
      setMoreOpen((v) => !v);
    }
  }, [anySubPanel]);

  const handleSubPanel = useCallback((panel: SubPanel) => {
    setMoreOpen(false);
    setSubPanel((prev) => (prev === panel ? null : panel));
  }, []);

  const handleToggleRecording = useCallback(() => {
    if (activeSessionId) toggleRecording(activeSessionId);
  }, [activeSessionId]);

  return (
    <div className="flex items-center h-9 sm:h-9 px-1.5 border-b border-border shrink-0 gap-1" role="toolbar" aria-label={t("terminalToolbar.terminalToolbar")}>
      {/* Layout picker - hidden on mobile (split/grid not useful on small screens) */}
      <div className="hidden sm:flex items-center bg-surface-inset rounded-lg p-0.5 gap-0.5 shrink-0">
        {layoutOptions.map((opt) => (
          <button
            key={opt.key}
            onClick={() => setLayout(opt.key)}
            className={cn(
              "inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium transition-all cursor-pointer",
              layout === opt.key
                ? "bg-surface text-accent shadow-sm"
                : "text-content-tertiary hover:text-content-secondary hover:bg-surface/50"
            )}
            title={opt.key === "split-h" ? withKeyHint(opt.label, "splitH") : opt.key === "split-v" ? withKeyHint(opt.label, "splitV") : opt.label}
            aria-label={opt.label}
            aria-keyshortcuts={opt.key === "split-h" ? dockKeyHint("splitH")?.aria : opt.key === "split-v" ? dockKeyHint("splitV")?.aria : undefined}
            aria-pressed={layout === opt.key}
          >
            <opt.icon className="w-3.5 h-3.5" />
            {layout === opt.key && <span>{opt.shortLabel}</span>}
          </button>
        ))}
      </div>

      {/* Separator - only when layout picker visible */}
      <div className="hidden sm:block w-px h-4 bg-border" />

      {isSinglePane && <TerminalTabBar onNewTerminal={onNewTerminal} />}

      {/* Multi-pane session count badge */}
      {!isSinglePane && sessionCount > 0 && (
        <div className="flex items-center gap-1 text-xs text-content-tertiary px-1">
          <span className="font-medium">{t("terminalToolbar.n.session", { count: sessionCount })}</span>
        </div>
      )}

      {/* The tab strip takes the room itself; a spacer would halve it. */}
      {!isSinglePane && <div className="flex-1" />}

      <div className="flex items-center gap-0.5 shrink-0">
        {/* Broadcast indicator */}
        {broadcastMode && <BroadcastIndicator />}

        {/* Recording indicator - shown only when actively recording */}
        {isRecording && (
          <div className="flex items-center gap-1 px-1.5 h-5 rounded-full bg-status-error/10 text-status-error text-xs font-bold mr-0.5">
            <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />{/* i18n-ignore */}
            REC
          </div>
        )}

        {/* Search - only in tabs mode (split/grid have per-pane) */}
        {isSinglePane && shellTab && (
          <button
            onClick={onSearch}
            className="inline-flex items-center justify-center w-8 h-8 sm:w-6 sm:h-6 rounded-md text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
            title={withKeyHint(t("terminalToolbar.searchTerminal"), "search")}
            aria-label={t("terminalToolbar.searchTerminal")}
            aria-keyshortcuts={dockKeyHint("search")?.aria}
          >
            <Search className="w-3.5 h-3.5" />
          </button>
        )}

        {/* Clear - only in tabs mode */}
        {isSinglePane && shellTab && (
          <button
            onClick={onClear}
            className="inline-flex items-center justify-center w-8 h-8 sm:w-6 sm:h-6 rounded-md text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
            title={withKeyHint(t("terminalToolbar.clearTerminal"), "clear")}
            aria-label={t("terminalToolbar.clearTerminal")}
            aria-keyshortcuts={dockKeyHint("clear")?.aria}
          >
            <Eraser className="w-3.5 h-3.5" />
          </button>
        )}

        {/* New terminal */}
        <button
          onClick={onNewTerminal}
          className="inline-flex items-center justify-center gap-1 h-8 sm:h-6 px-2 rounded-md text-content-tertiary hover:text-accent hover:bg-accent/10 transition-all cursor-pointer"
          title={withKeyHint(t("terminalToolbar.newTerminal"), "newTab")}
          aria-label={t("terminalToolbar.newTerminal")}
          aria-keyshortcuts={dockKeyHint("newTab")?.aria}
        >
          <Plus className="w-3.5 h-3.5" />
          <span className="text-xs font-medium hidden sm:inline">{t("terminalToolbar.new")}</span>
        </button>

        {/* Separator before overflow + structural */}
        <div className="w-px h-4 bg-border mx-0.5" />

        <button
          ref={moreRef}
          onClick={handleMoreClick}
          className={cn(
            "inline-flex items-center justify-center w-8 h-8 sm:w-6 sm:h-6 rounded-md transition-all cursor-pointer",
            moreOpen || anySubPanel
              ? "bg-accent-muted text-accent"
              : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset",
          )}
          title={t("terminalToolbar.moreActions")}
          aria-label={t("terminalToolbar.moreTerminalActions")}
          aria-expanded={moreOpen || anySubPanel}
          aria-haspopup="menu"
        >
          <MoreVertical className="w-3.5 h-3.5" />
        </button>

        {/* More menu popover */}
        <ToolbarPopover
          anchorRef={moreRef}
          open={moreOpen}
          onClose={() => setMoreOpen(false)}
          width={220}
        >
          <TerminalMoreMenu
            onQuickCmds={onShowQuickCmds}
            onColonCmds={onShowColonCmds}
            onHistory={() => handleSubPanel("history")}
            onRecording={handleToggleRecording}
            onSettings={() => void navigate("/settings?tab=terminal")}
            onClose={() => setMoreOpen(false)}
            showQuickCmds={showQuickCmds}
            showColonCmds={showColonCmds}
            showHistory={subPanel === "history"}
            activeSessionId={activeSessionId}
          />
        </ToolbarPopover>

        {/* Sub-panels rendered via portal, anchored to the More button */}
        {subPanel === "history" && activeSessionId && (
          <ToolbarPopover
            anchorRef={moreRef}
            open
            onClose={() => setSubPanel(null)}
            width={320}
          >
            <CommandHistory
              sessionId={activeSessionId}
              visible
              onClose={() => setSubPanel(null)}
              embedded
            />
          </ToolbarPopover>
        )}

        {/* Fullscreen */}
        <button
          onClick={() => setFullscreen(!isFullscreen)}
          className={cn(
            "inline-flex items-center justify-center w-8 h-8 sm:w-6 sm:h-6 rounded-md transition-all cursor-pointer",
            isFullscreen
              ? "bg-accent-muted text-accent"
              : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
          )}
          title={withKeyHint(isFullscreen ? t("terminalToolbar.exitFullscreen") : t("terminalToolbar.fullscreen"), "fullscreen")}
          aria-label={isFullscreen ? t("terminalToolbar.exitFullscreen") : t("terminalToolbar.fullscreen")}
          aria-keyshortcuts={dockKeyHint("fullscreen")?.aria}
          aria-pressed={isFullscreen}
        >
          {isFullscreen ? <Shrink className="w-3.5 h-3.5" /> : <Expand className="w-3.5 h-3.5" />}
        </button>

        {/* Hides the panel; its tabs keep running and are there when it opens again. */}
        <button
          onClick={() => { setPanelOpen(false); setFullscreen(false); }}
          className="inline-flex items-center justify-center w-8 h-8 sm:w-6 sm:h-6 rounded-md text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-all cursor-pointer"
          title={withKeyHint(t("dock.hide"), "togglePanel")}
          aria-label={t("dock.hide")}
          aria-keyshortcuts={dockKeyHint("togglePanel")?.aria}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
