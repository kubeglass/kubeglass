// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The pieces around a DataList: its filter box, column picker, and empty and loading states. */
import { Columns3 } from "lucide-react";
import { type KeyboardEvent, memo, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Kbd } from "@/components/ui";
import { Button } from "@/components/ui/Button";
import { useFittingPlaceholder } from "@/hooks/ui/useFittingPlaceholder";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** A word in the filter box saying how it reads the filter: Regex, Selector. */
export interface FilterChip {
  label: string;
  /** Said to screen readers and shown on hover. */
  title?: string;
  tone?: "error";
}

/**
 * The filter box: `/` focuses it, Escape clears it, Enter or the down arrow
 * goes to the first row. A placeholder too long for the box (the filter's
 * syntax, on a phone) gives way to plain "Filter…"; the help keeps the syntax.
 */
export const FilterInput = memo(function FilterInput({ inputRef, value, onChange, placeholder, label, onLeave, chips, help }: {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  /** Enter or the down arrow: the list takes over. */
  onLeave?: () => void;
  /** How the filter reads, shown at the end of the box. */
  chips?: FilterChip[];
  /** The filter's syntax, on hover. */
  help?: string;
}) {
  const chipsId = useId();
  const shownPlaceholder = useFittingPlaceholder(inputRef, [placeholder, t("common.filterPlaceholder")]);
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") { onChange(""); e.currentTarget.blur(); }
    if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); onLeave?.(); }
  };
  // The text stops where the chips and the / start, however wide they are.
  const endRef = useRef<HTMLSpanElement>(null);
  const [endWidth, setEndWidth] = useState(0);
  useLayoutEffect(() => {
    const el = endRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setEndWidth(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Never narrower than a few words: the toolbar's buttons wrap under it instead.
  return (
    <div className="relative min-w-[12rem] max-w-xl flex-1">
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={shownPlaceholder}
        aria-label={label}
        aria-describedby={chips?.length ? chipsId : undefined}
        title={help}
        spellCheck={false}
        autoComplete="off"
        className="kg-input h-8 w-full px-3 pr-8 text-sm"
        style={endWidth ? { paddingRight: endWidth + 16 } : undefined}
      />
      <span ref={endRef} className="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-1">
        {chips?.length ? (
          <span id={chipsId} className="flex items-center gap-1">
            {chips.map((c) => (
              <span
                key={c.label}
                title={c.title}
                className={cn(
                  "pointer-events-auto rounded px-1.5 text-xs leading-5 font-medium",
                  c.tone === "error" ? "bg-status-error-muted text-status-error" : "bg-accent-muted text-accent",
                )}
              >
                {c.label}
                {c.title && <span className="sr-only">: {c.title}</span>}
              </span>
            ))}
          </span>
        ) : null}
        {/* Touch screens have no / key. */}
        <Kbd className="text-content-tertiary pointer-coarse:hidden">/</Kbd>
      </span>
    </div>
  );
});

export interface PickerColumn {
  id: string;
  label: string;
  shown: boolean;
  /** Off by default, e.g. "wide" for columns kubectl shows with -o wide. */
  note?: string;
}

/**
 * The Columns button and its list of checkboxes. Opening it puts the focus
 * on the first checkbox; Esc closes it and gives the focus back to the
 * button, and the focus leaving it closes it.
 */
export const ColumnPicker = memo(function ColumnPicker({ columns, onToggle }: { columns: PickerColumn[]; onToggle: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector<HTMLElement>("input")?.focus();
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the picker closes, not the list's filter or cursor as well.
      e.preventDefault();
      setOpen(false);
      if (ref.current?.contains(document.activeElement)) buttonRef.current?.focus();
    };
    const onFocus = (e: FocusEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
    };
  }, [open]);
  if (columns.length === 0) return null;
  return (
    <div ref={ref} className="relative">
      <Button ref={buttonRef} size="sm" variant="ghost" iconLeft={<Columns3 className="size-4" />} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {t("dataList.columns")}
      </Button>
      {open && (
        <div ref={panelRef} role="dialog" aria-label={t("dataList.columns")} className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-border bg-surface-elevated p-1 shadow-lg">
          {columns.map((c) => (
            <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm text-content hover:bg-surface-hover">
              <input type="checkbox" checked={c.shown} onChange={() => onToggle(c.id)} className="accent-[var(--accent)]" />
              <span className="truncate">{c.label}</span>
              {c.note && <span className="ml-auto text-xs text-content-tertiary">{c.note}</span>}
            </label>
          ))}
        </div>
      )}
    </div>
  );
});

/** What a list says in place of rows: nothing there, nothing matches, or why it couldn't load. */
export function ListMessage({ title, body, action, tone }: { title: string; body?: string; action?: ReactNode; tone?: "error" }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
      <p className={cn("text-sm font-medium", tone === "error" ? "text-status-error" : "text-content")}>{title}</p>
      {body && <p className="max-w-md text-sm text-content-secondary">{body}</p>}
      {action}
    </div>
  );
}

/** Rows of bars for a list that isn't a DataList; a DataList draws its own in its grid. */
export function ListSkeleton() {
  return (
    <div aria-busy className="divide-y divide-border/60">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex h-9 items-center gap-4 px-4">
          <div className="kg-skeleton h-3 w-48" />
          <div className="kg-skeleton h-3 w-24" />
          <div className="kg-skeleton h-3 w-16" />
        </div>
      ))}
    </div>
  );
}
