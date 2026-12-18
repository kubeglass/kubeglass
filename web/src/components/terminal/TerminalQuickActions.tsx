// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Per-terminal quick actions dropdown. */
import {
  ArrowLeft,
  ArrowRight,
  Circle,
  Clock,
  Columns2,
  Copy,
  Download,
  Eraser,
  Minus,
  Pencil,
  Plug,
  Plus,
  Rows2,
  Scaling,
  ScrollText,
  Square,
  Type,
  Unplug,
} from "lucide-react";
import { useState } from "react";

import { t } from "@/i18n";
import { dockKeyHint } from "@/lib/extension-keys";
import { isShellSession } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import {
  terminalClearCallbacks,
  terminalConnections,
  terminalInputCallbacks,
  useTerminalStore,
} from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { downloadRecording, recordingOf, toggleRecording } from "./SessionRecorder";
interface TerminalQuickActionsProps {
  session: TerminalSession;
  onClose: () => void;
  onRename: (session: TerminalSession) => void;
  onDuplicate: (sessionId: string) => void;
  onUpdateSession: (id: string, updates: Partial<TerminalSession>) => void;
  onSetLayout: (layout: "split-h" | "split-v") => void;
  /** Show disconnect/reconnect (tab mode). */
  showConnectionActions?: boolean;
  /**
   * Move the tab one place along the bar (tab mode), so tabs can be
   * reordered without dragging them. A side the tab can't go is left out.
   */
  onMove?: { left?: () => void; right?: () => void };
  /**
   * Grow or shrink this pane of a split, besides dragging the dividers.
   * A way it can't go any further is left out.
   */
  paneSize?: { smaller?: () => void; larger?: () => void };
}

export function TerminalQuickActions({
  session,
  onClose,
  onRename,
  onDuplicate,
  onUpdateSession,
  onSetLayout,
  showConnectionActions,
  onMove,
  paneSize,
}: TerminalQuickActionsProps) {
  const [view, setView] = useState<"menu" | "history">("menu");

  const commandHistory = useTerminalStore((s) => s.commandHistory);
  const recordings = useTerminalStore((s) => s.recordings);

  const history = commandHistory[session.id] ?? [];
  const isRecording = session.isRecording ?? false;
  // Font, history, recording and clearing are a shell's; logs and YAML have their own controls.
  const shell = isShellSession(session);
  // Its recording once it has stopped, to save.
  const saved = isRecording ? undefined : recordingOf(recordings, session.id);

  const handleToggleRecording = () => {
    toggleRecording(session.id);
    onClose();
  };

  const handleClear = () => {
    const cb = terminalClearCallbacks[session.id];
    if (cb) cb();
    onClose();
  };

  // Types the command at the prompt without running it: the user reads it and presses Enter.
  const handleReplayCommand = (cmd: string) => {
    const cb = terminalInputCallbacks[session.id];
    if (cb) cb(cmd.replace(/[\r\n]+$/, ""));
    onClose();
  };

  if (view === "history") {
    return (
      <div role="menu" aria-label={t("terminalQuickActions.commandHistory")}>
        {/* Header */}
        <div className="flex items-center gap-2 px-3 py-2 border-b border-border/60">
          <button
            onClick={() => setView("menu")}
            className="w-5 h-5 flex items-center justify-center rounded hover:bg-surface-inset text-content-tertiary hover:text-content transition-colors cursor-pointer"
            aria-label={t("terminalQuickActions.backToMenu")}
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <Clock className="w-3.5 h-3.5 text-content-tertiary" aria-hidden="true" />
          <span className="text-xs font-semibold text-content flex-1">{t("terminalQuickActions.commandHistory")}</span>
          <span className="text-xs text-content-tertiary tabular-nums">
            {history.length}
          </span>
        </div>
        {/* List */}
        <div className="max-h-56 overflow-y-auto">
          {history.length === 0 ? (
            <div className="py-6 text-center text-xs text-content-tertiary">
              <Clock className="w-4 h-4 mx-auto mb-1.5 opacity-40" aria-hidden="true" />
              {t("terminalQuickActions.noCommandsYet")}
            </div>
          ) : (
            history.map((cmd, idx) => (
              <button
                key={`${idx}-${cmd}`}
                role="menuitem"
                onClick={() => handleReplayCommand(cmd)}
                className="w-full text-left px-3 py-1.5 flex items-start gap-2 hover:bg-surface-inset transition-colors cursor-pointer group"
              >
                <span className="text-xs text-content-tertiary font-mono w-4 text-right shrink-0 tabular-nums">
                  {history.length - idx}
                </span>
                {/* Whole, wrapped: what Enter would run is all on screen. */}
                <span className="flex-1 min-w-0 whitespace-pre-wrap break-all text-xs font-mono text-content-secondary group-hover:text-content">
                  {cmd}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <div role="menu" aria-label={t("terminalQuickActions.quickTerminalActions")}>
      {shell && <div className="px-3 py-1.5 flex items-center gap-2">
        <Type className="w-3.5 h-3.5 text-content-tertiary shrink-0" aria-hidden="true" />
        <span className="text-xs text-content-secondary flex-1">{t("terminalQuickActions.fontSize")}</span>
        <div className="flex items-center gap-1">
          <button
            onClick={(e) => {
              e.stopPropagation();
              onUpdateSession(session.id, { fontSize: Math.max(9, (session.fontSize || 12) - 1) });
            }}
            className="w-5 h-5 flex items-center justify-center rounded bg-surface-inset hover:bg-border text-content-tertiary hover:text-content transition-colors cursor-pointer"
            aria-label={t("terminalQuickActions.decreaseFontSize")}
          >
            <Minus className="w-3 h-3" />
          </button>
          <span className="text-xs font-mono text-content w-5 text-center tabular-nums">
            {session.fontSize || 12}
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onUpdateSession(session.id, { fontSize: Math.min(24, (session.fontSize || 12) + 1) });
            }}
            className="w-5 h-5 flex items-center justify-center rounded bg-surface-inset hover:bg-border text-content-tertiary hover:text-content transition-colors cursor-pointer"
            aria-label={t("terminalQuickActions.increaseFontSize")}
          >
            <Plus className="w-3 h-3" />
          </button>
        </div>
      </div>}

      {paneSize && (
        <div className="px-3 py-1.5 flex items-center gap-2">
          <Scaling className="w-3.5 h-3.5 text-content-tertiary shrink-0" aria-hidden="true" />
          <span className="text-xs text-content-secondary flex-1">{t("terminalQuickActions.paneSize")}</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); paneSize.smaller?.(); }}
              disabled={!paneSize.smaller}
              className="w-5 h-5 flex items-center justify-center rounded bg-surface-inset hover:bg-border text-content-tertiary hover:text-content transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-surface-inset"
              aria-label={t("terminalQuickActions.smallerPane")}
            >
              <Minus className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); paneSize.larger?.(); }}
              disabled={!paneSize.larger}
              className="w-5 h-5 flex items-center justify-center rounded bg-surface-inset hover:bg-border text-content-tertiary hover:text-content transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-surface-inset"
              aria-label={t("terminalQuickActions.largerPane")}
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      <div role="separator" className="h-px bg-border/60 my-1" />

      <MenuItem icon={Pencil} label={t("terminalQuickActions.rename")} onClick={() => { onRename(session); onClose(); }} />
      {session.type !== "yaml-edit" && <MenuItem icon={Copy} label={t("terminalQuickActions.duplicate")} onClick={() => { onDuplicate(session.id); onClose(); }} />}
      {session.type === "pod-exec" && session.namespace && session.pod && (
        <MenuItem
          icon={ScrollText}
          label={t("dock.logsBeside")}
          onClick={() => { useTerminalStore.getState().requestPodLogs(session.namespace!, session.pod!, session.container, { beside: session.id, cluster: session.clusterContext }); onClose(); }}
        />
      )}
      {onMove && (
        <>
          <MenuItem icon={ArrowLeft} label={t("terminalTabBar.moveLeft")} disabled={!onMove.left} onClick={() => { onMove.left?.(); onClose(); }} />
          <MenuItem icon={ArrowRight} label={t("terminalTabBar.moveRight")} disabled={!onMove.right} onClick={() => { onMove.right?.(); onClose(); }} />
        </>
      )}

      {shell && <>
      <div role="separator" className="h-px bg-border/60 my-1" />

      <button
        role="menuitem"
        onClick={() => setView("history")}
        className="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 text-content hover:bg-surface-inset transition-colors cursor-pointer"
      >
        <Clock className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
        <span className="flex-1">{t("terminalQuickActions.commandHistory")}</span>
        {history.length > 0 && (
          <span className="text-xs text-content-tertiary bg-surface-inset px-1.5 py-0.5 rounded-full font-mono tabular-nums">
            {history.length}
          </span>
        )}
      </button>

      <button
        role="menuitem"
        onClick={handleToggleRecording}
        className={cn(
          "w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 transition-colors cursor-pointer",
          isRecording
            ? "text-status-error hover:bg-status-error/10"
            : "text-content hover:bg-surface-inset",
        )}
      >
        {isRecording ? (
          <Square className="w-3.5 h-3.5 shrink-0 fill-current" aria-hidden="true" />
        ) : (
          <Circle className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
        )}
        <span className="flex-1">{isRecording ? t("terminalQuickActions.stopRecording") : t("terminalQuickActions.startRecording")}</span>
        {isRecording && (
          <span className="w-1.5 h-1.5 rounded-full bg-status-error animate-pulse" />
        )}
      </button>

      {saved && <MenuItem icon={Download} label={t("recorder.downloadCast")} onClick={() => { downloadRecording(saved, "cast"); onClose(); }} />}

      <MenuItem icon={Eraser} label={t("terminalQuickActions.clear")} shortcut={dockKeyHint("clear")?.label} onClick={handleClear} />
      </>}

      <div role="separator" className="h-px bg-border/60 my-1" />

      <MenuItem icon={Columns2} label={t("terminalQuickActions.splitHorizontal")} shortcut={dockKeyHint("splitH")?.label} onClick={() => { onSetLayout("split-h"); onClose(); }} />
      <MenuItem icon={Rows2} label={t("terminalQuickActions.splitVertical")} shortcut={dockKeyHint("splitV")?.label} onClick={() => { onSetLayout("split-v"); onClose(); }} />

      {showConnectionActions && shell && session.connected && (
        <>
          <div role="separator" className="h-px bg-border/60 my-1" />
          <MenuItem
            icon={Unplug}
            label={t("terminalQuickActions.disconnect")}
            onClick={() => { terminalConnections[session.id]?.disconnect(); onClose(); }}
          />
        </>
      )}
      {showConnectionActions && shell && session.disconnected && (
        <>
          <div role="separator" className="h-px bg-border/60 my-1" />
          <MenuItem
            icon={Plug}
            label={t("terminalQuickActions.reconnect")}
            onClick={() => { terminalConnections[session.id]?.reconnect(); onClose(); }}
          />
        </>
      )}
    </div>
  );
}

function MenuItem({
  icon: Icon,
  label,
  shortcut,
  disabled,
  onClick,
}: {
  icon: React.ElementType;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 text-content hover:bg-surface-inset transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
    >
      <Icon className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
      <span className="flex-1">{label}</span>
      {shortcut && (
        <kbd className="text-xs text-content-tertiary font-mono">{shortcut}</kbd>
      )}
    </button>
  );
}
