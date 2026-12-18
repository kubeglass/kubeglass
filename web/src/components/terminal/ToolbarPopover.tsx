// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ToolbarPopover - Portal-based popover with viewport-aware positioning.
 *
 * Renders children via `createPortal` at the <body> level to prevent
 * overflow clipping when the dock sits near screen edges.
 * Automatically detects whether to open above or below the anchor
 * element and clamps to viewport boundaries.
 *
 * A menu in it (role=menu) works as a menu button's (WAI-ARIA APG): its
 * first item takes the focus as it opens, the arrow keys, Home and End move
 * through the items, Esc and Tab close it, and the focus goes back to the
 * button, unless an item it ran moved the focus elsewhere.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/utils";

interface ToolbarPopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  /** Popover width in px */
  width?: number;
  /** Horizontal alignment relative to anchor */
  align?: "start" | "end";
  className?: string;
}

/** The items of the menu in el, in order, but not the disabled ones. */
function menuItems(el: HTMLElement | null): HTMLElement[] {
  return [...(el?.querySelectorAll<HTMLElement>("[role=menu] :is([role=menuitem], [role=menuitemradio], [role=menuitemcheckbox])") ?? [])]
    .filter((item) => !item.matches(":disabled, [aria-disabled=true]"));
}

export function ToolbarPopover({
  anchorRef,
  open,
  onClose,
  children,
  width = 320,
  align = "end",
  className,
}: ToolbarPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<React.CSSProperties>({});
  // Whether the focus was in it, to give it back to the button as it closes.
  const hadFocusRef = useRef(false);

  // Compute position from anchor rect + viewport dimensions
  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;

    const anchor = anchorRef.current.getBoundingClientRect();
    const viewH = window.innerHeight;
    const viewW = window.innerWidth;
    const pad = 8;
    const gap = 4;

    // Vertical: below when the content fits there, else on the roomier side.
    // A menu from the dock's toolbar, near the bottom of the window,
    // opens upward instead of scrolling. The content is measured as it first
    // renders, before it's placed.
    const spaceBelow = viewH - anchor.bottom;
    const spaceAbove = anchor.top;
    const needed = (popoverRef.current?.scrollHeight ?? 240) + gap + pad;
    const openBelow = spaceBelow >= needed || spaceBelow >= spaceAbove;

    const css: React.CSSProperties = { position: "fixed" };

    if (openBelow) {
      css.top = anchor.bottom + gap;
      css.maxHeight = viewH - anchor.bottom - gap - pad;
    } else {
      css.bottom = viewH - anchor.top + gap;
      css.maxHeight = anchor.top - gap - pad;
    }

    // Horizontal: align-end (right edge of anchor) or align-start (left edge)
    // Clamp width to viewport on mobile
    const clampedWidth = Math.min(width, viewW - 2 * pad);
    if (align === "end") {
      let left = anchor.right - clampedWidth;
      if (left < pad) left = pad;
      css.left = left;
    } else {
      let left = anchor.left;
      if (left + clampedWidth > viewW - pad) left = viewW - clampedWidth - pad;
      css.left = left;
    }

    css.width = clampedWidth;
    setStyle(css);
  }, [open, anchorRef, width, align]);

  // Close on outside click and Escape
  useEffect(() => {
    if (!open) return;

    const handleClick = (e: MouseEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        !anchorRef.current?.contains(e.target as Node)
      ) {
        onClose();
      }
    };
    // An Esc it takes is done: the maximized Shell tab's own Esc leaves it.
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (popoverRef.current?.contains(document.activeElement)) anchorRef.current?.focus({ preventScroll: true });
      onClose();
    };

    // Delay to avoid the toggle click immediately closing
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClick);
      document.addEventListener("keydown", handleKey);
    }, 0);

    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open, onClose, anchorRef]);

  // The menu's first item takes the focus; as it closes with the focus in
  // it, which then falls to nothing, the focus goes back to the button.
  useEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    hadFocusRef.current = false;
    menuItems(popoverRef.current)[0]?.focus({ preventScroll: true });
    return () => {
      const at = document.activeElement;
      if (hadFocusRef.current && (!at || at === document.body)) anchor?.focus({ preventScroll: true });
    };
  }, [open, anchorRef]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const items = menuItems(popoverRef.current);
    if (items.length === 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      items[(i + items.length) % items.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? -1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if (e.key === "Tab") {
      // Closed, from its button: the browser's Tab goes on from there.
      anchorRef.current?.focus({ preventScroll: true });
      onClose();
    }
  };

  if (!open) return null;

  return createPortal(
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the keys move through the menu items inside
    <div
      ref={popoverRef}
      onKeyDown={onKeyDown}
      onFocus={() => { hadFocusRef.current = true; }}
      style={style}
      className={cn(
        "kg-dropdown-surface bg-surface-elevated border border-border rounded-xl shadow-dropdown z-50 animate-fade-in overflow-y-auto flex flex-col",
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  );
}
