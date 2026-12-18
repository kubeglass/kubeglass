// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * Current time in milliseconds, refreshed every `intervalMs`.
 *
 * Use this instead of calling Date.now() during render: render must be pure,
 * and a ticking value also keeps relative times ("5m ago") up to date.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

interface SharedClock {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => number;
}

/** One timer per interval, shared by every component that reads it. */
const clocks = new Map<number, SharedClock>();

function sharedClock(intervalMs: number): SharedClock {
  const existing = clocks.get(intervalMs);
  if (existing) return existing;
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const created: SharedClock = {
    subscribe(onChange) {
      listeners.add(onChange);
      if (!timer) {
        now = Date.now();
        timer = setInterval(() => {
          now = Date.now();
          for (const l of listeners) l();
        }, intervalMs);
      }
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0 && timer) {
          clearInterval(timer);
          timer = undefined;
        }
      };
    },
    getSnapshot: () => now,
  };
  clocks.set(intervalMs, created);
  return created;
}

/**
 * Like useNow, but every component reading the same interval shares one
 * timer and re-renders on the same tick. For values shown many times on a
 * page, such as the Age column of a list.
 */
export function useSharedNow(intervalMs = 15_000): number {
  const { subscribe, getSnapshot } = sharedClock(intervalMs);
  return useSyncExternalStore(subscribe, getSnapshot);
}
