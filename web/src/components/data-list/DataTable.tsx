// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A DataList with its filter box, column picker, export, selection bar and
 * footer, for tables that aren't a kind's objects: releases, changes,
 * findings, alerts, images. It looks and works like a kind's list (same
 * rows, same keys); the table keeps its own filter, sort and columns, the
 * last two saved per tableId.
 */
import { Download } from "lucide-react";
import { type ElementType, memo, type ReactNode, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui/Button";
import { DropdownMenu } from "@/components/ui/DropdownMenu";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import type { Tone } from "@/kinds/types";
import { appStorage } from "@/lib/app-storage";
import { cn } from "@/lib/utils";

import { type ColumnPriority, type DataColumn, DataList, type SortState } from "./DataList";
import { download, downloadCsv, exportName as fileName } from "./export";
import { ColumnPicker, FilterInput, ListMessage } from "./parts";
import { ListCount } from "./states";
import { seekFirstMatch, suppressNativeMenu, useListKeyboard } from "./useListKeyboard";

export interface TableColumn<T> {
  key: string;
  label: string;
  /** A tooltip on the header, for a header too short to say it all. */
  headerTitle?: string;
  render: (row: T) => ReactNode;
  /** What the column sorts by; without it, the cell's text. */
  sortValue?: (row: T) => string | number;
  /** What the filter matches; without it, the cell's text. */
  searchValue?: (row: T) => string;
  /** A grid track, e.g. "minmax(12rem, 2fr)" for a message or "5rem" for a count. */
  width?: string;
  /** The narrowest the column gets, in pixels, when it has no width. */
  minWidth?: number;
  /** Whether the column picker may hide it (default true). */
  hideable?: boolean;
  /** Shown until the user hides it (default true). */
  defaultVisible?: boolean;
  align?: "left" | "center" | "right";
  /** A number (CPU, memory, a count, an age, a score): right-aligned, in figures of one width. */
  numeric?: boolean;
  /** Whether a header click sorts by it (default true). */
  sortable?: boolean;
  /** Let the cell's text wrap; rows are one line otherwise. */
  wrap?: boolean;
  /** Shown on a phone too; a phone shows the first column and these. */
  mobile?: boolean;
  /** The column a phone shows first and widest, in place of the first column. */
  primary?: boolean;
  /**
   * Which columns make way when the table is narrow (see DataColumn). By
   * default the first (or primary) column always shows, the phone's columns
   * come next, and the rest go first, the rightmost before the others.
   */
  priority?: ColumnPriority;
}

/** A button the selection bar shows while rows are selected. */
export interface BulkAction {
  label: string;
  icon?: ElementType;
  variant?: "default" | "danger";
  onClick: (selectedKeys: Set<string>) => void;
}

interface DataTableProps<T> {
  columns: TableColumn<T>[];
  data: readonly T[];
  rowKey: (row: T) => string;
  /** The table's name for a screen reader. */
  label?: string;
  /** Loading the first rows: skeleton rows stand in for them. */
  isLoading?: boolean;
  /** Why the rows couldn't be loaded; with rows, why they couldn't be refreshed. */
  error?: unknown;
  /** Asks again, from the error message. */
  onRetry?: () => void;
  /** When the rows were loaded (ms), shown over them when a refresh fails. */
  updatedAt?: number;
  emptyMessage?: string;
  filterPlaceholder?: string;
  showFilter?: boolean;
  /**
   * Controlled filter: the caller keeps the text, as when the server
   * filters by it too. The table still filters `data` by it as it is
   * typed, and no rows under a filter means none match it.
   */
  filter?: string;
  onFilterChange?: (filter: string) => void;
  /** Controls of the page's own, after the filter box. */
  toolbar?: ReactNode;
  /**
   * What else picks the rows the page passes, such as its own filter chips:
   * when it changes, as when the table's filter does, the table shows the
   * cursor's row if it is still there, and starts at its top otherwise.
   */
  filterKey?: string;
  /** Where a row goes when it is clicked or opened with Enter; a cell should link there too. */
  rowHref?: (row: T) => string | undefined;
  /**
   * What opening a row does. With rowHref too, a plain click and Enter run
   * this instead of following the link, as DataList's onOpen does (such as
   * opening the row beside the list); a click with a modifier still
   * follows it.
   */
  onRowClick?: (row: T) => void;
  /** The row's buttons, as icons with their names in aria-label and title, in a last column of their own. */
  rowActions?: (row: T) => ReactNode;
  /** A panel under the row, which the arrow keys and a click open and close. */
  renderExpandedRow?: (row: T) => ReactNode;
  canExpand?: (row: T) => boolean;
  rowTone?: (row: T) => Tone | undefined;
  selectable?: boolean;
  selected?: Set<string>;
  onSelectedChange?: (selected: Set<string>) => void;
  bulkActions?: BulkAction[];
  /** The sort before the user picks one; an empty column keeps the order of `data`. */
  defaultSort?: { column: string; direction?: "asc" | "desc" };
  /** Saves the sort and the columns per table. */
  tableId?: string;
  /** Controlled sort: the caller sorts `data`. */
  sortColumn?: string;
  sortDirection?: "asc" | "desc";
  onSortChange?: (column: string, direction: "asc" | "desc") => void;
  /** A status per row, counted in the footer. */
  statusAccessor?: (row: T) => string | undefined;
  /** A status's name in the footer; without it, the status with its dashes as spaces. */
  statusLabel?: (status: string) => string;
  /** Names the export file: kubeglass-<exportName>-<date>.csv. */
  exportName?: string;
  /** The table's own keys, such as l for a row's logs; true when one was handled. */
  extraKeys?: (e: KeyboardEvent, row: T | undefined) => boolean;
  /** Footer hints for those keys, as "l logs". */
  keyHints?: string[];
  className?: string;
}

/** Plain text from a rendered cell, for filtering, sorting and export; a MiddleTruncate's is its text. */
function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "props" in node) {
    const props = (node as { props: { children?: ReactNode; text?: unknown } }).props;
    return props.children == null && typeof props.text === "string" ? props.text : textOf(props.children);
  }
  return "";
}

function load<V>(key: string): V | undefined {
  try {
    const raw = appStorage.getItem(key);
    return raw ? (JSON.parse(raw) as V) : undefined;
  } catch {
    return undefined;
  }
}

function save(key: string, value: unknown) {
  try {
    appStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or full storage: the choice lasts for this page only.
  }
}

/** "expiring-soon" as "Expiring soon": a status key read as words. */
export function humanStatus(status: string): string {
  const words = status.replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : status;
}

/** The table's order before the user picks one: defaultSort's, or by the first column; an empty column keeps data's. */
function firstSort<T>(defaultSort: DataTableProps<T>["defaultSort"], columns: readonly TableColumn<T>[]): SortState | undefined {
  if (defaultSort) return defaultSort.column ? { column: defaultSort.column, dir: defaultSort.direction ?? "asc" } : undefined;
  return columns[0] ? { column: columns[0].key, dir: "asc" } : undefined;
}

const trackFor = <T,>(c: TableColumn<T>): string => c.width ?? `minmax(${c.minWidth ? `${c.minWidth / 16}rem` : "6rem"}, 1fr)`;

function DataTableBase<T>(props: DataTableProps<T>) {
  const {
    columns, data, rowKey, label, isLoading, error, onRetry, updatedAt, emptyMessage, filterPlaceholder, showFilter = true, filter, onFilterChange, toolbar, filterKey,
    rowHref, onRowClick, rowActions, renderExpandedRow, canExpand, rowTone,
    selectable, selected, onSelectedChange, bulkActions, defaultSort, tableId,
    sortColumn, sortDirection, onSortChange, statusAccessor, statusLabel, exportName, extraKeys, keyHints, className,
  } = props;
  const navigate = useNavigate();
  const compact = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  useFilterFocus(filterRef);

  // Sort: the caller's, or the table's own (saved per tableId).
  const controlled = !!onSortChange;
  const [ownSort, setOwnSort] = useState<SortState | undefined>(() => {
    const saved = tableId ? load<{ col?: string; dir?: string }>(`kg-sort-${tableId}`) : undefined;
    if (saved?.col && (saved.dir === "asc" || saved.dir === "desc")) return { column: saved.col, dir: saved.dir };
    return firstSort(defaultSort, columns);
  });
  useEffect(() => {
    if (!tableId || controlled) return;
    if (ownSort) save(`kg-sort-${tableId}`, { col: ownSort.column, dir: ownSort.dir });
    else appStorage.removeItem(`kg-sort-${tableId}`);
  }, [tableId, controlled, ownSort]);
  const sort = useMemo<SortState | undefined>(
    () => (controlled ? (sortColumn ? { column: sortColumn, dir: sortDirection ?? "asc" } : undefined) : ownSort),
    [controlled, sortColumn, sortDirection, ownSort],
  );
  const onSort = useCallback((column: string) => {
    const dir = sort?.column === column ? (sort.dir === "asc" ? "desc" : "asc") : "asc";
    if (controlled) onSortChange(column, dir);
    else setOwnSort({ column, dir });
  }, [sort, controlled, onSortChange]);
  // Back to the table's own order, from the line a phone shows over rows sorted by a column it doesn't show.
  const initialSort = firstSort(defaultSort, columns);
  const ownOrder = controlled || (ownSort?.column === initialSort?.column && ownSort?.dir === initialSort?.dir);
  const clearSort = useCallback(() => setOwnSort(firstSort(defaultSort, columns)), [defaultSort, columns]);

  // Columns: those the user hid stay hidden (saved per tableId).
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => {
    const saved = tableId ? load<string[]>(`kg-hidden-${tableId}`) : undefined;
    return new Set(saved ?? columns.filter((c) => c.defaultVisible === false).map((c) => c.key));
  });
  // Tables used to save the visible columns and dragged widths; columns now size themselves.
  useEffect(() => {
    if (!tableId) return;
    appStorage.removeItem(`kg-vis-${tableId}`);
    appStorage.removeItem(`kg-col-widths-${tableId}`);
  }, [tableId]);
  const toggleColumn = useCallback((key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      if (tableId) save(`kg-hidden-${tableId}`, [...next]);
      return next;
    });
  }, [tableId]);
  const visible = useMemo(() => {
    const shown = columns.filter((c) => !hidden.has(c.key));
    return shown.length ? shown : columns.slice(0, 1);
  }, [columns, hidden]);

  const [ownQuery, setOwnQuery] = useState("");
  const query = filter ?? ownQuery;
  const setQuery = onFilterChange ?? setOwnQuery;
  const deferred = useDeferredValue(query);
  const textFor = useCallback((c: TableColumn<T>, row: T) => (c.searchValue ? c.searchValue(row) : textOf(c.render(row))), []);
  const filtered = useMemo(() => {
    const terms = deferred.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return data;
    return data.filter((row) => {
      const text = columns.map((c) => textFor(c, row)).join("\n").toLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }, [data, deferred, columns, textFor]);
  const rows = useMemo(() => {
    if (controlled || !sort) return filtered;
    const col = columns.find((c) => c.key === sort.column);
    if (!col) return filtered;
    const value = (row: T) => (col.sortValue ? col.sortValue(row) : textOf(col.render(row)));
    const sign = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      return sign * (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true }));
    });
  }, [filtered, controlled, sort, columns]);

  // Selection, with shift-click ranges.
  const lastToggled = useRef<string | undefined>(undefined);
  const onToggle = useCallback((row: T, range: boolean) => {
    if (!selected || !onSelectedChange) return;
    const key = rowKey(row);
    const next = new Set(selected);
    const anchor = lastToggled.current;
    if (range && anchor) {
      const keys = rows.map(rowKey);
      const [a, b] = [keys.indexOf(anchor), keys.indexOf(key)].sort((x, y) => x - y);
      if (a! >= 0) for (const k of keys.slice(a, b! + 1)) next.add(k);
    } else if (next.has(key)) next.delete(key);
    else next.add(key);
    lastToggled.current = key;
    onSelectedChange(next);
  }, [selected, onSelectedChange, rows, rowKey]);
  const onToggleAll = useCallback(() => {
    if (!selected || !onSelectedChange) return;
    const keys = rows.map(rowKey);
    onSelectedChange(keys.length > 0 && keys.every((k) => selected.has(k)) ? new Set() : new Set(keys));
  }, [selected, onSelectedChange, rows, rowKey]);

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const expand = useCallback((key: string, open?: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      const want = open ?? !prev.has(key);
      if (want) next.add(key); else next.delete(key);
      return next;
    });
  }, []);

  const [focusedKey, setFocusedKey] = useState<string>();
  // What the filter's Enter reads a moment later, once the rows follow the filter.
  const latest = useLatest({ rows, focusedKey, deferred, query });
  // Enter does what a plain click does.
  const open = useCallback((row: T) => {
    if (onRowClick) return onRowClick(row);
    const href = rowHref?.(row);
    if (href) void navigate(href);
  }, [rowHref, onRowClick, navigate]);
  useListKeyboard({
    rows,
    rowKey,
    focusedKey,
    setFocusedKey,
    open: rowHref || onRowClick ? open : undefined,
    toggle: selectable ? (row, range) => onToggle(row, !!range) : undefined,
    expand: renderExpandedRow ? (row, want) => { if (!canExpand || canExpand(row)) expand(rowKey(row), want); } : undefined,
    clear: () => {
      if (query) setQuery("");
      else if (selected?.size && onSelectedChange) onSelectedChange(new Set());
      else setFocusedKey(undefined);
    },
    extra: (e, row) => {
      if (extraKeys?.(e, row)) return true;
      // Shift+F10 and the menu key: the row's buttons (these rows have no menu).
      if (row && rowActions && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
        const first = rootRef.current?.querySelector<HTMLElement>("[role=row][data-focused] .kg-list-actions :is(a[href], button:not([disabled]))");
        if (!first) return false;
        e.preventDefault();
        suppressNativeMenu();
        first.focus();
        return true;
      }
      return false;
    },
    root: rootRef,
  });

  // A phone shows the primary column (else the first), given the room, and the ones marked for phones.
  const shownColumns = useMemo(() => {
    if (!compact) return visible;
    const first = visible.find((c) => c.primary) ?? visible[0];
    return first ? [first, ...visible.filter((c) => c !== first && c.mobile)] : [];
  }, [compact, visible]);
  const first = useMemo(() => shownColumns.find((c) => c.primary) ?? shownColumns[0], [shownColumns]);
  const listColumns = useMemo<DataColumn<T>[]>(() => shownColumns.map((c, i) => ({
    id: c.key,
    header: c.label,
    headerTitle: c.headerTitle,
    width: compact && i === 0 ? "minmax(0, 1fr)" : compact ? "6.5rem" : trackFor(c),
    align: c.align === "right" || c.numeric ? "end" : c.align === "center" ? "center" : "start",
    numeric: c.numeric,
    sortable: c.sortable !== false,
    wrap: c.wrap,
    priority: c.priority ?? (c === first ? 1 : c.mobile ? 2 : 3),
    render: c.render,
  })), [shownColumns, compact, first]);
  // Columns the table had no room for: still in the Columns menu, marked.
  const [noRoom, setNoRoom] = useState<readonly string[]>([]);

  const exportRows = useCallback((format: "csv" | "json") => {
    const name = fileName(exportName ?? tableId ?? "export", format);
    try {
      if (format === "csv") {
        downloadCsv(name, visible.map((c) => c.label), rows.map((r) => visible.map((c) => textFor(c, r))));
      } else {
        download(name, "application/json;charset=utf-8", JSON.stringify(rows.map((r) => Object.fromEntries(visible.map((c) => [c.label, textFor(c, r)]))), null, 2));
      }
    } catch (err) {
      kubeToast.error(t("dataList.exportFailed", { error: err instanceof Error ? err.message : t("common.unknown") }));
    }
  }, [visible, rows, textFor, exportName, tableId]);

  const statusCounts = useMemo(() => {
    if (!statusAccessor) return [];
    const counts = new Map<string, number>();
    for (const r of rows) {
      const s = statusAccessor(r);
      if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    const name = statusLabel ?? humanStatus;
    return [...counts.entries()].map(([s, n]) => [name(s), n] as const);
  }, [rows, statusAccessor, statusLabel]);

  const selectedKeys = useMemo(() => {
    if (!selected) return new Set<string>();
    const present = new Set(rows.map(rowKey));
    return new Set([...selected].filter((k) => present.has(k)));
  }, [selected, rows, rowKey]);

  // Rows yet to load, or none to show because they failed: there is no count to give.
  const loadingRows = !!isLoading && data.length === 0 && !error;
  const countKnown = !loadingRows && !(error && data.length === 0);
  const empty = data.length === 0 && !(filter && onFilterChange) ? (
    <ListMessage title={emptyMessage ?? t("dataList.empty")} />
  ) : (
    <ListMessage title={t("dataList.noMatch", { query })} action={<Button size="sm" onClick={() => setQuery("")}>{t("dataList.clearFilter")}</Button>} />
  );

  const hints = [t("dataList.hints.move"), (rowHref || onRowClick) && t("dataList.hints.open"), renderExpandedRow && t("dataList.hints.expand"), ...(keyHints ?? []), selectable && t("dataList.hints.select"), showFilter && t("dataList.hints.filter")].filter(Boolean).join(" · ");

  return (
    <div ref={rootRef} className={cn("flex min-h-[18rem] flex-1 flex-col gap-3", className)}>
      {(showFilter || toolbar || !compact) && (
        <div className="flex flex-wrap items-center gap-2">
          {showFilter && (
            <FilterInput
              inputRef={filterRef}
              value={query}
              onChange={setQuery}
              placeholder={filterPlaceholder ?? t("dataList.filterPlaceholder")}
              label={filterPlaceholder ?? t("dataList.filterPlaceholder")}
              onLeave={() => seekFirstMatch({ root: () => rootRef.current, rows: () => latest.current.rows, rowKey, focusedKey: () => latest.current.focusedKey, setFocusedKey, ready: () => latest.current.deferred === latest.current.query })}
            />
          )}
          {toolbar}
          {!compact && (
            <div className="ml-auto flex items-center gap-1">
              <ColumnPicker
                columns={columns.filter((c) => c.hideable !== false).map((c) => ({ id: c.key, label: c.label, shown: !hidden.has(c.key), note: noRoom.includes(c.key) ? t("dataList.noRoom") : undefined }))}
                onToggle={toggleColumn}
              />
              <DropdownMenu
                align="end"
                portal
                items={[
                  { label: t("dataList.exportCsv"), onClick: () => exportRows("csv") },
                  { label: t("dataList.exportJson"), onClick: () => exportRows("json") },
                ]}
                trigger={
                  <button type="button" className="kg-btn-ghost min-h-7 gap-1.5 px-2.5 py-0 text-xs" disabled={rows.length === 0}>
                    <Download className="size-4" aria-hidden />
                    {t("dataList.export")}
                  </button>
                }
              />
            </div>
          )}
        </div>
      )}

      {selectable && selectedKeys.size > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-border bg-surface-secondary px-3 py-1.5 text-sm" role="toolbar" aria-label={t("dataList.selection")}>
          <span className="text-content">{t("dataList.selected", { count: selectedKeys.size })}</span>
          {bulkActions?.map((a) => (
            <Button key={a.label} size="xs" variant={a.variant === "danger" ? "danger" : undefined} iconLeft={a.icon ? <a.icon className="size-3.5" /> : undefined} onClick={() => a.onClick(new Set(selectedKeys))}>
              {a.label}
            </Button>
          ))}
          <button type="button" className="ml-auto text-xs text-content-secondary hover:text-content" onClick={() => onSelectedChange?.(new Set())}>{t("dataList.clearSelection")}</button>
        </div>
      )}

      <DataList
        rows={rows}
        rowKey={rowKey}
        columns={listColumns}
        label={label ?? filterPlaceholder ?? t("dataList.table")}
        sort={sort}
        onSort={onSort}
        sortLabel={columns.find((c) => c.key === sort?.column)?.label}
        onClearSort={ownOrder ? undefined : clearSort}
        filterKey={filterKey === undefined ? deferred : `${deferred}\n${filterKey}`}
        selection={selectable && selected ? { selected: selectedKeys, onToggle, onToggleAll, label: (r) => t("dataList.select", { name: rowKey(r) }) } : undefined}
        focusedKey={focusedKey}
        onFocus={setFocusedKey}
        rowHref={rowHref}
        onOpen={onRowClick}
        tone={rowTone}
        actions={rowActions}
        expansion={renderExpandedRow ? { expanded, onToggle: (k) => expand(k), render: renderExpandedRow, can: canExpand } : undefined}
        empty={empty}
        loading={loadingRows}
        error={error ? { error, onRetry, updatedAt } : undefined}
        what={label}
        onHiddenColumns={setNoRoom}
        compact={compact}
        className="max-h-[max(18rem,calc(100dvh-14rem))]"
      />

      {countKnown && (
        <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-content-tertiary">
          <ListCount shown={rows.length} total={data.length} />
          {statusCounts.map(([s, n]) => <span key={s} className="tabular-nums">{t("dataList.statusCount", { status: s, count: n })}</span>)}
          <span className="ml-auto hidden md:inline">{hints}</span>
        </footer>
      )}
    </div>
  );
}

/** A generic memo keeps the table's type parameter. */
export const DataTable = memo(DataTableBase) as typeof DataTableBase;
