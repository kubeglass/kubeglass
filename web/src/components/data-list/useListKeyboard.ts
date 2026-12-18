// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * k9s-style keys for a list: j/k or the arrows move, g g and G (or Home and
 * End) jump to the ends, Page Up and Page Down move a screen, Enter opens,
 * Space selects (Shift- or Ctrl-Space selects the rows from the last one
 * picked), the right and left arrows open and close a row's panel, Escape
 * backs out. They act on the row with the cursor, in the order the list
 * shows, with the focus on the page or in the list (whose focus moves with
 * them, see DataList); a click, Tab or a right-click puts the cursor on a
 * row, the pointer passing over one doesn't. With no cursor, the first move
 * starts from the first row on screen. When a page has several lists on
 * screen, the last one shown has the keys; lists in the pane beside a list
 * have them while the focus is in the pane.
 */
import { type RefObject, useEffect, useRef } from "react";

import { TERMINAL_PANEL_SELECTOR } from "@/hooks/ui/useTerminalShortcuts";
import { isShown, modalDialogOpen, OWN_KEYS } from "@/lib/key-scope";
import { useKeyView } from "@/lib/key-views";
import { isTypingTarget } from "@/lib/typing-target";

import { firstRowInView } from "./firstRowInView";

export interface ListKeyboard<T> {
  rows: readonly T[];
  rowKey: (row: T) => string;
  focusedKey: string | undefined;
  setFocusedKey: (key: string | undefined) => void;
  open?: (row: T) => void;
  /** Space: select the row; with range, the rows from the last one toggled to it. */
  toggle?: (row: T, range?: boolean) => void;
  /** Open (true), close (false) or flip (undefined) a row's panel. */
  expand?: (row: T, open?: boolean) => void;
  /** Escape: clear the filter, then the selection, then the focus. */
  clear: () => void;
  /** The list's own keys (l for logs, y for YAML); true when it handled the key. */
  extra?: (e: KeyboardEvent, row: T | undefined) => boolean;
  /** The list's element: its keys work only while it is on screen. */
  root?: RefObject<HTMLElement | null>;
}

interface Entry {
  root?: RefObject<HTMLElement | null>;
}

/** Lists on the page, most recently shown last. */
const mounted: Entry[] = [];

/** Whether a list is on screen: not in a hidden tab or a closed panel. */
function onScreen(e: Entry): boolean {
  const el = e.root?.current;
  return !el || isShown(el);
}

/** Whether a list sits in the pane beside a list (DetailPane), not on the page itself. */
function inPane(e: Entry): boolean {
  return !!e.root?.current?.closest("[data-detail-pane]");
}

/**
 * The list that has the keys: the last one shown, except that a list in the
 * pane beside the page's list has them only while the focus is in the pane.
 */
function keyOwner(): Entry | undefined {
  const focusInPane = !!document.activeElement?.closest("[data-detail-pane]");
  const shown = [...mounted].reverse().filter(onScreen);
  return shown.find((e) => inPane(e) === focusInPane) ?? shown[0];
}

/**
 * Whether a key press belongs to something else: a field, a menu, a button,
 * the dock, a view with keys of its own (the log viewer), an open
 * dialog, or a control that already took it (a dock tab's Enter, a chart's
 * arrows).
 */
export function keyIsElsewhere(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || isTypingTarget(e.target)) return true;
  const el = e.target instanceof Element ? e.target : null;
  if (el?.closest(`[role=menu], ${TERMINAL_PANEL_SELECTOR}, [${OWN_KEYS}]`)) return true;
  if ((e.key === "Enter" || e.key === " ") && el?.closest("button, a:not([data-row-link])")) return true;
  return modalDialogOpen();
}

/** How many rows a Page Up or Page Down moves: about a screen of the list's. */
function pageOf(root: HTMLElement | null | undefined): number {
  const grid = root?.querySelector<HTMLElement>("[role=grid], [role=treegrid]") ?? root;
  const row = grid?.querySelector<HTMLElement>("[role=row][data-index]");
  const height = grid?.clientHeight ?? 0;
  const rowHeight = row?.offsetHeight || 36;
  // A screen less one row, so the row moved from stays in sight; unmeasured, ten.
  const fit = Math.floor(height / rowHeight) - 1;
  return fit > 0 ? fit : 10;
}

/**
 * The first row on screen (firstRowInView): where the first move goes while
 * the list has no cursor, so a list scrolled with the wheel doesn't jump
 * back to its top.
 */
function firstOnScreen(root: HTMLElement | null | undefined): number | undefined {
  const grid = root?.querySelector<HTMLElement>("[role=grid], [role=treegrid]") ?? root;
  return grid ? firstRowInView(grid) : undefined;
}

/**
 * The browser's own menu would follow Shift+F10 or the menu key that opened
 * a list's: it is skipped for the moment after.
 */
export function suppressNativeMenu() {
  const until = Date.now() + 500;
  const onMenu = (e: MouseEvent) => {
    if (Date.now() < until) e.preventDefault();
    document.removeEventListener("contextmenu", onMenu, true);
  };
  document.addEventListener("contextmenu", onMenu, true);
  setTimeout(() => document.removeEventListener("contextmenu", onMenu, true), 600);
}

/**
 * Enter or the down arrow in a list's filter (k9s's /name, Enter): the
 * cursor goes to the first row unless it is on one the filter left, and
 * the focus goes to the cursor's row, on screen, so l, s and y act on it
 * at once.
 * Called from the filter's key; ready says when the rows read the filter's
 * text (a list that filters a moment later, in a transition).
 */
export function seekFirstMatch<T>(o: {
  root: () => HTMLElement | null | undefined;
  rows: () => readonly T[];
  rowKey: (row: T) => string;
  focusedKey: () => string | undefined;
  setFocusedKey: (key: string) => void;
  ready?: () => boolean;
}) {
  let tries = 0;
  const step = () => {
    if (o.ready && !o.ready() && tries++ < 20) {
      requestAnimationFrame(step);
      return;
    }
    const rows = o.rows();
    const first = rows[0];
    if (!first) return;
    const key = o.focusedKey();
    if (key === undefined || !rows.some((r) => o.rowKey(r) === key)) o.setFocusedKey(o.rowKey(first));
    requestAnimationFrame(() => {
      const row = o.root()?.querySelector<HTMLElement>("[role=row][data-focused]");
      row?.focus({ preventScroll: true });
      // The list scrolls to the cursor's row when the cursor moves; a row the filter left may be off screen.
      row?.scrollIntoView?.({ block: "nearest" });
    });
  };
  requestAnimationFrame(step);
}

export function useListKeyboard<T>(k: ListKeyboard<T>) {
  // The shortcut list (?) shows a list's keys first while one is on the page.
  useKeyView("lists");
  const ref = useRef(k);
  const entry = useRef<Entry>({});
  useEffect(() => {
    ref.current = k;
    entry.current.root = k.root;
  });
  useEffect(() => {
    const me = entry.current;
    mounted.push(me);
    let lastG = 0;
    const onKey = (e: KeyboardEvent) => {
      if (keyOwner() !== me) return;
      if (keyIsElsewhere(e)) return;
      if (e.altKey || (e.metaKey && e.key !== "Enter")) return;
      const { rows, rowKey, focusedKey, setFocusedKey, open, toggle, expand, clear, extra } = ref.current;
      if (rows.length === 0) return;
      const index = focusedKey ? rows.findIndex((r) => rowKey(r) === focusedKey) : -1;
      const row = index >= 0 ? rows[index] : undefined;
      if (extra?.(e, row)) return;
      // Shift-Space and Ctrl-Space (k9s's span select) select a range.
      if (e.key === " " && (e.shiftKey || e.ctrlKey) && row && toggle) {
        e.preventDefault();
        toggle(row, true);
        return;
      }
      if (e.ctrlKey) return;
      const move = (to: number) => {
        e.preventDefault();
        setFocusedKey(rowKey(rows[Math.max(0, Math.min(rows.length - 1, to))]!));
      };
      const here = () => firstOnScreen(ref.current.root?.current) ?? 0;
      switch (e.key) {
        case "j": case "ArrowDown": move(index < 0 ? here() : index + 1); return;
        case "k": case "ArrowUp": move(index < 0 ? here() : index - 1); return;
        case "G": case "End": move(rows.length - 1); return;
        case "Home": move(0); return;
        case "PageDown": move((index < 0 ? here() : index) + pageOf(ref.current.root?.current)); return;
        case "PageUp": move((index < 0 ? here() : index) - pageOf(ref.current.root?.current)); return;
        case "g": {
          const now = Date.now();
          if (now - lastG < 500) move(0);
          lastG = now;
          return;
        }
        case "Escape": clear(); return;
      }
      if (!row) return;
      switch (e.key) {
        case "Enter":
          if (open) { e.preventDefault(); open(row); } else if (expand) { e.preventDefault(); expand(row); }
          break;
        case " ":
          if (toggle) { e.preventDefault(); toggle(row); } else if (expand) { e.preventDefault(); expand(row); }
          break;
        case "ArrowRight":
          if (expand) { e.preventDefault(); expand(row, true); }
          break;
        case "ArrowLeft":
          if (expand) { e.preventDefault(); expand(row, false); }
          break;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      mounted.splice(mounted.indexOf(me), 1);
    };
  }, []);
}
