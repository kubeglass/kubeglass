// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type RefObject, useEffect } from "react";

import { useLatest } from "@/hooks/useLatest";

/**
 * Esc for a panel over part of the page, such as the dock's pickers: it
 * runs onEscape for a press that comes from inside the panel, or from
 * nothing (the page itself) after a click in it. An Esc on the page above
 * the dock, or one that closes a dialog opened over the panel, stays theirs.
 */
export function useEscapeWithin(ref: RefObject<HTMLElement | null>, active: boolean, onEscape: () => void): void {
  const onEscapeRef = useLatest(onEscape);
  useEffect(() => {
    if (!active) return;
    let clickedIn = false;
    const onPointerDown = (e: PointerEvent) => {
      clickedIn = e.target instanceof Node && !!ref.current?.contains(e.target);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target instanceof Node ? e.target : null;
      const fromNothing = !target || target === document.body;
      if (!(target && ref.current?.contains(target)) && !(fromNothing && clickedIn)) return;
      e.preventDefault();
      onEscapeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, ref, onEscapeRef]);
}
