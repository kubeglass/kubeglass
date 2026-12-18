// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Global keyboard shortcut handler. */
import { useEffect } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { toggleDockFromKeys } from "@/components/terminal/dockFocus";
import { closeDockTab } from "@/components/terminal/dockTabs";
import { isAppModAt, TERMINAL_KEYS_ATTR, terminalKeyFor } from "@/hooks/ui/useTerminalShortcuts";
import { t } from "@/i18n";
import { changeDialogOpen, modalDialogOpen } from "@/lib/key-scope";
import { isTypingTarget } from "@/lib/typing-target";
import { isFirefox, isMac } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { askNewTab, isDockSession, useTerminalStore } from "@/stores/terminalStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

/**
 * Attaches a single global `keydown` listener that maps keyboard
 * shortcuts to store actions. Should be called once from `App`.
 */
export function useGlobalKeyboard(): void {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Fast path: no modifier keys and not a shortcut char -> skip store reads.
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.key !== "?" && e.key !== ":" && e.key !== "/" && e.key !== ">" && e.key !== "n" && !/^[1-9]$/.test(e.key)) return;

      // The dock's keys while the focus is in it (⌘K clears its
      // shell there, ⌘T opens a tab), and a Shell tab's ⌘K and ⌘F: theirs,
      // so the palette doesn't open as well.
      if (useTerminalStore.getState().isPanelOpen && terminalKeyFor(e)) return;
      if (isAppModAt(e) && (e.key === "k" || e.key === "f") && e.target instanceof Element && e.target.closest(`[${TERMINAL_KEYS_ATTR}]`)) return;
      // ⌘ on a Mac, where Ctrl keys are the shell's and the page's (Ctrl+K
      // kills a line, Ctrl+B goes back a character); Ctrl elsewhere, but in a
      // shell only with Shift.
      const mod = isAppModAt(e);

      // The single keys leave an open dialog alone; ? still closes the shortcut list.
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[/:>?n1-9]$/.test(e.key) && modalDialogOpen()
        && !(e.key === "?" && useAppStore.getState().shortcutsModalOpen)) {
        // Outside a field "/" is still nobody else's: Firefox's own (Quick Find) opened its find bar over the dialog.
        if (e.key === "/" && !isTypingTarget(e.target)) e.preventDefault();
        return;
      }

      // Press `/` from anywhere (except inputs) to focus the page filter input.
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const isInput = isTypingTarget(e.target);
        if (!isInput) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("kubeglass:focus-filter"));
        }
      }

      // Press `:` from anywhere (except inputs) to open the command palette
      // pre-filled with `:` for instant resource-type jumping. Inside the
      // dock, `:` opens the terminal's own colon commands instead.
      if (e.key === ":" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const isInput = isTypingTarget(e.target);
        const inTerminal = !!(e.target as HTMLElement)?.closest?.(".terminal-panel-frame");
        if (!isInput && !inTerminal) {
          e.preventDefault();
          useAppStore.getState().setCommandPaletteOpen(true, ":");
        }
      }

      // Press `>` from anywhere (except inputs) to open the command palette
      // in saved-commands mode (> prefix).
      if (e.key === ">" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const isInput = isTypingTarget(e.target);
        if (!isInput) {
          e.preventDefault();
          useAppStore.getState().setCommandPaletteOpen(true, ">");
        }
      }

      // Press 1-9 (no modifiers, not in input) to switch tabs on the current page.
      if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const isInput = isTypingTarget(e.target);
        if (!isInput) {
          // Dispatch namespaced event - TabBar components listen for this
          window.dispatchEvent(new CustomEvent("kubeglass:switch-tab", { detail: { index: parseInt(e.key, 10) - 1 } }));
        }
      }

      if (e.key === "n" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const isInput = isTypingTarget(e.target);
        if (!isInput) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("kubeglass:open-namespace-picker"));
        }
      }

      // Cmd/Ctrl+K - Command palette (Cmd/Ctrl+Shift+K is the cluster switcher).
      // In a shell of the dock ⌘K clears it instead (see above),
      // and in the palette Ctrl+K moves up, as Ctrl+J moves down.
      const inPalette = e.target instanceof Element && !!e.target.closest("[cmdk-root]");
      // Not over a dialog that holds a change, which a cluster picked in the
      // palette would take along; over an overlay that holds none (key-scope's
      // HOLDS_NO_CHANGE, the palette itself among them) it does, and closes.
      const paletteMayOpen = () => useAppStore.getState().commandPaletteOpen || !changeDialogOpen();
      if (mod && !e.shiftKey && (e.key === "k" || e.key === "K") && !(e.ctrlKey && inPalette)) {
        e.preventDefault();
        const s = useAppStore.getState();
        if (paletteMayOpen()) s.setCommandPaletteOpen(!s.commandPaletteOpen);
      }
      // Ctrl+` or Cmd+`: the dock, with the focus (see dockFocus): open it,
      // go into it, or close it and go back.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === "`") {
        e.preventDefault();
        toggleDockFromKeys();
      }
      // Cmd/Ctrl+Shift+P - Command palette (VS Code style); Firefox keeps it for a private window.
      if (mod && e.shiftKey && (e.key === "P" || e.key === "p") && !isFirefox) {
        e.preventDefault();
        if (paletteMayOpen()) useAppStore.getState().setCommandPaletteOpen(true);
      }
      // Cmd/Ctrl+B - Toggle sidebar
      if (mod && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        useAppStore.getState().toggleSidebar();
      }
      // A new terminal tab: Ctrl+Shift+T on a Mac, where the browser keeps ⌘T;
      // elsewhere the browser keeps Ctrl+T and Ctrl+Shift+T, and VS Code's
      // Ctrl+Shift+` opens one.
      const ctrlShift = e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey;
      const isNewTerminal = ctrlShift && (isMac ? e.key === "t" || e.key === "T" : e.key === "`" || e.key === "~");
      if (isNewTerminal) {
        e.preventDefault();
        e.stopPropagation();
        askNewTab();
      }

      // Ctrl+Shift+W on a Mac, where the browser keeps ⌘W; elsewhere it keeps
      // Ctrl+W and Ctrl+Shift+W, and the tab's × closes it.
      const isCloseTerminal = isMac && ctrlShift && (e.key === "w" || e.key === "W");
      if (isCloseTerminal) {
        const ts = useTerminalStore.getState();
        if (ts.isPanelOpen && ts.sessions.some(isDockSession)) {
          e.preventDefault();
          e.stopPropagation();
          const activeSession = ts.sessions.find((s) => s.id === ts.activeSessionId && isDockSession(s));
          // Asks first when it is a YAML tab with edits not applied.
          if (activeSession && !activeSession.pinned) void closeDockTab(activeSession.id);
        }
      }

      // Ctrl+Shift+` on a Mac too, where macOS may take ⌘` to cycle windows.
      if (isMac && ctrlShift && (e.key === "`" || e.key === "~")) {
        e.preventDefault();
        toggleDockFromKeys();
      }

      // Ctrl+Shift+[ / Ctrl+Shift+] - the dock's tabs; Chrome keeps ⌘⇧[ and ⌘⇧] on a Mac.
      if (ctrlShift && (e.key === "[" || e.key === "{" || e.key === "]" || e.key === "}")) {
        const ts = useTerminalStore.getState();
        const tabs = ts.sessions.filter(isDockSession);
        if (ts.isPanelOpen && tabs.length > 1 && ts.activeSessionId) {
          e.preventDefault();
          const idx = tabs.findIndex((s) => s.id === ts.activeSessionId);
          const isNext = e.key === "]" || e.key === "}";
          const nextIdx = isNext
            ? (idx + 1) % tabs.length
            : (idx - 1 + tabs.length) % tabs.length;
          const next = tabs[nextIdx];
          if (next) ts.setActiveSession(next.id);
        }
      }
      // ? to toggle keyboard shortcuts (only when no input focused)
      if (
        e.key === "?" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        const isInput = isTypingTarget(e.target);
        if (!isInput) {
          e.preventDefault();
          const s = useAppStore.getState();
          s.setShortcutsModalOpen(!s.shortcutsModalOpen);
        }
      }
      // Cmd/Ctrl+Z - Undo last destructive action (if within undo window)
      // Only fires when no input/textarea is focused (to avoid interfering
      // with native text undo). Dispatches a custom event that UndoToast
      // listens on to trigger the latest undo entry; with none, says so.
      if (mod && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
        const isInput = isTypingTarget(e.target);
        if (!isInput) {
          e.preventDefault();
          const latest = useWorkspaceStore.getState().getLatestUndo();
          if (latest) window.dispatchEvent(new CustomEvent("kubeglass:trigger-undo", { detail: { id: latest.id } }));
          else kubeToast.info(t("undo.nothing"));
        }
      }
    };
    // Use capture phase so we intercept browser-native shortcuts
    // (Cmd+T, Cmd+W, etc.) before the browser handles them.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);
}
