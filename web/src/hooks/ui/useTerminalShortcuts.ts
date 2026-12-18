// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useCallback, useEffect } from "react";

import { useLatest } from "@/hooks/useLatest";
import { isShellSession } from "@/lib/terminal/dock";
import { isTypingTarget } from "@/lib/typing-target";
import { isFirefox, isMac } from "@/lib/utils";
import { isDockSession, useTerminalStore } from "@/stores/terminalStore";

interface UseTerminalShortcutsOptions {
  /** Whether the dock is currently focused/active */
  enabled: boolean;
  /** Callback to trigger search overlay */
  onSearch?: () => void;
  /** Callback to clear the active terminal */
  onClear?: () => void;
  /** Callback to create a new terminal (opens pod picker) */
  onNewTerminal?: () => void;
  /** Callback to close the current terminal */
  onCloseTerminal?: (id: string) => void;
  /** Callback to open the colon commands palette */
  onColonCommand?: () => void;
  /** Callback to toggle the quick commands bar */
  onQuickCommands?: () => void;
}

/** The dock's root, which the dock's keys need the focus inside. */
export const TERMINAL_PANEL_SELECTOR = ".terminal-panel-frame";

/** Marks a pod Shell tab's terminal, which takes ⌘K (clear) and ⌘F (search) while the focus is in it. */
export const TERMINAL_KEYS_ATTR = "data-terminal-keys";

/**
 * The panel's command key: ⌘ on a Mac, where Ctrl stays the shell's (Ctrl+K
 * kills the line, Ctrl+W a word, Ctrl+D ends input), and Ctrl elsewhere.
 */
export function isPanelMod(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">, mac = isMac): boolean {
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** Whether target is a shell's terminal (xterm), which takes the shell's keys. */
export function isInShell(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(".xterm");
}

/**
 * isPanelMod where the key was pressed. Off a Mac the command key is Ctrl,
 * so in a shell a Ctrl key is the shell's (Ctrl+W, Ctrl+K, Ctrl+D, Ctrl+[
 * as Escape) and only a Ctrl+Shift one is the app's, as in VS Code's
 * terminal.
 */
export function isAppModAt(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "target">, mac = isMac): boolean {
  return isPanelMod(e, mac) && (mac || e.shiftKey || !isInShell(e.target));
}

/** What a key does in the dock. */
export type TerminalKey =
  | "newTab" | "prevTab" | "nextTab" | `tab${number}`
  | "panePrev" | "paneNext" | "colon" | "quickCommands" | "closeTab"
  | "splitH" | "splitV" | "fullscreen" | "search" | "clear"
  | "fontUp" | "fontDown" | "fontReset" | "broadcast" | "zoomPane";

/**
 * The panel's action for a key press, or undefined when the key isn't the
 * panel's. Only with the focus in the panel: elsewhere ⌘F is the browser's
 * find, ⌘K the command palette and ⌘⇧P the palette too. In a tab with logs
 * or YAML only the tab keys count, so the viewer and the editor keep theirs.
 * In a shell off a Mac only the Ctrl+Shift keys count (isAppModAt), and on
 * every platform Alt+arrows are the shell's there.
 *
 * A key the browser keeps on this platform is never the panel's (⌘T, ⌘W and
 * ⌘⇧] on a Mac, Ctrl+T, Ctrl+W and their Shift forms elsewhere, ⌘⇧P and
 * Ctrl+Shift+P in Firefox), and a key means one thing wherever the focus is
 * in the panel. The keys are the ones BUILTIN_KEYS lists (lib/extension-keys).
 * The page's own keys (useGlobalKeyboard) leave the panel's alone.
 */
export function terminalKeyFor(e: KeyboardEvent, mac = isMac, firefox = isFirefox): TerminalKey | undefined {
  const target = e.target instanceof Element ? e.target : null;
  if (!target?.closest(TERMINAL_PANEL_SELECTOR)) return undefined;
  const mod = isAppModAt(e, mac);
  const shift = e.shiftKey;
  const alt = e.altKey;
  const key = e.key;
  const lower = key.toLowerCase();
  const inTerminal = isInShell(target);
  // A logs or YAML tab's content: its viewer and editor keep their keys (⌘F, ⌘D, ⌘K…).
  const inContent = !!target.closest("[data-dock-content]");
  const ctrlShift = e.ctrlKey && shift && !e.metaKey && !alt;

  // A new tab: Ctrl+Shift+T on a Mac, where the browser keeps ⌘T; elsewhere
  // the browser keeps Ctrl+T and Ctrl+Shift+T, and VS Code's Ctrl+Shift+` opens one.
  if (ctrlShift && (mac ? lower === "t" : key === "`" || key === "~")) return "newTab";
  // Ctrl+Shift+[ and ]: Chrome keeps ⌘⇧[ and ⌘⇧] on a Mac for its own tabs.
  if (ctrlShift) {
    if (key === "[" || key === "{") return "prevTab";
    if (key === "]" || key === "}") return "nextTab";
  }
  // ⌘1-9
  if (mod && !shift && !alt && key >= "1" && key <= "9") return `tab${Number(key)}`;
  // `:` - colon commands (k9s-style), outside inputs and the shell; in a
  // logs or YAML tab too, whose viewer has no `:` (the editor is a field).
  // Elsewhere `:` opens the command palette (useGlobalKeyboard).
  if (key === ":" && !e.metaKey && !e.ctrlKey && !alt && !isTypingTarget(target) && !inTerminal) return "colon";
  if (inContent) return undefined;

  // Ctrl+H/J/K/L move between panes outside the shell itself (in it they
  // are the shell's). Before the ⌘ keys, so Ctrl+K gets here where Ctrl is
  // the command key.
  if (e.ctrlKey && !e.metaKey && !alt && !shift && !inTerminal && ["h", "j", "k", "l"].includes(key)) {
    return key === "h" || key === "k" ? "panePrev" : "paneNext";
  }
  if (mod && shift && !alt && lower === "p" && !firefox) return "quickCommands";
  // Ctrl+Shift+W on a Mac; elsewhere the browser keeps it, as it keeps ⌘W.
  if (mac && ctrlShift && lower === "w") return "closeTab";
  if (mod && !alt && lower === "d") return shift ? "splitV" : "splitH";
  // ⌘⇧F on a Mac; elsewhere Ctrl+Shift+F is find, as in Windows Terminal and GNOME Terminal.
  if (mac && mod && shift && !alt && lower === "f") return "fullscreen";

  // The shell's own: search, clear and font size, in a tab with a shell.
  const { sessions, activeSessionId, focusedPaneId, layout } = useTerminalStore.getState();
  const targetId = layout === "tabs" ? activeSessionId : (focusedPaneId || activeSessionId);
  if (sessions.some((s) => s.id === targetId && isShellSession(s))) {
    if ((mod && !shift && !alt && key === "f") || (!mac && ctrlShift && lower === "f")) return "search";
    if (mod && !shift && !alt) {
      if (key === "k" && mac) return "clear";
      if (key === "=" || key === "+") return "fontUp";
      if (key === "-") return "fontDown";
      if (key === "0") return "fontReset";
    }
  }

  if (mod && shift && !alt && lower === "b") return "broadcast";
  if (mod && !shift && !alt && key === "]") return "paneNext";
  if (mod && !shift && !alt && key === "[") return "panePrev";
  if (mod && shift && !alt && key === "Enter") return "zoomPane";
  // Alt+arrows move between panes, outside the shell: in it they move by a word.
  if (alt && !e.metaKey && !e.ctrlKey && !shift && !inTerminal) {
    if (key === "ArrowLeft" || key === "ArrowUp") return "panePrev";
    if (key === "ArrowRight" || key === "ArrowDown") return "paneNext";
  }
  return undefined;
}

/**
 * useTerminalShortcuts - Keyboard shortcuts for the dock.
 *
 * Runs what terminalKeyFor says a key does (new tab, close, split, zoom,
 * font size, broadcast mode, pane navigation, etc.) while the panel is open
 * and the focus is in it. Reads store state lazily via getState() to avoid
 * re-renders from terminal store changes.
 */
export function useTerminalShortcuts({
  enabled,
  onSearch,
  onClear,
  onNewTerminal,
  onCloseTerminal,
  onColonCommand,
  onQuickCommands,
}: UseTerminalShortcutsOptions) {
  // Store consumer-provided callbacks in refs so handleKeyDown's identity
  // is stable - avoids removing/re-adding the event listener every render.
  const onSearchRef = useLatest(onSearch);
  const onClearRef = useLatest(onClear);
  const onNewTerminalRef = useLatest(onNewTerminal);
  const onCloseTerminalRef = useLatest(onCloseTerminal);
  const onColonCommandRef = useLatest(onColonCommand);
  const onQuickCommandsRef = useLatest(onQuickCommands);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!enabled) return;
      const action = terminalKeyFor(e);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();

      // Read store state lazily - no subscription means zero re-renders
      // from terminal store changes (critical during recording).
      const store = useTerminalStore.getState();
      // The dock's tabs; the pages' own shells aren't in it.
      const tabs = store.sessions.filter(isDockSession);
      const step = (by: 1 | -1) => {
        if (tabs.length === 0 || !store.activeSessionId) return;
        const idx = tabs.findIndex((s) => s.id === store.activeSessionId);
        const next = tabs[(idx + by + tabs.length) % tabs.length];
        if (next) store.setActiveSession(next.id);
      };
      if (/^tab\d$/.test(action)) {
        const tab = tabs[Number(action.slice(3)) - 1];
        if (tab) store.setActiveSession(tab.id);
        return;
      }
      switch (action) {
        case "newTab": onNewTerminalRef.current?.(); break;
        case "prevTab": step(-1); break;
        case "nextTab": step(1); break;
        case "panePrev": store.focusPrevPane(); break;
        case "paneNext": store.focusNextPane(); break;
        case "colon": onColonCommandRef.current?.(); break;
        case "quickCommands": onQuickCommandsRef.current?.(); break;
        case "closeTab": {
          // Pinned tabs cannot be closed with ⌘W - require explicit unpin first
          const active = tabs.find((s) => s.id === store.activeSessionId);
          if (active && !active.pinned) onCloseTerminalRef.current?.(active.id);
          break;
        }
        case "splitH": store.setLayout("split-h"); break;
        case "splitV": store.setLayout("split-v"); break;
        case "fullscreen": store.setFullscreen(!store.isFullscreen); break;
        case "search": onSearchRef.current?.(); break;
        // Clears the shell; the command palette's ⌘K doesn't open as well.
        case "clear": onClearRef.current?.(); break;
        case "fontUp": store.setGlobalFontSize(store.globalFontSize + 1); break;
        case "fontDown": store.setGlobalFontSize(store.globalFontSize - 1); break;
        case "fontReset": store.setGlobalFontSize(12); break;
        case "broadcast": store.setBroadcastMode(!store.broadcastMode); break;
        case "zoomPane": store.setZoomedPane(store.focusedPaneId); break;
      }
    },
    [enabled, onClearRef, onCloseTerminalRef, onColonCommandRef, onNewTerminalRef, onQuickCommandsRef, onSearchRef]
  );

  useEffect(() => {
    if (!enabled) return;
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [enabled, handleKeyDown]);
}
