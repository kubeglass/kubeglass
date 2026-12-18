// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Accessible dropdown menu with keyboard navigation and ARIA semantics. */
import {
  cloneElement,
  type CSSProperties,
  isValidElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/utils";

type MenuItemVariant = "default" | "danger";

export type MenuItem =
  | {
      type?: "item";
      label: string;
      icon?: ReactNode;
      onClick: () => void;
      variant?: MenuItemVariant;
      /**
       * Refused: the item stays in the menu and takes the focus (so a
       * keyboard reaches its description), but choosing it does nothing.
       */
      disabled?: boolean;
      /**
       * A line under the label, such as why the item is refused. It is the
       * item's accessible description, and visible, so a tap shows it too.
       */
      description?: string;
      /** A key that does the same, shown at the item's end, e.g. "⇧K". */
      shortcut?: string;
    }
  | { type: "separator" };

type Align = "start" | "end";

/** Pixels between the menu and its trigger, and the least between it and the screen's edge. */
const GAP = 4;

interface DropdownMenuProps {
  /** Trigger element (rendered as-is, wrapped in a button context) */
  trigger: ReactNode;
  /** Menu items, or a function that makes them when the menu opens. */
  items: MenuItem[] | (() => MenuItem[]);
  /** Horizontal alignment relative to trigger */
  align?: Align;
  /** Extra class on the menu panel */
  className?: string;
  /**
   * Render the menu in the document body, placed under (or above) the
   * trigger, for triggers inside scrolling or clipped containers such as
   * list rows.
   */
  portal?: boolean;
  /** Told when the menu opens and closes, for items that are worked out while it is open. */
  onOpenChange?: (open: boolean) => void;
}

/**
 * The keys that open a menu from its button: Enter, Space and the down
 * arrow, except in a list's row, where the arrows move between rows.
 */
function opensOn(e: React.KeyboardEvent): boolean {
  if (e.key === "Enter" || e.key === " ") return true;
  return e.key === "ArrowDown" && !e.currentTarget.closest("[role=row]");
}

export function DropdownMenu({
  trigger,
  items,
  align = "end",
  className,
  portal = false,
  onOpenChange,
}: DropdownMenuProps) {
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusIndexRef = useRef(-1);
  const [placed, setPlaced] = useState<CSSProperties>();
  const id = useId();

  const close = useCallback(() => {
    setOpen(false);
    focusIndexRef.current = -1;
  }, [setOpen]);

  /**
   * Closes the menu and gives the focus back to its trigger, unless the
   * focus has gone elsewhere: Esc, Tab (which then moves on from the
   * trigger) and a pick, before the item runs, so a dialog it opens gives
   * the focus back there too.
   */
  const closeToTrigger = useCallback(() => {
    const active = document.activeElement;
    // The trigger is the container's first button; a menu that isn't in a portal comes after it.
    if (!active || active === document.body || menuRef.current?.contains(active)) containerRef.current?.querySelector<HTMLElement>("button")?.focus();
    close();
  }, [close]);

  const toggle = useCallback(() => setOpen(!open), [open, setOpen]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open, close]);

  // The menu sits by its trigger, above it when there's no room below,
  // moved sideways as far as it takes to stay on the screen, in a portal
  // or not; it moves again when its items change its size (a refusal that
  // arrives after it opened). A portaled menu closes when the page under
  // it scrolls or the window resizes; one that isn't scrolls with its
  // trigger, and is placed again when the window resizes. A portaled menu
  // that fits neither below nor above its trigger stays on the screen
  // over it, and scrolls inside when it is taller than the screen; one that
  // isn't in a portal opens below, where the page scrolls to it.
  useLayoutEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    const menu = menuRef.current;
    if (!container || !menu) return;
    const place = () => {
      const rect = container.getBoundingClientRect();
      const width = menu.offsetWidth;
      const screenWidth = document.documentElement.clientWidth || window.innerWidth;
      const screenHeight = window.innerHeight;
      const room = screenHeight - 2 * GAP;
      // Its whole height, also while it is capped to the screen's.
      const whole = Math.max(menu.offsetHeight, menu.scrollHeight);
      const height = portal ? Math.min(whole, room) : whole;
      let top: number;
      if (rect.bottom + GAP + height <= screenHeight) top = rect.bottom + GAP;
      else if (rect.top - GAP - height >= GAP) top = rect.top - GAP - height;
      else top = portal ? Math.max(GAP, screenHeight - GAP - height) : rect.bottom + GAP;
      const wanted = align === "end" ? rect.right - width : rect.left;
      const left = Math.max(GAP, Math.min(wanted, screenWidth - width - GAP));
      // Without a portal the menu is placed in its trigger's box, which scrolls with the page.
      const next: CSSProperties = portal ? { position: "fixed", top, left, maxHeight: room, overflowY: "auto" } : { top: top - rect.top, left: left - rect.left };
      setPlaced((prev) => (prev?.top === next.top && prev?.left === next.left && prev?.maxHeight === next.maxHeight ? prev : next));
    };
    place();
    const resized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    resized?.observe(menu);
    const onScroll = (e: Event) => { if (!menu.contains(e.target as Node)) close(); };
    if (portal) window.addEventListener("scroll", onScroll, true);
    // A phone resizes the window as its address bar collapses: a menu that
    // isn't in a portal moves with the page, so it is placed again.
    const onResize = portal ? close : place;
    window.addEventListener("resize", onResize);
    return () => {
      resized?.disconnect();
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      setPlaced(undefined);
    };
  }, [open, portal, align, close]);

  // Focus the first item on open, refused or not, as the arrow keys reach
  // every item, once the menu is placed (hidden until then, it can't take
  // the focus).
  const ready = open && !!placed;
  useEffect(() => {
    if (ready && menuRef.current) {
      const items = menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]');
      if (items.length > 0) {
        focusIndexRef.current = 0;
        items[0]?.focus();
      }
    }
  }, [ready]);

  const wrap = (menu: ReactNode) => (portal ? createPortal(menu, document.body) : menu);
  const list = open ? (typeof items === "function" ? items() : items) : [];

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!open || !menuRef.current) return;

      const menuItems = menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]');
      const len = menuItems.length;
      if (len === 0) return;

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          focusIndexRef.current = (focusIndexRef.current + 1) % len;
          menuItems[focusIndexRef.current]?.focus();
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          focusIndexRef.current =
            (focusIndexRef.current - 1 + len) % len;
          menuItems[focusIndexRef.current]?.focus();
          break;
        }
        case "Home": {
          e.preventDefault();
          focusIndexRef.current = 0;
          menuItems[0]?.focus();
          break;
        }
        case "End": {
          e.preventDefault();
          focusIndexRef.current = len - 1;
          menuItems[len - 1]?.focus();
          break;
        }
        case "Escape": {
          e.preventDefault();
          // The page's own Esc (back to the list) waits for the next one.
          e.stopPropagation();
          closeToTrigger();
          break;
        }
        case "Tab": {
          closeToTrigger();
          break;
        }
      }
    },
    [open, closeToTrigger],
  );

  // A menu button (WAI-ARIA APG): the trigger says it opens a menu and
  // whether it is open, and the menu is named by the trigger.
  const isButton = isValidElement<{ onClick?: (event: React.MouseEvent) => void; onKeyDown?: (event: React.KeyboardEvent) => void; type?: string; id?: string }>(trigger) && trigger.type === "button";
  const triggerId = (isButton ? trigger.props.id : undefined) ?? `${id}-trigger`;
  const menuId = `${id}-menu`;
  const menuButton = { id: triggerId, "aria-haspopup": "menu", "aria-expanded": open, "aria-controls": open ? menuId : undefined } as const;

  return (
    <div ref={containerRef} className="relative inline-flex">
      {isButton
        ? cloneElement(trigger, {
            ...menuButton,
            type: trigger.props.type ?? "button",
            onClick: (event) => {
              trigger.props.onClick?.(event);
              toggle();
            },
            onKeyDown: (event) => {
              trigger.props.onKeyDown?.(event);
              if (opensOn(event)) {
                event.preventDefault();
                setOpen(true);
              }
            },
          })
        : (
          <button
            {...menuButton}
            type="button"
            onClick={toggle}
            onKeyDown={(e) => {
              if (opensOn(e)) {
                e.preventDefault();
                setOpen(true);
              }
            }}
          >
            {trigger}
          </button>
        )}

      {open && wrap(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          tabIndex={-1}
          // As wide as its items: without a portal the trigger's narrow box would otherwise wrap them.
          className={cn("kg-dropdown w-max min-w-[160px] max-w-[calc(100vw-0.5rem)] py-1", portal && "z-50", className)}
          style={{ ...placed, visibility: placed ? undefined : "hidden" }}
          onKeyDown={handleKeyDown}
        >
          {list.map((item, i) => {
            if (item.type === "separator") {
              return (
                <div
                  key={`sep-${i}`}
                  role="separator"
                  className="my-1 h-px bg-border"
                />
              );
            }

            const isDanger = item.variant === "danger";
            const describedBy = item.description ? `${id}-${i}` : undefined;
            // A refused item looks dimmed in its label, icon and key, so its description stays legible.
            const dim = item.disabled ? "opacity-70" : undefined;
            return (
              <button
                key={item.label}
                role="menuitem"
                type="button"
                // Not disabled: a disabled button can't take the focus.
                aria-disabled={item.disabled || undefined}
                aria-describedby={describedBy}
                onClick={item.disabled ? undefined : () => {
                  closeToTrigger();
                  item.onClick();
                }}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-1.5 text-sm text-left",
                  "transition-colors duration-100",
                  item.disabled
                    ? "cursor-not-allowed opacity-100"
                    : isDanger
                      ? "text-status-error hover:bg-status-error-muted"
                      : "text-content hover:bg-surface-inset",
                )}
              >
                {item.icon && (
                  <span
                    className={cn("shrink-0 [&>svg]:w-4 [&>svg]:h-4", dim, describedBy && "mt-0.5 self-start")}
                    aria-hidden="true"
                  >
                    {item.icon}
                  </span>
                )}
                {describedBy ? (
                  <span className="min-w-0 flex-1">
                    <span className={cn("block", dim)}>{item.label}</span>
                    {/* Hidden from the name, which is the label; the description reads it. */}
                    <span id={describedBy} aria-hidden="true" className="mt-0.5 block text-xs leading-snug text-content-secondary">{item.description}</span>
                  </span>
                ) : (
                  <span className={dim}>{item.label}</span>
                )}
                {/* A touch screen has no keys to press. */}
                {item.shortcut && <kbd className={cn("ml-auto pl-4 font-mono text-xs text-content-tertiary pointer-coarse:hidden", dim, describedBy && "self-start")}>{item.shortcut}</kbd>}
              </button>
            );
          })}
        </div>,
      )}
    </div>
  );
}
