// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Views with keys of their own (the log viewer's /, n and 0-5) mark their
 * root with data-own-keys. While the focus is inside one, the page-wide
 * single keys (/ for the filter, n for namespaces, 1-9 for tabs) leave the
 * key to the view.
 */
export const OWN_KEYS = "data-own-keys";

/** Whether the focus is in a view that handles its own single-key shortcuts. */
export function focusOwnsKeys(): boolean {
  const el = typeof document === "undefined" ? null : document.activeElement;
  return el instanceof Element && !!el.closest(`[${OWN_KEYS}]`);
}

/** Whether el is on screen: not in a hidden tab, a closed panel or the hidden dock (display: none). */
export function isShown(el: Element): boolean {
  if (typeof el.checkVisibility === "function") return el.checkVisibility();
  // Without checkVisibility (jsdom), go by the hidden and inert attributes and an inline display: none (the dock's).
  if (!el.isConnected || el.closest("[hidden], [inert]")) return false;
  for (let a: Element | null = el; a; a = a.parentElement) {
    if (a instanceof HTMLElement && a.style.display === "none") return false;
  }
  return true;
}

/**
 * Whether a modal dialog is open, which has the keyboard then. Closed panels
 * stay in the DOM, inert, and a picker left open in the hidden dock is out
 * of sight.
 */
export function modalDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll("[role=dialog][aria-modal=true], [role=alertdialog]");
  return [...dialogs].some((d) => !d.closest("[inert], [aria-hidden=true]") && isShown(d));
}

/**
 * Marks a modal overlay that holds no change of the user's: the command
 * palette, the keyboard shortcut list, the bell, the sidebar over the page,
 * and on a phone the namespace sheet and the cluster switcher. (The dock's
 * New tab chooser and its pod, container and node pickers carry it too, but
 * cover the dock only and aren't modal.) The palette and the
 * cluster switcher open over such an overlay; over any other modal dialog
 * (a confirmation, a form) they don't, since a cluster picked there would
 * take that dialog's change along to it. The single keys leave every modal
 * dialog alone.
 */
export const HOLDS_NO_CHANGE = "data-holds-no-change";

/** Whether a modal dialog that holds a change of the user's is open: a confirmation or a form. */
export function changeDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll(`[role=dialog][aria-modal=true]:not([${HOLDS_NO_CHANGE}]), [role=alertdialog]:not([${HOLDS_NO_CHANGE}])`);
  return [...dialogs].some((d) => !d.closest("[inert], [aria-hidden=true]") && isShown(d));
}
