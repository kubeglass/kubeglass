// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A box that scrolls sideways when what it holds is wider than it, as a
 * table is on a phone. Arrow keys scroll a box only once something in it has
 * the focus, so a table of plain text that ran past the screen's edge
 * couldn't be read from the keyboard (WCAG 2.1.1; axe's
 * scrollable-region-focusable). While it scrolls and holds nothing that
 * takes the focus, the box is a tab stop itself, a region named by label so
 * a screen reader says what it holds; otherwise it is a plain box, and adds
 * no stop to Tab.
 */
import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

const TAKES_FOCUS = "a[href], button:not([disabled]), input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";

/** Whether el scrolls sideways with nothing in it the keyboard could scroll it from. */
export function scrollsWithoutFocus(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1 && !el.querySelector(TAKES_FOCUS);
}

export function useScrollsWithoutFocus(ref: RefObject<HTMLElement | null>): boolean {
  const [stop, setStop] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setStop(scrollsWithoutFocus(el));
    check();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(check);
    sizes.observe(el);
    if (el.firstElementChild) sizes.observe(el.firstElementChild);
    // Rows that come with links later (a table filled as its data arrives).
    const changes = new MutationObserver(check);
    changes.observe(el, { childList: true, subtree: true });
    return () => {
      sizes.disconnect();
      changes.disconnect();
    };
  }, [ref]);
  return stop;
}

export function ScrollX({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const stop = useScrollsWithoutFocus(ref);
  return (
    <div
      ref={ref}
      className={cn("kg-scroll-x overflow-x-auto focus-visible:outline-offset-[-2px]", className)}
      {...(stop ? { tabIndex: 0, role: "region", "aria-label": label } : {})}
    >
      {children}
    </div>
  );
}
