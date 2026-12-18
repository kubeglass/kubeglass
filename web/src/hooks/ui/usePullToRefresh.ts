// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect, useRef, useState } from "react";

import { useLatest } from "@/hooks/useLatest";

const THRESHOLD = 80; // px of pull distance before triggering
const MAX_PULL = 120; // px maximum visual pull indicator distance
const RESISTANCE = 0.4; // dampening factor to feel like native rubber band

/** Elements that take touch gestures themselves: a downward pan there is theirs. */
const OWN_GESTURES = ".monaco-editor, .xterm";

/** The elements from target up to root, root left out. */
function* between(target: EventTarget | null, root: HTMLElement): Generator<Element> {
  for (let el = target instanceof Element ? target : null; el && el !== root; el = el.parentElement) yield el;
}

/**
 * Whether something between target and root scrolls and isn't at its top:
 * a swipe down there scrolls it back up. Lists scroll inside the page
 * (DataList, the hub pages), so the page itself is at its top.
 */
function scrolledBelow(target: EventTarget | null, root: HTMLElement): boolean {
  for (const el of between(target, root)) {
    if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) return true;
  }
  return false;
}

/** Whether something between target and root takes touch gestures itself: an editor, a terminal, the Map. */
function ownsGestures(target: EventTarget | null, root: HTMLElement): boolean {
  for (const el of between(target, root)) {
    if (el.matches(OWN_GESTURES) || getComputedStyle(el).touchAction === "none") return true;
  }
  return false;
}

interface PullToRefreshState {
  /** Current pull distance (0 when not pulling). */
  pullDistance: number;
  /** Whether the refresh callback is currently executing. */
  refreshing: boolean;
}

/**
 * Pull-to-refresh gesture for touch devices.
 *
 * Attaches to a scrollable container ref. When the user pulls down from
 * the top (scrollTop === 0), a visual indicator appears. Releasing past
 * the threshold fires `onRefresh`. The indicator resets once its
 * promise settles; `onRefresh` shows its own errors. A list that scrolls
 * inside the container keeps its swipes until it is at its top too.
 *
 * Only activates on `pointer: coarse` devices to avoid conflicting
 * with mouse scroll on desktop.
 */
export function usePullToRefresh(
  scrollRef: React.RefObject<HTMLElement | null>,
  onRefresh: () => Promise<void>,
): PullToRefreshState {
  const [pullDistance, setPullDistance] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const touchStartY = useRef(0);
  const touchTarget = useRef<EventTarget | null>(null);
  const pulling = useRef(false);
  const currentDistance = useRef(0);
  const refreshingRef = useRef(false);
  const mountedRef = useRef(true);
  const onRefreshRef = useLatest(onRefresh);

  const isCoarse = useRef(
    typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    function resetPull() {
      currentDistance.current = 0;
      if (mountedRef.current) {
        setPullDistance(0);
      }
    }

    function onTouchStart(e: TouchEvent) {
      const node = scrollRef.current;
      if (!node || !isCoarse.current || refreshingRef.current) return;
      if (node.scrollTop > 0 || scrolledBelow(e.target, node) || ownsGestures(e.target, node)) return;
      const touch = e.touches[0];
      if (!touch) return;
      touchStartY.current = touch.clientY;
      touchTarget.current = e.target;
      currentDistance.current = 0;
      pulling.current = true;
    }

    function onTouchMove(e: TouchEvent) {
      if (!pulling.current) return;
      const touch = e.touches[0];
      if (!touch) return;
      // A swipe up first scrolls the list down; coming back down then scrolls it.
      const node = scrollRef.current;
      if (!node || node.scrollTop > 0 || scrolledBelow(touchTarget.current, node)) {
        pulling.current = false;
        resetPull();
        return;
      }

      const deltaY = touch.clientY - touchStartY.current;
      if (deltaY <= 0) {
        resetPull();
        return;
      }

      const distance = Math.min(deltaY * RESISTANCE, MAX_PULL);
      currentDistance.current = distance;
      setPullDistance(distance);

      if (distance > 0) {
        e.preventDefault();
      }
    }

    async function endPull() {
      touchTarget.current = null;
      if (!pulling.current) return;
      pulling.current = false;

      if (currentDistance.current >= THRESHOLD * RESISTANCE) {
        refreshingRef.current = true;
        if (mountedRef.current) {
          setRefreshing(true);
        }
        resetPull();
        try {
          await onRefreshRef.current();
        } finally {
          refreshingRef.current = false;
          if (mountedRef.current) {
            setRefreshing(false);
          }
        }
        return;
      }

      resetPull();
    }

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    const onTouchEnd = () => void endPull();
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchEnd);
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [onRefreshRef, scrollRef]);

  return { pullDistance, refreshing };
}
