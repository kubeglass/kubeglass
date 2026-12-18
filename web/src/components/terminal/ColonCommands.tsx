// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ColonCommands - Vim-style colon command interpreter for the terminal.
 *
 * Activated by typing ":" in the dock, outside a shell. It has
 * the terminal's own commands (:q closes the panel, :split, :vsplit,
 * :theme, :clear, :export, :w, :tab…), completed by their start; any
 * other word opens the command palette with it, so ":po" and ":ctx prod"
 * do what they do there.
 */
import { Command } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { Kbd } from "@/components/ui";
import { shownFilterParam } from "@/hooks/useDraftSearchParam";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { writeClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { isDockSession, newTerminalSessionId, terminalClearCallbacks, terminalInstances, useTerminalStore } from "@/stores/terminalStore";

import { closeDockTab, closeDockTabs } from "./dockTabs";
import { downloadRecording, recordingOf } from "./SessionRecorder";
interface ColonCommand {
  alias: string;
  label: string;
  description: string;
  action: "close" | "split" | "vsplit" | "theme" | "clear" | "export" | "help" | "filter" | "tabnew" | "tabclose" | "tabonly" | "write" | "wq";
  requiresArg?: boolean;
  argPlaceholder?: string;
}

/**
 * The terminal's own commands. Any other word goes to the command palette's
 * ":" (":po", ":ctx prod"), so a word means the same here as there.
 */
const colonCommands: ColonCommand[] = [
  { alias: "filter", get label() { return t("terminal.colon.filter"); }, get description() { return t("terminal.colon.applyLabelFilterTo"); }, action: "filter", requiresArg: true, /* i18n-ignore */ argPlaceholder: "label=value" },
  { alias: "split", get label() { return t("terminal.colon.splitHorizontal"); }, get description() { return t("terminal.colon.splitTerminalHorizontally"); }, action: "split" },
  { alias: "vsplit", get label() { return t("terminal.colon.splitVertical"); }, get description() { return t("terminal.colon.splitTerminalVertically"); }, action: "vsplit" },
  { alias: "theme", get label() { return t("terminal.colon.toggleTheme"); }, get description() { return t("terminal.colon.switchBetweenDarkAnd"); }, action: "theme" },
  { alias: "clear", get label() { return t("terminal.colon.clearTerminal"); }, get description() { return t("terminal.colon.clearTheActiveTerminal"); }, action: "clear" },
  { alias: "export", get label() { return t("terminal.colon.exportRecording"); }, get description() { return t("terminal.colon.exportTheActiveRecording"); }, action: "export" },
  { alias: "help", get label() { return t("common.keyboardShortcuts"); }, get description() { return t("terminal.colon.showTheKeyboardShortcuts"); }, action: "help" },
  // Vim-style commands
  { alias: "w", get label() { return t("terminal.colon.write"); }, get description() { return t("terminal.colon.copyScrollbackBufferTo"); }, action: "write" },
  { alias: "wq", get label() { return t("terminal.colon.writeQuit"); }, get description() { return t("terminal.colon.copyScrollbackAndClose"); }, action: "wq" },
  { alias: "tabnew", get label() { return t("terminal.colon.newTab"); }, get description() { return t("terminal.colon.openANewTerminal"); }, action: "tabnew" },
  { alias: "tabc", get label() { return t("terminal.colon.closeTab"); }, get description() { return t("terminal.colon.closeCurrentTerminalTab"); }, action: "tabclose" },
  { alias: "tabclose", get label() { return t("terminal.colon.closeTab"); }, get description() { return t("terminal.colon.closeCurrentTerminalTab"); }, action: "tabclose" },
  { alias: "tabo", get label() { return t("terminal.colon.tabOnly"); }, get description() { return t("terminal.colon.closeAllOtherTerminal"); }, action: "tabonly" },
  { alias: "tabonly", get label() { return t("terminal.colon.tabOnly"); }, get description() { return t("terminal.colon.closeAllOtherTerminal"); }, action: "tabonly" },
  { alias: "qa", get label() { return t("terminal.colon.quitAll"); }, get description() { return t("terminal.colon.closeAllTerminalTabs"); }, action: "close" },
  { alias: "q", get label() { return t("terminal.colon.quit"); }, get description() { return t("terminal.colon.closeTerminalPanel"); }, action: "close" },
  { alias: "quit", get label() { return t("terminal.colon.quit"); }, get description() { return t("terminal.colon.closeTerminalPanel"); }, action: "close" },
];

/** The command's name with the typed start marked, as vim completes commands by their start. */
function highlightMatch(text: string, query: string): React.ReactNode {
  if (!query || !text.startsWith(query)) return text;
  return (
    <>
      <span className="text-accent font-semibold">{text.slice(0, query.length)}</span>
      {text.slice(query.length)}
    </>
  );
}

/** A row of the list: one of the terminal's commands, or the typed text for the command palette. */
type Entry = { cmd: ColonCommand } | { palette: string };

interface ColonCommandsProps {
  visible: boolean;
  onClose: () => void;
}

export function ColonCommands({ visible, onClose }: ColonCommandsProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const setPanelOpen = useTerminalStore((s) => s.setPanelOpen);
  const setFullscreen = useTerminalStore((s) => s.setFullscreen);
  const setLayout = useTerminalStore((s) => s.setLayout);

  // "filter app=web": the command is the first word, the rest its argument.
  const [head = "", ...rest] = query.trim().split(/\s+/);
  const word = head.toLowerCase();
  const withArg = rest.length > 0;
  const filtered = useMemo<Entry[]>(() => {
    if (!word) return colonCommands.map((cmd) => ({ cmd }));
    const own = colonCommands
      .filter((cmd) => cmd.alias.startsWith(word) && (!withArg || (cmd.requiresArg && cmd.alias === word)))
      .sort((a, b) => Number(b.alias === word) - Number(a.alias === word) || a.alias.length - b.alias.length)
      .map((cmd) => ({ cmd }));
    // Not one of the terminal's own: the palette's ":" has kinds, pages and :ctx.
    const isOwn = colonCommands.some((cmd) => cmd.alias === word);
    return isOwn ? own : [...own, { palette: query.trim() }];
  }, [query, word, withArg]);

  // A new query starts from the top match.
  useOnChange(query, () => setSelectedIndex(0));

  // Each time the prompt opens, start empty.
  useOnChange(visible, (isVisible) => {
    if (!isVisible) return;
    setQuery("");
    setSelectedIndex(0);
  });

  useEffect(() => {
    if (visible) {
      // Small delay to let the overlay render before focusing
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [visible]);

  // Scroll selected item into view
  useEffect(() => {
    if (!listRef.current) return;
    const el = listRef.current.children[selectedIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const executeCommand = useCallback(
    (cmd: ColonCommand) => {
      if (cmd.action === "close") {
        setPanelOpen(false);
        setFullscreen(false);
      } else if (cmd.action === "split") {
        setLayout("split-h");
      } else if (cmd.action === "vsplit") {
        setLayout("split-v");
      } else if (cmd.action === "theme") {
        const appState = useAppStore.getState();
        appState.setTheme(appState.theme === "dark" ? "light" : "dark");
      } else if (cmd.action === "clear") {
        const { activeSessionId, focusedPaneId, layout: currentLayout } = useTerminalStore.getState();
        const targetId = currentLayout === "tabs" ? activeSessionId : (focusedPaneId || activeSessionId);
        if (targetId) {
          const cb = terminalClearCallbacks[targetId];
          if (cb) cb();
        }
      } else if (cmd.action === "export") {
        const { recordings, activeSessionId: sid } = useTerminalStore.getState();
        const rec = sid ? recordingOf(recordings, sid) : undefined;
        if (rec) downloadRecording(rec, "cast");
        else kubeToast.info(t("recorder.nothingToExport"));
      } else if (cmd.action === "help") {
        useAppStore.getState().setShortcutsModalOpen(true);
      } else if (cmd.action === "filter") {
        const arg = query.replace(/^filter\s*/, "").trim();
        if (arg) {
          // The lists' filter takes label terms (app=web) as well as text.
          // The rest of the address stays: its cluster (ctx) and namespace (ns).
          // The list on screen's: on a page of several, its own parameter.
          const params = new URLSearchParams(location.search);
          params.set(shownFilterParam(), arg);
          void navigate({ pathname: location.pathname, search: `?${params.toString()}` });
        }
      } else if (cmd.action === "write") {
        // :w - copy scrollback to clipboard
        const { activeSessionId } = useTerminalStore.getState();
        if (activeSessionId) {
          const inst = terminalInstances[activeSessionId];
          if (inst) {
            const buf = inst.buffer.active;
            const lines: string[] = [];
            for (let i = 0; i < buf.length; i++) {
              const line = buf.getLine(i);
              if (line) lines.push(line.translateToString(true));
            }
            writeClipboard(lines.join('\n')).then(
              () => kubeToast.success(t("terminal.colon.scrollbackCopiedToClipboard")),
              () => kubeToast.error(t("resourceList.copyFailed")),
            );
          }
        }
      } else if (cmd.action === "wq") {
        // :wq - copy scrollback then close
        const store = useTerminalStore.getState();
        if (store.activeSessionId) {
          const inst = terminalInstances[store.activeSessionId];
          if (inst) {
            const buf = inst.buffer.active;
            const lines: string[] = [];
            for (let i = 0; i < buf.length; i++) {
              const line = buf.getLine(i);
              if (line) lines.push(line.translateToString(true));
            }
            writeClipboard(lines.join('\n')).catch(() => kubeToast.error(t("resourceList.copyFailed")));
          }
        }
        setPanelOpen(false);
        setFullscreen(false);
      } else if (cmd.action === "tabnew") {
        useTerminalStore.getState().addSession({ id: newTerminalSessionId(), label: t("terminal.colon.newTabLabel") });
      } else if (cmd.action === "tabclose") {
        const store = useTerminalStore.getState();
        if (store.activeSessionId) {
          const session = store.sessions.find((s) => s.id === store.activeSessionId);
          if (session && !session.pinned) {
            void closeDockTab(store.activeSessionId);
          } else if (session?.pinned) {
            kubeToast.info(t("terminal.colon.tabIsPinnedUnpin"));
          }
        }
      } else if (cmd.action === "tabonly") {
        const store = useTerminalStore.getState();
        const activeSid = store.activeSessionId;
        const others = store.sessions.filter((s) => s.id !== activeSid && !s.pinned && isDockSession(s));
        void closeDockTabs(others.map((s) => s.id)).then(() => {
          const closed = others.filter((o) => !useTerminalStore.getState().sessions.some((s) => s.id === o.id)).length;
          if (closed > 0) kubeToast.success(t("terminal.colon.closedTabs", { count: closed }));
        });
      }
      onClose();
    },
    [navigate, location, onClose, setPanelOpen, setFullscreen, setLayout, query]
  );

  const run = useCallback((entry: Entry) => {
    if ("cmd" in entry) {
      executeCommand(entry.cmd);
      return;
    }
    onClose();
    useAppStore.getState().setCommandPaletteOpen(true, `:${entry.palette}`);
  }, [executeCommand, onClose]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, filtered.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const entry = filtered[selectedIndex];
        if (entry) run(entry);
        return;
      }
    },
    [filtered, selectedIndex, run, onClose]
  );

  if (!visible) return null;

  return (
    <div className="absolute inset-0 z-30 flex items-start justify-center pt-2 bg-black/50 backdrop-blur-[2px]" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) onClose(); }} role="button" tabIndex={0} aria-label={t("terminal.colon.closeCommandPalette")}>
      <div
        className="kg-dropdown-surface w-[380px] max-w-[calc(100vw-1.5rem)] bg-surface-elevated border border-border rounded-xl shadow-dropdown flex flex-col animate-fade-in overflow-hidden"
        role="dialog"
        aria-label={t("terminal.colon.commandPalette")}
      >
        {/* Input */}
        <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
          <Command className="w-3.5 h-3.5 text-accent shrink-0" />
          <span className="text-accent font-mono text-sm font-semibold">:</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("terminal.colon.typeACommand")}
            className="flex-1 bg-transparent text-sm font-mono text-content placeholder:text-content-tertiary focus-visible:outline-none"
            autoComplete="off"
            spellCheck={false}
            role="combobox"
            aria-expanded={filtered.length > 0}
            aria-controls="colon-commands-listbox"
            aria-activedescendant={filtered[selectedIndex] ? `colon-cmd-${selectedIndex}` : undefined}
          />
          <Kbd className="text-content-tertiary">{/* i18n-ignore */}
            ESC
          </Kbd>
        </div>

        {/* Command list */}
        <div ref={listRef} className="max-h-64 overflow-y-auto py-1" id="colon-commands-listbox" role="listbox">
          {filtered.length === 0 && (
            <div className="py-6 text-center text-xs text-content-tertiary">
              {t("terminal.colon.noMatchingCommands")}
            </div>
          )}
          {filtered.map((entry, idx) => (
            <button
              key={"cmd" in entry ? entry.cmd.alias : "palette"}
              id={`colon-cmd-${idx}`}
              role="option"
              aria-selected={idx === selectedIndex}
              onClick={() => run(entry)}
              onMouseEnter={() => setSelectedIndex(idx)}
              className={cn(
                "w-full text-left px-3 py-1.5 flex items-center gap-3 text-sm transition-colors cursor-pointer",
                idx === selectedIndex ? "bg-accent-muted" : "hover:bg-surface-inset"
              )}
            >
              <span className="font-mono text-xs text-accent min-w-[60px]">
                :{"cmd" in entry ? highlightMatch(entry.cmd.alias, word) : entry.palette}
              </span>
              <span className={cn("flex-1 text-xs", idx === selectedIndex ? "text-content" : "text-content-secondary")}>
                {"cmd" in entry ? entry.cmd.description : t("terminal.colon.inPalette")}
                {"cmd" in entry && entry.cmd.requiresArg && entry.cmd.argPlaceholder && (
                  <span className="ml-1 text-content-tertiary italic text-xs">{entry.cmd.argPlaceholder}</span>
                )}
              </span>
              {idx === selectedIndex && (
                <Kbd className="text-content-tertiary">
                  ↵
                </Kbd>
              )}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
