// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The dock from the keyboard: ⌘` (Ctrl+` elsewhere) and the top bar's
 * button open it with the focus in it, on what is there to use: the new
 * tab chooser's first choice, a shell's terminal, the active tab, or an
 * empty dock's New tab button. With
 * the dock open but the focus elsewhere the key moves the focus in; with
 * the focus in it the key closes it and gives the focus back where it was.
 */
import { TERMINAL_PANEL_SELECTOR } from "@/hooks/ui/useTerminalShortcuts";
import { isDockSession, useTerminalStore } from "@/stores/terminalStore";
import type { DockObject } from "@/types/terminal";

/** Where the focus was when the keyboard took it into the dock. */
let returnTo: HTMLElement | null = null;

const SHELLS = new Set(["pod-exec", "node-shell", "local-shell"]);

function frame(): HTMLElement | null {
  return document.querySelector<HTMLElement>(TERMINAL_PANEL_SELECTOR);
}

/** Whether the focus is in the dock. */
export function focusInDock(): boolean {
  return !!frame()?.contains(document.activeElement);
}

/** What in the dock takes the focus: the chooser's choice, a shell's terminal, or the active tab. */
export function dockFocusTarget(dock: HTMLElement | null = frame()): HTMLElement | null {
  if (!dock) return null;
  const choice = dock.querySelector<HTMLElement>('[role=listbox] [role=option][tabindex="0"]:not([disabled])')
    ?? dock.querySelector<HTMLElement>("[role=listbox] [role=option]:not([disabled])");
  if (choice) return choice;
  const ts = useTerminalStore.getState();
  const active = ts.sessions.find((s) => s.id === ts.activeSessionId && isDockSession(s));
  if (active && SHELLS.has(active.type)) {
    const input = dock.querySelector<HTMLElement>("[role=tabpanel] .xterm-helper-textarea");
    if (input) return input;
  }
  // An empty dock: its New tab button.
  return dock.querySelector<HTMLElement>('[role=tab][aria-selected="true"]')
    ?? dock.querySelector<HTMLElement>("[role=tabpanel] button:not([disabled])")
    ?? dock.querySelector<HTMLElement>("button:not([disabled]), [role=separator][tabindex]");
}

/** The YAML editor where it shows in the dock (Monaco's input, a textarea or its EditContext). */
const EDITOR = ".monaco-editor textarea, .monaco-editor .native-edit-context";

/** The first of selector that shows in the dock. */
function shownInDock(selector: string): HTMLElement | undefined {
  return [...(frame()?.querySelectorAll<HTMLElement>(selector) ?? [])].find((el) => el.getClientRects().length > 0);
}

/**
 * Moves the focus into the dock once it shows what can take it: the dock's
 * code loads the first time it opens, and the chooser shows a render later.
 * It tries for about two seconds, and stops when the focus moves elsewhere
 * meanwhile. With prefer, it waits for that (an editor whose code loads
 * then), and takes the usual target only when the time is up.
 */
function focusDockSoon(prefer?: string) {
  const from = document.activeElement;
  let tries = 120;
  const step = () => {
    if (document.activeElement !== from) return;
    const target = (prefer && shownInDock(prefer)) || (!prefer || tries === 0 ? dockFocusTarget() : null);
    if (target && target.getClientRects().length > 0) {
      target.focus();
      return;
    }
    if (tries-- > 0) requestAnimationFrame(step);
  };
  step();
}

/** Remembers where the focus is, unless it is in the dock or on nothing. */
function remember() {
  const el = document.activeElement;
  if (el instanceof HTMLElement && el !== document.body && !frame()?.contains(el)) returnTo = el;
}

/** Gives the focus back to where it was before the dock took it. */
function giveBack() {
  const back = returnTo;
  returnTo = null;
  if (back?.isConnected) back.focus();
  else (document.getElementById("main-content") ?? document.body).focus?.();
}

/** ⌘` and the dock's other show/hide keys. */
export function toggleDockFromKeys() {
  const ts = useTerminalStore.getState();
  if (!ts.isPanelOpen) {
    remember();
    ts.setPanelOpen(true);
    focusDockSoon();
  } else if (!focusInDock()) {
    remember();
    focusDockSoon();
  } else {
    ts.setPanelOpen(false);
    ts.setFullscreen(false);
    giveBack();
  }
}

/**
 * Shift+E: an object's YAML in a dock tab, to edit, with the focus in its
 * editor; ⌘` closes the dock back to where the focus was.
 */
export function openInDockFromKeys(type: "yaml-edit", object: DockObject, opts?: { cluster?: string }) {
  remember();
  useTerminalStore.getState().openObjectTab(type, object, opts);
  focusDockSoon(EDITOR);
}

/**
 * The top bar's button: it opens the dock with the focus in it, and closes
 * it, the focus staying on the button.
 */
export function toggleDockFromButton(button: HTMLElement | null) {
  const ts = useTerminalStore.getState();
  if (ts.isPanelOpen) {
    ts.setPanelOpen(false);
    returnTo = null;
    return;
  }
  returnTo = button;
  ts.setPanelOpen(true);
  focusDockSoon();
}
