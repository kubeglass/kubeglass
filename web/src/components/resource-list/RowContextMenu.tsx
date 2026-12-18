// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A row's menu at the pointer (right-click) or under the row (Shift+F10 or
 * the context menu key): what the row's keys do, with the keys on the
 * right. The arrows, Home and End move, Enter runs an item, an item's own
 * key runs it too, and Escape or Tab closes the menu.
 */
import { type KeyboardEvent, memo, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { keyLabel as platformLabel } from "@/lib/extension-keys";
import { cn, isMac } from "@/lib/utils";

export interface MenuCommand {
  type?: "item";
  id: string;
  label: string;
  icon?: ReactNode;
  /** The list key that does the same, as typed: "l", "K" (Shift-K), "Ctrl+d". */
  shortcut?: string;
  danger?: boolean;
  /** Refused: it stays, takes the focus and says why (description), and choosing it does nothing. */
  disabled?: boolean;
  /** A line under the label, such as why it is refused; also its accessible description. */
  description?: string;
  onSelect: () => void;
}

export type MenuEntry = MenuCommand | { type: "separator" };

/** A key as menus show it: K is ⇧K on a Mac and Shift+K elsewhere, Ctrl+d is ⌃D or Ctrl+D, Enter is ↵. */
export function keyLabel(key: string, mac = isMac): string {
  if (key === "Enter") return "↵";
  if (key === " ") return "Space";
  const ctrl = /^Ctrl\+(.+)$/.exec(key);
  if (ctrl) return platformLabel(`Ctrl-${ctrl[1]!.toUpperCase()}`, mac);
  if (/^[A-Z]$/.test(key)) return platformLabel(`Shift-${key}`, mac);
  return key;
}

/** A key as aria-keyshortcuts names it: K is Shift+K, Ctrl+d is Control+D. */
export function ariaKeys(key: string): string {
  const ctrl = /^Ctrl\+(.+)$/.exec(key);
  if (ctrl) return `Control+${ctrl[1]!.toUpperCase()}`;
  if (/^[A-Z]$/.test(key)) return `Shift+${key}`;
  return key === " " ? "Space" : key;
}

/** Drops separators at either end and doubled ones, left by items that don't apply. */
export function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) {
    if (e.type === "separator" && (out.length === 0 || out[out.length - 1]!.type === "separator")) continue;
    out.push(e);
  }
  while (out.length && out[out.length - 1]!.type === "separator") out.pop();
  return out;
}

const GAP = 4;

export const RowContextMenu = memo(function RowContextMenu({ x, y, label, entries, onClose }: {
  /** Where it opens, in viewport pixels; it moves left or up to stay on screen. */
  x: number;
  y: number;
  label: string;
  entries: MenuEntry[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const opener = useRef<Element | null>(null);
  const id = useId();

  // Placed again when its items change its size: a refusal that arrives after it opened.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    opener.current = document.activeElement;
    // Below the point, else above it, else as low as it fits; taller than
    // the window it scrolls inside (max-h).
    const place = () => {
      const w = el.offsetWidth;
      const h = Math.min(Math.max(el.offsetHeight, el.scrollHeight), window.innerHeight - 2 * GAP);
      const left = Math.max(GAP, Math.min(x, window.innerWidth - w - GAP));
      const top = y + h + GAP <= window.innerHeight ? y : y - h >= GAP ? y - h : Math.max(GAP, window.innerHeight - GAP - h);
      setPos((p) => (p?.left === left && p.top === top ? p : { left, top }));
    };
    place();
    const resized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    resized?.observe(el);
    return () => resized?.disconnect();
  }, [x, y]);
  // Once placed (a hidden element can't take the focus), the first item has it.
  const placed = !!pos;
  useLayoutEffect(() => {
    if (placed) ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
  }, [placed]);

  // Closing gives the focus back to where it was, as a native menu does.
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  useEffect(() => {
    const shut = () => close.current();
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) shut(); };
    const onScroll = (e: Event) => { if (!ref.current?.contains(e.target as Node)) shut(); };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", shut);
    window.addEventListener("blur", shut);
    const back = opener;
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", shut);
      window.removeEventListener("blur", shut);
      if (back.current instanceof HTMLElement && back.current.isConnected) back.current.focus({ preventScroll: true });
    };
  }, []);

  const run = (item: MenuCommand) => {
    if (item.disabled) return;
    onClose();
    item.onSelect();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const focus = (i: number) => items[(i + items.length) % items.length]?.focus();
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); focus(at + 1); return;
      case "ArrowUp": e.preventDefault(); focus(at - 1); return;
      case "Home": e.preventDefault(); focus(0); return;
      case "End": e.preventDefault(); focus(items.length - 1); return;
      case "Escape": e.preventDefault(); e.stopPropagation(); onClose(); return;
      case "Tab": e.preventDefault(); onClose(); return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
    // An item's own key runs it, as an accelerator does.
    const hit = entries.find((x): x is MenuCommand => x.type !== "separator" && x.shortcut === e.key);
    if (hit) {
      e.preventDefault();
      // A refused item's key takes the focus there, where its description says why.
      if (hit.disabled) items[entries.filter((x) => x.type !== "separator").indexOf(hit)]?.focus();
      else run(hit);
    }
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      className={cn("kg-dropdown fixed z-50 max-h-[calc(100dvh-0.5rem)] min-w-56 max-w-[calc(100vw-0.5rem)] overflow-y-auto py-1", entries.some((e) => e.type !== "separator" && e.description) && "w-72")}
      style={pos ?? { left: x, top: y, visibility: "hidden" }}
    >
      {entries.map((entry, i) => {
        if (entry.type === "separator") return <div key={`sep-${i}`} role="separator" className="my-1 h-px bg-border" />;
        const describedBy = entry.description ? `${id}-${i}` : undefined;
        // A refused item looks dimmed in its label, icon and key, so its description stays legible.
        const dim = entry.disabled ? "opacity-70" : undefined;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            // Not disabled: a disabled button can't take the focus.
            aria-disabled={entry.disabled || undefined}
            aria-describedby={describedBy}
            aria-keyshortcuts={entry.shortcut ? ariaKeys(entry.shortcut) : undefined}
            onClick={() => run(entry)}
            className={cn(
              "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm outline-none transition-colors duration-100",
              entry.disabled
                ? "cursor-not-allowed text-content focus-visible:bg-surface-inset"
                : entry.danger ? "text-status-error hover:bg-status-error-muted focus-visible:bg-status-error-muted" : "text-content hover:bg-surface-inset focus-visible:bg-surface-inset",
            )}
          >
            <span className={cn("flex size-4 shrink-0 items-center justify-center [&>svg]:size-4", dim, describedBy && "self-start")} aria-hidden>{entry.icon}</span>
            {describedBy ? (
              <span className="min-w-0 flex-1">
                <span className={cn("block truncate", dim)}>{entry.label}</span>
                {/* Hidden from the name, which is the label; the description reads it. */}
                <span id={describedBy} aria-hidden="true" className="mt-0.5 block text-xs leading-snug text-content-secondary">{entry.description}</span>
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            )}
            {entry.shortcut && (
              <kbd className={cn("ml-4 shrink-0 font-mono text-xs text-content-tertiary", dim, describedBy && "self-start")}>{keyLabel(entry.shortcut)}</kbd>
            )}
          </button>
        );
      })}
    </div>,
    document.body,
  );
});
