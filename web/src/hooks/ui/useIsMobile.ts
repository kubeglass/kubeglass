// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useSyncExternalStore } from "react";

/**
 * Breakpoint must match Tailwind's `md` (768px).
 * Uses `max-width: 767px` so the boolean flips at exactly the same
 * pixel boundary as `md:hidden` / `md:block`.
 *
 * `mql` and `snapshot` are initialized eagerly at module load so the
 * very first `getSnapshot()` returns the correct value - this prevents
 * a flash where mobile renders one frame of the desktop layout.
 */
const MQ = "(max-width: 767px)";

const mql: MediaQueryList | null =
  typeof window !== "undefined" ? window.matchMedia(MQ) : null;
let snapshot = mql?.matches ?? false;

const listeners = new Set<() => void>();

function getSnapshot() {
  return snapshot;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  const handler = (e: MediaQueryListEvent) => {
    snapshot = e.matches;
    listeners.forEach((fn) => fn());
  };
  mql?.addEventListener("change", handler);
  return () => {
    listeners.delete(cb);
    mql?.removeEventListener("change", handler);
  };
}

/** Returns `true` when the viewport is below the `md` breakpoint (< 768px). */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

