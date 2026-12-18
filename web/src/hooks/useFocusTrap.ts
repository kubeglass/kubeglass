// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type React from "react";
import { useEffect, useRef, useState } from "react";

import { isShown } from "@/lib/key-scope";

/** A close button that the first focus passes over for the dialog's own controls. */
export const SKIP_FIRST_FOCUS = "data-skip-first-focus";

const FOCUSABLE = [
  "a[href]",
  "area[href]",
  "button",
  "input:not([type=hidden])",
  "select",
  "textarea",
  "iframe",
  "summary",
  "[contenteditable]:not([contenteditable=false])",
  "[tabindex]",
].join(", ");

/**
 * Whether Tab stops on el: on screen, enabled, not taken out of the order
 * (tabindex -1, as the options of a list worked with arrow keys are), and of
 * a group of radio buttons the checked one, or the first when none is.
 */
function isTabStop(el: HTMLElement, all: readonly HTMLElement[]): boolean {
  // An editable element is in the order without a tabindex, though its tabIndex reads -1.
  const editable = el.isContentEditable === true && !el.hasAttribute("tabindex");
  if ((!editable && el.tabIndex < 0) || el.matches(":disabled") || el.closest("[inert], [hidden]")) return false;
  // Laid out and not visibility: hidden; without checkVisibility (jsdom), not hidden by an attribute or display: none.
  if (!(typeof el.checkVisibility === "function" ? el.checkVisibility({ visibilityProperty: true }) : isShown(el))) return false;
  if (el instanceof HTMLInputElement && el.type === "radio" && el.name && !el.checked) {
    const group = all.filter((o): o is HTMLInputElement => o instanceof HTMLInputElement && o.type === "radio" && o.name === el.name && o.form === el.form);
    return group[0] === el && !group.some((o) => o.checked);
  }
  return true;
}

/** The controls Tab stops on in container, in document order (nothing here sets a positive tabindex). */
function tabStops(container: HTMLElement): HTMLElement[] {
  const all = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)];
  return all.filter((el) => isTabStop(el, all));
}

/** What has the focus, unless that is nothing (the page itself). */
function focusedElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const el = document.activeElement;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

/** The containers of the traps that are on, in the order they turned on. */
const traps: HTMLElement[] = [];

/** The trap that has the keyboard: the last one turned on that is on screen. */
function topTrap(): HTMLElement | undefined {
  for (let i = traps.length - 1; i >= 0; i--) {
    const el = traps[i]!;
    if (!el.closest("[inert], [aria-hidden=true]") && isShown(el)) return el;
  }
  return undefined;
}

/** The child of <body> that el is in: the app, or a layer put over it (a dialog, a menu). */
function layerOf(el: Element): Element {
  let at = el;
  while (at.parentElement && at.parentElement !== el.ownerDocument.body) at = at.parentElement;
  return at;
}

/** Whether el is in a layer added after the container's, such as a menu one of its buttons opened. */
function inLaterLayer(el: Element, container: HTMLElement): boolean {
  const mine = layerOf(container);
  const theirs = layerOf(el);
  return mine !== theirs && !!(mine.compareDocumentPosition(theirs) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** Whether the trap is modal: it, or the dialog it is in or holds, says aria-modal. */
function isModal(container: HTMLElement): boolean {
  return !!(container.closest("[aria-modal=true]") ?? container.querySelector("[aria-modal=true]"));
}

/**
 * Whether el may keep the focus while a modal trap is on: a menu or popover
 * opened from it, a layer added after it, or the toasts, which sit in the
 * app before every dialog and take the focus on Alt+T (Sonner's key).
 */
function keepsFocus(el: Element, container: HTMLElement): boolean {
  return inLaterLayer(el, container) || !!el.closest("[data-sonner-toaster]");
}

/** The stop Tab (or Shift+Tab) goes to from `from`, going round; from nowhere, the first (or the last). */
function nextStop(order: readonly HTMLElement[], from: Node | null, back: boolean): HTMLElement | undefined {
  if (from) {
    const i = order.indexOf(from as HTMLElement);
    if (i >= 0) return order[(i + (back ? -1 : 1) + order.length) % order.length];
    // From what isn't a stop (a button that had the focus and turned
    // disabled, a spot clicked): the nearest stop after it, or before it.
    const next = back
      ? order.findLast((el) => !!(from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING))
      : order.find((el) => !!(from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (next) return next;
  }
  return back ? order.at(-1) : order[0];
}

/**
 * Tab and Shift+Tab go round container's controls: for a view over the page
 * that isn't a dialog (the logs in full screen, a maximized shell), whose
 * key handler calls this. From the page around it (the focus on main or
 * the body), Tab goes into it.
 */
export function keepTabIn(container: HTMLElement, e: KeyboardEvent): void {
  if (e.key !== "Tab" || e.ctrlKey || e.metaKey || e.defaultPrevented || e.isComposing) return;
  const order = tabStops(container);
  if (order.length === 0) return;
  const at = document.activeElement;
  e.preventDefault();
  nextStop(order, at && container.contains(at) && at !== container ? at : null, e.shiftKey)?.focus();
}

/**
 * Traps keyboard focus within a container element while active: Tab and
 * Shift+Tab go round its controls. It focuses the first one (passing over a
 * close button marked SKIP_FIRST_FOCUS), unless a field with autoFocus took
 * the focus already, and gives the focus back when it turns off.
 *
 * The trap moves the focus on every Tab itself, to the next control it
 * holds, rather than waiting for the Tab on its last control: Safari by
 * default tabs to text fields only, so there Tab never reached the last
 * button and went on to the page behind. A control that takes Tab for
 * itself (the palette's search everywhere, the YAML editor's indent)
 * cancels it, and the trap leaves it alone. Of the traps on at once, the
 * last one on screen has the keyboard.
 *
 * A modal trap also takes the focus back when something behind it gets it
 * (a click in Safari, a page's own focus call), to the control in it that
 * had it last, so the keys typed go to the dialog, not to the list under
 * it, and brings Tab from the page into it. A menu or popover opened from
 * it is a layer added after it, and keeps the focus it takes, as do the
 * toasts. modal: false is for a trap over part of the page only, such as
 * the dock's pickers: Tab goes round it while the focus is in it, and the
 * page keeps its own. Unset, a trap is modal when it says aria-modal.
 *
 * The focus goes back to the element that had it as the trap turned on,
 * read while rendering: by the time an effect runs, an autoFocus field or a
 * child's effect has moved it into the container. When that element is gone
 * (a menu item), it goes to what had the focus when the trap took it, such
 * as the menu's trigger, and then to fallback, which may be in the
 * container when that stays mounted, as a sidebar does when it stops being
 * over the page.
 *
 * onlyIfLost leaves the focus where it is when something outside took it
 * meanwhile, such as the page a link in a drawer opened; such a trap lets
 * the focus go while it is on.
 */
export function useFocusTrap<T extends HTMLElement = HTMLDivElement>(
  active: boolean = true,
  { onlyIfLost = false, fallback, modal }: { onlyIfLost?: boolean; fallback?: () => HTMLElement | null; modal?: boolean } = {},
): React.RefObject<T | null> {
  const containerRef = useRef<T>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(() => (active ? focusedElement() : null));
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) {
    setWasActive(active);
    setOpener(active ? focusedElement() : null);
  }

  useEffect(() => {
    if (!active) return;

    const container = containerRef.current;
    if (!container) return;

    const before = focusedElement();
    const covers = () => modal ?? isModal(container);
    const focusContainer = () => {
      container.setAttribute('tabindex', '-1');
      container.focus();
    };

    // Focus the first focusable element, unless a field with autoFocus
    // already took the focus (a scale dialog's replica count): React focuses
    // it before this runs, and moving on to the close button lost it.
    const initial = tabStops(container);
    if (container.contains(document.activeElement)) {
      // Keep it.
    } else if (initial.length > 0) {
      (initial.find((el) => !el.hasAttribute(SKIP_FIRST_FOCUS)) ?? initial[0])?.focus();
    } else {
      focusContainer();
    }

    // The control in it that had the focus last, and a spot clicked in it
    // since: with the focus on nothing, Tab goes on from there, as in Chrome.
    let last = focusedElement();
    let clicked: Node | null = null;

    // On window, bubbling: after the page's own handlers, so one that took Tab has canceled it.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.defaultPrevented || e.isComposing || topTrap() !== container) return;
      const at = focusedElement();
      // From outside, Tab is the page's, or a menu's opened from it (the focus comes back below), or, modal, the trap's.
      if (at && !container.contains(at) && (!covers() || keepsFocus(at, container))) return;
      // From nothing (a click on no control), a trap over part of the page has it only after a click in it.
      if (!at && !covers() && !(clicked?.isConnected && container.contains(clicked))) return;
      e.preventDefault();
      const order = tabStops(container);
      if (order.length === 0) {
        focusContainer();
        return;
      }
      const inside = (n: Node | null) => !!n?.isConnected && container.contains(n) && n !== container;
      const from = [at, clicked, last].find(inside) ?? null;
      nextStop(order, from, e.shiftKey)?.focus();
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      if (container.contains(target)) {
        last = target;
        clicked = null;
        return;
      }
      if (onlyIfLost || topTrap() !== container || !covers() || keepsFocus(target, container)) return;
      const back = last?.isConnected && container.contains(last) ? last : tabStops(container)[0];
      if (back) back.focus();
      else focusContainer();
    };

    const onPointerDown = (e: PointerEvent) => {
      clicked = e.target instanceof Node && container.contains(e.target) ? e.target : null;
    };

    traps.push(container);
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onPointerDown, true);

    return () => {
      const i = traps.lastIndexOf(container);
      if (i >= 0) traps.splice(i, 1);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onPointerDown, true);
      // In the container, or nowhere since it went away.
      const now = focusedElement();
      if (onlyIfLost && now && !container.contains(now)) return;
      const back = [opener, before].find((el) => el?.isConnected && !container.contains(el)) ?? fallback?.();
      back?.focus();
    };
  }, [active, opener, onlyIfLost, fallback, modal]);

  return containerRef;
}
