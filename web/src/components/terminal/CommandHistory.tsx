// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * CommandHistory - Scrollable list of recently executed terminal commands.
 *
 * Lists the commands typed in a session; a click types one at the prompt, to run with Enter.
 * Integrates with the terminal store for cross-session persistence.
 */
import { Clock, CornerDownLeft } from "lucide-react";
import { useEffect, useRef } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { terminalInputCallbacks, useTerminalStore } from "@/stores/terminalStore";
interface CommandHistoryProps {
  sessionId: string;
  visible: boolean;
  onClose: () => void;
  /** When true, renders content only (no positioning wrapper) - used inside ToolbarPopover */
  embedded?: boolean;
}

export function CommandHistory({ sessionId, visible, onClose, embedded }: CommandHistoryProps) {
  const commandHistory = useTerminalStore((s) => s.commandHistory);
  const panelRef = useRef<HTMLDivElement>(null);

  const history = commandHistory[sessionId] ?? [];

  // Close when clicking outside - only when NOT embedded (portal handles it)
  useEffect(() => {
    if (!visible || embedded) return;
    const handleClick = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClick);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClick);
    };
  }, [visible, onClose, embedded]);

  // Types the command at the prompt without running it: the user reads it and presses Enter.
  const handleRunCommand = (cmd: string) => {
    const cb = terminalInputCallbacks[sessionId];
    if (cb) cb(cmd.replace(/[\r\n]+$/, ""));
    onClose();
  };

  if (!visible) return null;

  const content = (
    <>
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
        <Clock className="w-3.5 h-3.5 text-content-tertiary" />
        <span className="text-xs font-semibold text-content flex-1">{t("commandHistory.commandHistory")}</span>
        <span className="text-xs text-content-tertiary">
          {t("commandHistory.n.entries", { count: history.length })}
        </span>
      </div>

      {/* List */}
      <div className="max-h-64 overflow-y-auto">
        {history.length === 0 && (
          <div className="py-8 text-center text-xs text-content-tertiary">
            <Clock className="w-5 h-5 mx-auto mb-2 opacity-40" />
            {t("commandHistory.noCommandsInHistory")}
          </div>
        )}
        {history.map((cmd, idx) => (
          <button
            key={`${idx}-${cmd}`}
            onClick={() => handleRunCommand(cmd)}
            className={cn(
              "w-full text-left px-3 py-1.5 flex items-start gap-2 transition-colors cursor-pointer group",
              "hover:bg-surface-inset"
            )}
          >
            <span className="text-xs text-content-tertiary font-mono w-5 text-right shrink-0">
              {history.length - idx}
            </span>
            {/* Whole, wrapped: what Enter would run is all on screen. */}
            <span className="flex-1 min-w-0 whitespace-pre-wrap break-all text-xs font-mono text-content-secondary group-hover:text-content">
              {cmd}
            </span>
            <CornerDownLeft className="w-3 h-3 text-content-tertiary opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
          </button>
        ))}
      </div>
    </>
  );

  // Embedded mode: content only (ToolbarPopover provides the shell)
  if (embedded) return content;

  return (
    <div
      ref={panelRef}
      className="kg-dropdown-surface absolute top-full right-0 mt-1 w-80 max-w-[calc(100vw-1.5rem)] bg-surface-elevated border border-border rounded-xl shadow-dropdown z-30 animate-fade-in overflow-hidden"
    >
      {content}
    </div>
  );
}
