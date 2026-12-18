// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The map as an indented list (lib/map/tree): the same objects and chains,
 * for the keyboard and screen readers. It follows the ARIA tree pattern:
 * Up and Down move, Right opens or goes in, Left closes or goes out, Home
 * and End jump, Enter opens the object.
 */
import { ChevronRight } from "lucide-react";
import { type ElementType, type KeyboardEvent, memo, useEffect, useMemo, useRef, useState } from "react";

import { t } from "@/i18n";
import { TONE_TEXT } from "@/kinds/status";
import { hasProblem } from "@/lib/map/chains";
import type { TreeItem, TreeLane } from "@/lib/map/tree";
import type { MapNode } from "@/lib/map/types";
import { cn } from "@/lib/utils";

import { factText, kindLabel, reasonText, relationText } from "./nodeText";

interface Row {
  key: string;
  level: number;
  parent?: string;
  posinset: number;
  setsize: number;
  expandable: boolean;
  expanded: boolean;
  lane?: TreeLane;
  item?: TreeItem;
}

function flatten(lanes: TreeLane[], collapsed: ReadonlySet<string>, boxes: boolean): Row[] {
  const rows: Row[] = [];
  const walk = (items: TreeItem[], level: number, parent?: string) => {
    items.forEach((item, i) => {
      const expandable = item.children.length > 0;
      const expanded = expandable && !collapsed.has(item.key);
      rows.push({ key: item.key, level, parent, posinset: i + 1, setsize: items.length, expandable, expanded, item });
      if (expanded) walk(item.children, level + 1, item.key);
    });
  };
  lanes.forEach((lane, i) => {
    if (!boxes) {
      walk(lane.items, 1);
      return;
    }
    const key = `lane:${lane.id}`;
    const expanded = !collapsed.has(key);
    rows.push({ key, level: 1, posinset: i + 1, setsize: lanes.length, expandable: lane.items.length > 0, expanded, lane });
    if (expanded) walk(lane.items, 2, key);
  });
  return rows;
}

export const MapTree = memo(function MapTree({ lanes, byId, active, focusSignal, boxes, ungrouped, label, iconFor, onActive, onOpen }: {
  lanes: TreeLane[];
  byId: ReadonlyMap<string, MapNode>;
  /** The picked object; the list moves to it when focusSignal changes. */
  active?: string;
  focusSignal: number;
  boxes: boolean;
  ungrouped: string;
  label: string;
  iconFor: (n: MapNode) => ElementType;
  /** The keyboard moved to an object. */
  onActive: (id: string) => void;
  /** Enter or a click on an object. */
  onOpen: (id: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const rows = useMemo(() => flatten(lanes, collapsed, boxes), [lanes, collapsed, boxes]);
  const [cursor, setCursor] = useState<string>();
  const listRef = useRef<HTMLUListElement>(null);
  const rowOf = (id: string | undefined) => (id ? rows.find((r) => r.item !== undefined && r.item.id === id && !r.item.repeat) ?? rows.find((r) => r.item?.id === id) : undefined);
  const current = rows.find((r) => r.key === cursor) ?? rowOf(active) ?? rows[0];

  // A search or the map picked something: move to its first row.
  const [signal, setSignal] = useState(focusSignal);
  if (signal !== focusSignal) {
    setSignal(focusSignal);
    const row = rowOf(active);
    if (row) setCursor(row.key);
  }
  useEffect(() => {
    if (signal > 0 && cursor) listRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(cursor)}"]`)?.focus();
  }, [signal, cursor]);

  const focusRow = (row: Row | undefined) => {
    if (!row) return;
    setCursor(row.key);
    if (row.item) onActive(row.item.id);
    listRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(row.key)}"]`)?.focus();
  };
  const toggle = (row: Row, open?: boolean) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (open ?? !row.expanded) next.delete(row.key);
      else next.add(row.key);
      return next;
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (!current || e.altKey || e.ctrlKey || e.metaKey) return;
    const i = rows.indexOf(current);
    switch (e.key) {
      case "ArrowDown": focusRow(rows[i + 1]); break;
      case "ArrowUp": focusRow(rows[i - 1]); break;
      case "Home": focusRow(rows[0]); break;
      case "End": focusRow(rows[rows.length - 1]); break;
      case "ArrowRight":
        if (current.expandable && !current.expanded) toggle(current, true);
        else if (current.expanded) focusRow(rows[i + 1]);
        break;
      case "ArrowLeft":
        if (current.expanded) toggle(current, false);
        else focusRow(rows.find((r) => r.key === current.parent));
        break;
      case "Enter":
      case " ":
        if (current.item?.repeat) {
          // Listed in full elsewhere: go there.
          focusRow(rowOf(current.item.id));
        } else if (current.item) onOpen(current.item.id);
        else toggle(current);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <ul
      ref={listRef}
      role="tree"
      aria-label={label}
      className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-surface py-1"
      onKeyDown={onKeyDown}
    >
      {rows.map((row) => {
        const n = row.item ? byId.get(row.item.id) : undefined;
        const focused = row === current;
        const indent = { paddingLeft: `${(row.level - 1) * 1.25 + 0.5}rem` };
        const chevron = row.expandable ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden
            onClick={(e) => {
              e.stopPropagation();
              toggle(row);
            }}
            className="flex size-5 shrink-0 items-center justify-center rounded text-content-tertiary hover:text-content"
          >
            <ChevronRight className={cn("size-3.5 transition-transform", row.expanded && "rotate-90")} />
          </button>
        ) : <span className="size-5 shrink-0" aria-hidden />;
        if (row.lane) {
          const lane = row.lane;
          return (
            // The tree takes the keys for every item (see onKeyDown above).
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events
            <li
              key={row.key}
              role="treeitem"
              aria-level={row.level}
              aria-posinset={row.posinset}
              aria-setsize={row.setsize}
              aria-expanded={row.expandable ? row.expanded : undefined}
              aria-selected={false}
              tabIndex={focused ? 0 : -1}
              data-row={row.key}
              onClick={() => {
                setCursor(row.key);
                toggle(row);
              }}
              className="kg-list-row flex min-h-9 cursor-pointer items-center gap-1.5 border-b border-border/60 pr-3 focus-visible:outline-offset-[-2px]"
              style={indent}
            >
              {chevron}
              <span className="kg-section-title truncate">{lane.group?.label ?? ungrouped}</span>
              <span className="shrink-0 text-xs text-content-tertiary">
                {t("map.lane.count", { count: lane.count })}
                {lane.problems > 0 && <span className="text-status-error">{` · ${t("map.lane.problems", { count: lane.problems })}`}</span>}
              </span>
            </li>
          );
        }
        if (!n || !row.item) return null;
        const Icon = iconFor(n);
        const problem = hasProblem(n);
        const tone = n.problem?.summary.tone ?? n.summary.tone;
        const status = problem ? reasonText(n) : n.missing ? t("map.reason.notFound") : factText(n, false);
        return (
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the tree takes the keys for every item
          <li
            key={row.key}
            role="treeitem"
            aria-level={row.level}
            aria-posinset={row.posinset}
            aria-setsize={row.setsize}
            aria-expanded={row.expandable ? row.expanded : undefined}
            aria-selected={active === n.id}
            tabIndex={focused ? 0 : -1}
            data-row={row.key}
            onClick={() => {
              setCursor(row.key);
              onActive(n.id);
              if (!row.item?.repeat) onOpen(n.id);
            }}
            className={cn(
              "kg-list-row kg-text-body flex min-h-8 cursor-pointer items-center gap-1.5 pr-3 focus-visible:outline-offset-[-2px]",
              active === n.id && "bg-accent-subtle",
            )}
            style={indent}
          >
            {chevron}
            {row.item.relation && <span className="hidden shrink-0 text-xs text-content-tertiary sm:inline">{relationText(row.item.relation)}</span>}
            <Icon className="size-3.5 shrink-0 text-content-tertiary" aria-hidden />
            <span className={cn("min-w-0 truncate font-mono", n.missing ? "text-content-secondary line-through" : "text-content")}>{n.name}</span>
            <span className="shrink-0 text-xs text-content-tertiary">{kindLabel(n.kind)}</span>
            {row.item.repeat ? (
              <span className="ml-auto shrink-0 text-xs text-content-tertiary">{t(`map.repeat.${row.item.repeat}`)}</span>
            ) : (
              <span className={cn("ml-auto min-w-0 shrink truncate text-right text-xs", problem ? TONE_TEXT[tone] : "text-content-tertiary")} title={n.problem?.summary.message}>
                {status}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
});
