// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where toasts go while a dialog is open: where they are set to go when
 * that is beside the dialog, else just above its buttons, so a toast never
 * sits on Done or Cancel and takes the click. Toasts on the undo toasts'
 * side go above them too, so Undo stays in reach.
 */
import { useEffect, useState } from "react";

import type { ToastPosition } from "@/stores/appStore";

/** Sonner's toast width and its distance from the window's edge (24 px, 16 px on a phone). */
const TOAST_WIDTH = 356;
const OFFSET = 24;
const MOBILE_OFFSET = 16;
/** Sonner lays toasts out for a phone up to this width. */
const MOBILE_MAX = 600;
const GAP = 8;
/** Buttons this close to a dialog's bottom are its footer's. */
const FOOTER_BAND = 96;

export interface ToastPlacement {
  position: ToastPosition;
  offset?: { bottom: number };
  mobileOffset?: { bottom: number };
}

/**
 * Where toasts go while a dialog with rect is open, its buttons starting at
 * buttonsTop, in a window vw by vh: as set when they fit beside it, else at
 * the bottom on their side, just above the buttons.
 */
export function placementFor(position: ToastPosition, rect: Pick<DOMRect, "left" | "right">, buttonsTop: number, vw: number, vh: number): ToastPlacement {
  const right = position.endsWith("right");
  const mobile = vw <= MOBILE_MAX;
  const free = right ? vw - rect.right : rect.left;
  if (!mobile && free >= TOAST_WIDTH + OFFSET + GAP) return { position };
  const bottom = Math.round(Math.max(mobile ? MOBILE_OFFSET : OFFSET, vh - buttonsTop + GAP));
  return { position: right ? "bottom-right" : "bottom-left", offset: { bottom }, mobileOffset: { bottom } };
}

/**
 * placement moved above the undo toasts (UndoToast's [data-undo-stack], its
 * box stack) when toasts placed so would meet them: at the bottom, on the
 * same side, or anywhere at the bottom on a phone, where toasts take the
 * width. A placement already higher stays.
 */
export function clearOfUndo(placement: ToastPlacement, stack: Pick<DOMRect, "left" | "right" | "top"> | undefined, vw: number, vh: number): ToastPlacement {
  if (!stack || placement.position.startsWith("top")) return placement;
  const mobile = vw <= MOBILE_MAX;
  const [from, to] = mobile
    ? [MOBILE_OFFSET, vw - MOBILE_OFFSET]
    : placement.position.endsWith("right") ? [vw - OFFSET - TOAST_WIDTH, vw - OFFSET] : [OFFSET, OFFSET + TOAST_WIDTH];
  if (to <= stack.left || from >= stack.right) return placement;
  const bottom = Math.round(vh - stack.top + GAP);
  if (bottom <= (placement.offset?.bottom ?? (mobile ? MOBILE_OFFSET : OFFSET))) return placement;
  return { position: placement.position, offset: { bottom }, mobileOffset: { bottom } };
}

/** The undo toasts' box while there are some. */
function undoStack(): DOMRect | undefined {
  const stack = document.querySelector<HTMLElement>("[data-undo-stack]");
  return stack && stack.childElementCount > 0 ? stack.getBoundingClientRect() : undefined;
}

/** The open modal dialog in front, if there is one. */
function frontDialog(): HTMLElement | undefined {
  const open = [...document.querySelectorAll<HTMLElement>("[aria-modal='true']")].filter(
    (d) => !d.closest("[inert], [aria-hidden='true']") && d.getClientRects().length > 0,
  );
  return open.at(-1);
}

/** Where a dialog's buttons start: its footer, or the lowest row of buttons in it. */
function buttonsTopOf(dialog: HTMLElement, rect: DOMRect): number {
  const footer = dialog.querySelector<HTMLElement>("[data-dialog-footer]");
  if (footer) return footer.getBoundingClientRect().top;
  const low = [...dialog.querySelectorAll<HTMLElement>("button, a[href], [role='button']")]
    .map((b) => b.getBoundingClientRect())
    .filter((r) => r.height > 0 && r.bottom > rect.bottom - FOOTER_BAND);
  return low.length ? Math.min(...low.map((r) => r.top)) : rect.bottom;
}

const samePlace = (a: ToastPlacement | null, b: ToastPlacement | null) =>
  a === b || (!!a && !!b && a.position === b.position && a.offset?.bottom === b.offset?.bottom);

/** The toasts' place for the setting position, moved while a dialog is open or there are undo toasts. */
export function useToastPlacement(position: ToastPosition): ToastPlacement {
  const [moved, setMoved] = useState<ToastPlacement | null>(null);
  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const dialog = frontDialog();
      let next: ToastPlacement = { position };
      if (dialog) {
        const rect = dialog.getBoundingClientRect();
        next = placementFor(position, rect, buttonsTopOf(dialog, rect), window.innerWidth, window.innerHeight);
      }
      next = clearOfUndo(next, undoStack(), window.innerWidth, window.innerHeight);
      const placed = next.offset ? next : null;
      setMoved((prev) => (samePlace(prev, placed) ? prev : placed));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    // Dialogs open and close in the DOM; a dialog's entrance animation moves it after it is in.
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal", "aria-hidden", "inert"] });
    window.addEventListener("resize", schedule);
    document.addEventListener("animationend", schedule, true);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("animationend", schedule, true);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [position]);
  return moved ?? { position };
}
