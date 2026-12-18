// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** How long a page coming back gets to grow tall enough for its scroll position. */
const RESTORE_FOR_MS = 1500;

/**
 * Scrolls el to top once it is tall enough: a page coming back with Back
 * may still be rendering or loading what made it tall. It tries each frame
 * for a while and stops as soon as the user scrolls, clicks or types.
 * Returns a function that stops it.
 */
export function restoreScroll(el: HTMLElement, top: number, now: () => number = () => performance.now()): () => void {
  const until = now() + RESTORE_FOR_MS;
  let frame = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    for (const type of USER_INPUT) el.removeEventListener(type, stop);
  };
  for (const type of USER_INPUT) el.addEventListener(type, stop, { passive: true });
  const step = () => {
    if (stopped) return;
    el.scrollTo({ top, behavior: "instant" });
    if (Math.abs(el.scrollTop - top) <= 1 || now() >= until) {
      stop();
      return;
    }
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  return stop;
}

const USER_INPUT = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
