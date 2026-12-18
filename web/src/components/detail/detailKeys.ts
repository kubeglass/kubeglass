// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The keys of an object's own page, as in its list and in k9s: l logs,
 * s shell (or scale, or suspend), y YAML, d describe, e edit, Shift-F port
 * forward, r restart, t run a CronJob, Ctrl-D delete, and Esc or Backspace
 * up to the list. Shift-L and Shift-E open the logs and the YAML in the
 * dock, as in the list. 1-9 pick the tabs (TabBar). z, on the Events tab,
 * shows only the Warning events, as on the Events list.
 */
import { useEffect } from "react";

import { ariaKey, keyHere } from "@/lib/extension-keys";
import { focusOwnsKeys } from "@/lib/key-scope";
import { useKeyView } from "@/lib/key-views";
import { isTypingTarget } from "@/lib/typing-target";
import { isMac } from "@/lib/utils";

/** What a key press asks for; "up" is Esc or Backspace. */
export type DetailKey = "up" | "l" | "s" | "y" | "d" | "e" | "F" | "r" | "t" | "u" | "z" | "L" | "E" | "ctrl+d";

/** A key as tooltips show it, and its aria-keyshortcuts value. */
export interface KeyHint {
  label: string;
  aria: string;
}

/** A key's hint as this computer writes it: ⇧F on a Mac, Shift+F elsewhere. */
const hint = (key: string): KeyHint => ({ label: keyHere(key), aria: ariaKey(key, isMac) });

export const KEY_HINTS: Record<DetailKey, KeyHint> = {
  up: { label: keyHere("Escape"), aria: "Escape Backspace" },
  l: hint("L"),
  s: hint("S"),
  y: hint("Y"),
  d: hint("D"),
  e: hint("E"),
  F: hint("Shift-F"),
  r: hint("R"),
  t: hint("T"),
  u: hint("U"),
  z: hint("Z"),
  L: hint("Shift-L"),
  E: hint("Shift-E"),
  "ctrl+d": hint("Ctrl-D"),
};

const SINGLE = new Set<string>(["l", "s", "y", "d", "e", "F", "r", "t", "u", "z", "L", "E"]);

/** Whether a dialog or a menu is open: it has the keys then. Closed drawers stay in the page, inert. */
function overlayOpen(): boolean {
  // So has a view over the page, marked data-covers-page (the logs in full
  // screen, a maximized shell): its Esc ends it, and the page's keys wait.
  return [...document.querySelectorAll("[role=dialog][aria-modal=true], [role=menu], [data-covers-page]")]
    .some((el) => !el.closest("[inert], [aria-hidden=true]") && el.getClientRects().length > 0);
}

/** The page key a press means, or undefined when it isn't one or belongs to something else. */
export function detailKeyOf(e: KeyboardEvent): DetailKey | undefined {
  if (e.defaultPrevented || e.altKey || e.metaKey || e.repeat) return undefined;
  if (isTypingTarget(e.target) || focusOwnsKeys() || overlayOpen()) return undefined;
  if (e.ctrlKey) return e.key === "d" && !e.shiftKey ? "ctrl+d" : undefined;
  if (e.key === "Escape" || e.key === "Backspace") return e.shiftKey ? undefined : "up";
  return SINGLE.has(e.key) ? (e.key as DetailKey) : undefined;
}

/**
 * Runs the handler for each page key pressed. A key without a handler (no
 * shell on a Deployment) is left to the browser; one the user may not use
 * has a handler that says why.
 */
export function useDetailKeys(enabled: boolean, handlers: Partial<Record<DetailKey, () => void>>): void {
  useKeyView("pages", enabled);
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const key = detailKeyOf(e);
      const run = key && handlers[key];
      if (!run) return;
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, handlers]);
}
