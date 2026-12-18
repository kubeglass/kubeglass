// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The one list KubeGlass draws: every kind's objects, and every table of
 * releases, changes, findings or alerts. A grid with a header that stays put
 * while the body scrolls, rows that open like links, row actions in a last
 * column of their own, optional checkboxes and panels that open under a row.
 * Only the rows on screen are rendered, so tens of thousands of rows scroll
 * smoothly.
 *
 * For the keyboard it is the ARIA grid pattern: one Tab stop, the row with
 * the cursor (or the first row); the list's keys move the cursor and the
 * focus together (useListKeyboard); left and right go through a row's
 * links and buttons. A cell that cuts its text short has the whole text as
 * the pointer's tooltip and in a bubble while the keyboard is on it.
 *
 * The cursor is the keys' place, as in k9s: the keys, a click, Tab and a
 * right-click move it, the pointer passing over a row doesn't. Objects that
 * come or go above the rows on screen don't move those rows (KeepPlace).
 */
import "./data-list.css";

import { defaultRangeExtractor, type Range as VirtualRange, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, ChevronRight } from "lucide-react";
import { Component, type FocusEvent, type KeyboardEvent, memo, type MouseEvent, type ReactNode, type RefObject, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link, NavigationType, useLocation, useNavigationType } from "react-router";

import { Tooltip } from "@/components/ui/Tooltip";
import { placeTooltip, type TooltipPlace } from "@/components/ui/tooltipPlace";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { TONE_DOT } from "@/kinds/status";
import type { Tone } from "@/kinds/types";
import { titleIfCut } from "@/lib/cut-title";
import { restoreScroll } from "@/lib/scroll-restore";
import { cn } from "@/lib/utils";

import { firstRowInView } from "./firstRowInView";
import { ListPlaces, rememberPlace } from "./listPlaces";
import { type ListError, ListErrorPanel, SkeletonRows, SortNotice, StaleNotice } from "./states";

export interface DataColumn<T> {
  id: string;
  header: string;
  /** A tooltip on the header, for a header too short to say it all. */
  headerTitle?: string;
  /** A grid track: "minmax(10rem, 2fr)" for text that needs room, "5rem" for a number. */
  width: string;
  align?: "start" | "center" | "end";
  sortable?: boolean;
  /** Let the cell's text wrap; rows are one line otherwise. */
  wrap?: boolean;
  /** A number (CPU, memory, a count, an age): right-aligned, in figures of one width. */
  numeric?: boolean;
  /**
   * Which columns make way when the list is narrower than their tracks'
   * minimums: 5 goes first, then 4, and so on; 1, the default, always shows.
   * Of one priority, the rightmost goes first.
   */
  priority?: ColumnPriority;
  render: (row: T) => ReactNode;
}

export type ColumnPriority = 1 | 2 | 3 | 4 | 5;

export type SortDir = "asc" | "desc";

export interface SortState {
  column: string;
  dir: SortDir;
}

export interface DataListSelection<T> {
  selected: ReadonlySet<string>;
  onToggle: (row: T, range: boolean) => void;
  onToggleAll: () => void;
  /** The checkbox's name for a screen reader, e.g. "Select web-1". */
  label: (row: T) => string;
}

export interface DataListExpansion<T> {
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  render: (row: T) => ReactNode;
  /** Rows without anything to show have no toggle. */
  can?: (row: T) => boolean;
}

/**
 * Rows put together under a heading each, such as each cluster's in a list
 * of several. The rows must come in their groups' order.
 */
export interface DataListGroups<T> {
  key: (row: T) => string;
  /** The heading over a group: its name, and what to say about it. */
  heading: (key: string, rows: number) => ReactNode;
}

export interface DataListProps<T> {
  rows: readonly T[];
  rowKey: (row: T) => string;
  columns: DataColumn<T>[];
  /** The list's name for a screen reader. */
  label: string;
  sort?: SortState;
  onSort?: (column: string) => void;
  /**
   * The sorted column's name, for a sort by a column the list may not show
   * (a phone's list shows few; the user may have turned it off): the list
   * then says over its rows what they are sorted by.
   */
  sortLabel?: string;
  /** Back to the list's own order, from there; without it, there is nothing to clear. */
  onClearSort?: () => void;
  /**
   * What the rows are filtered by: the filter's text, and anything else that
   * picks them. When it changes, the list shows the cursor's row if the
   * filter left it, and starts at its top otherwise, where the first
   * matches are.
   */
  filterKey?: string;
  selection?: DataListSelection<T>;
  focusedKey?: string;
  onFocus?: (key: string) => void;
  /**
   * Where the row goes when it is clicked anywhere but its controls. The
   * link under the cells is for the pointer; put a link to the same place in
   * a cell (the name) for the keyboard and screen readers.
   */
  rowHref?: (row: T) => string | undefined;
  /**
   * What opening the row does, for rows that aren't links. For a row that
   * is, what a plain click does instead of following the link, such as
   * opening the row beside the list; a click with a modifier still
   * follows it.
   */
  onOpen?: (row: T) => void;
  /** Rows that need attention get a stripe in their tone. */
  tone?: (row: T) => Tone | undefined;
  /**
   * The row's buttons, in a last column of their own that shows them while
   * the pointer, the cursor or the focus is on the row; narrow, the list is
   * under 900 px wide and has room for its menu only.
   */
  actions?: (row: T, narrow: boolean) => ReactNode;
  /** That column's track, wide or narrow; 2.5rem (one button) by default. */
  actionsWidth?: (narrow: boolean) => string;
  expansion?: DataListExpansion<T>;
  /** A row's height before the browser measures it. */
  estimateSize?: (row: T) => number;
  /** Rendered in place of rows when the server answered with none. */
  empty?: ReactNode;
  /** No rows yet: skeleton rows stand in for them. */
  loading?: boolean;
  /** The rows couldn't be loaded, or the ones shown couldn't be refreshed. */
  error?: ListError;
  /** What the rows are, for the error messages: "Pods" gives "Couldn't load Pods". */
  what?: string;
  /** The ids of the columns left out for lack of room, each time they change. */
  onHiddenColumns?: (ids: string[]) => void;
  /** No checkboxes or row actions: a phone's width. */
  compact?: boolean;
  groups?: DataListGroups<T>;
  className?: string;
}

/** A group's heading, or a row (its index in rows). */
type Item = { type: "group"; key: string; rows: number } | { type: "row"; index: number };

/** The rows with a heading before each group's first, and where each row is among them. */
function itemsOf<T>(rows: readonly T[], groups: DataListGroups<T> | undefined): { items: Item[]; at: number[] } {
  const items: Item[] = [];
  const at: number[] = [];
  let heading: Extract<Item, { type: "group" }> | undefined;
  rows.forEach((row, index) => {
    const key = groups?.key(row);
    if (groups && key !== heading?.key) {
      heading = { type: "group", key: key ?? "", rows: 0 };
      items.push(heading);
    }
    if (heading) heading.rows++;
    at.push(items.length);
    items.push({ type: "row", index });
  });
  return { items, at };
}

const ROW = 36;
const GROUP = 32;
/** The header row's height until it is measured. */
const HEADER = 33;
/** Up to this many rows are all in the page; past it only those on screen are. */
const VIRTUAL_AFTER = 150;
/** The checkbox and expand toggle tracks. */
const CHECK_TRACK = "2.25rem";
const TOGGLE_TRACK = "2rem";
/** The row actions' track: one button. */
const ACTIONS_TRACK = "2.5rem";
/** Under this width (px) a list's rows show only their menu button. */
const NARROW_ACTIONS = 900;

/** A grid track's narrowest width in px: "minmax(14rem, 2fr)" is 14rem, "4.5rem" is 4.5rem, "1fr" is 0. */
export function trackMin(track: string, rem = 16): number {
  const m = /^\s*(?:minmax\(\s*)?([\d.]+)(rem|px)?/.exec(track);
  if (!m) return 0;
  const n = Number(m[1]);
  return m[2] === "rem" ? n * rem : n;
}

/**
 * The columns that fit `width` px next to `fixed` px of other tracks. Columns
 * go by priority, 5 first, the rightmost of a priority before the others,
 * until the rest fit; priority 1 always stays, and so does `keep`, the
 * column the list is sorted by, in place of the next ones to go (k9s shows
 * the column it sorts by). A width of 0 (not measured yet, or in tests)
 * keeps them all.
 */
export function fitColumns<C extends { id?: string; width: string; priority?: ColumnPriority }>(columns: readonly C[], width: number, fixed = 0, rem = 16, keep?: string): C[] {
  if (width <= 0) return [...columns];
  let total = fixed + columns.reduce((n, c) => n + trackMin(c.width, rem), 0);
  if (total <= width) return [...columns];
  const out = [...columns];
  const priority = (c: C) => (keep !== undefined && c.id === keep ? 1 : c.priority ?? 1);
  while (total > width) {
    let drop = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      const p = priority(out[i]!);
      if (p > 1 && (drop < 0 || p > priority(out[drop]!))) drop = i;
    }
    if (drop < 0) break;
    total -= trackMin(out[drop]!.width, rem);
    out.splice(drop, 1);
  }
  return out;
}

/** A track whose narrowest width can grow: "4.5rem", "72px" or "minmax(9rem, 1fr)". */
const GROWABLE = /^\s*(minmax\(\s*)?([\d.]+)(rem|px)(\s*,.*\))?\s*$/;

/**
 * The tracks, with the narrowest width of those whose header needs more
 * (`need`, px by column id) raised to that, as far as `width` px leaves room:
 * the columns short by the least first. A header's words are then whole
 * wherever the list has room for them; the others keep a tooltip.
 */
export function widenTracks(columns: readonly { id: string; width: string }[], need: Readonly<Record<string, number>>, width: number, fixed = 0, rem = 16): string[] {
  const tracks = columns.map((c) => c.width);
  if (width <= 0) return tracks;
  let spare = width - fixed - columns.reduce((n, c) => n + trackMin(c.width, rem), 0);
  const short = columns
    .map((c, i) => ({ i, need: need[c.id] ?? 0, by: (need[c.id] ?? 0) - trackMin(c.width, rem) }))
    .filter((s) => s.by > 0.5 && GROWABLE.test(tracks[s.i]!))
    .sort((a, b) => a.by - b.by);
  for (const s of short) {
    if (s.by > spare) break;
    spare -= s.by;
    const px = `${Math.ceil(s.need)}px`;
    tracks[s.i] = tracks[s.i]!.replace(GROWABLE, (_, minmax?: string, _n?: string, _unit?: string, max?: string) => (minmax ? `minmax(${px}${max}` : px));
  }
  return tracks;
}

/** Room a header takes besides its words: the cell's padding, and a sortable header's arrow. */
const HEADER_PADDING = 16;
const SORT_ARROW = 16;

interface HeaderFit {
  key: string;
  /** px each header needs to show its words whole, by column id. */
  need: Record<string, number>;
  /** The columns whose header is cut short as laid out. */
  cut: ReadonlySet<string>;
}

const NO_FIT: HeaderFit = { key: "", need: {}, cut: new Set() };

/**
 * Measures the header row's words: the element holding a header's words has
 * data-header (the column's id), and data-sortable when an arrow can join
 * them. Measured again when a header changes size, the fonts arrive or
 * `headers` (the columns shown) changes.
 */
function useHeaderFit(headerRef: RefObject<HTMLElement | null>, headers: string): HeaderFit {
  const [fit, setFit] = useState(NO_FIT);
  useLayoutEffect(() => {
    const row = headerRef.current;
    if (!row) return;
    const measure = () => {
      const need: Record<string, number> = {};
      const cut: string[] = [];
      for (const el of row.querySelectorAll<HTMLElement>("[data-header]")) {
        const range = document.createRange();
        range.selectNodeContents(el);
        // The words' own width, past the ellipsis that cuts them.
        const words = range.getBoundingClientRect?.().width ?? 0;
        if (!words) continue;
        const id = el.dataset.header ?? "";
        need[id] = words + HEADER_PADDING + (el.dataset.sortable !== undefined ? SORT_ARROW : 0);
        if (el.getBoundingClientRect().width + 0.01 < words) cut.push(id);
      }
      const key = JSON.stringify([need, cut]);
      setFit((prev) => (prev.key === key ? prev : { key, need, cut: new Set(cut) }));
    };
    measure();
    let live = true;
    void document.fonts?.ready.then(() => { if (live) measure(); });
    if (typeof ResizeObserver === "undefined") return () => { live = false; };
    const ro = new ResizeObserver(measure);
    row.querySelectorAll("[data-header]").forEach((el) => ro.observe(el));
    return () => { live = false; ro.disconnect(); };
  }, [headerRef, headers]);
  return fit;
}

/**
 * A header's tooltip: its headerTitle, led by the header's own words when
 * they are cut short; for a header without one, its words while they are cut.
 */
function headerTip(c: { id: string; header: string; headerTitle?: string }, cut: ReadonlySet<string>): { content: string; disabled?: boolean; describes?: boolean } {
  const isCut = cut.has(c.id);
  if (!c.headerTitle) return { content: c.header, disabled: !isCut, describes: false };
  return { content: isCut && !c.headerTitle.startsWith(c.header) ? `${c.header}\n${c.headerTitle}` : c.headerTitle };
}

/** The root font size in px, which rem tracks scale with (Settings › Text size). */
function rootRem(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/** The element's inner width, kept current; 0 until it is measured. */
function useInnerWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

/** The controls in a row that the arrow keys move between: its checkbox, links and buttons, not the link under the cells. */
const ROW_CONTROLS = "input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]:not([data-row-link-under]), [tabindex]";

/** A row's controls, in the order they show; not those of the panel open under it, which Tab reaches. */
export function rowControls(row: Element): HTMLElement[] {
  return [...row.querySelectorAll<HTMLElement>(ROW_CONTROLS)].filter((el) => el.getClientRects().length > 0 && !el.closest("[aria-hidden=true], [inert], [data-row-panel]"));
}

/**
 * Takes the controls in the rows out of the Tab order, so the list is one
 * Tab stop: the row with the cursor. The cells are anyone's, so this is
 * done on the DOM, again as rows and their cells come and go. A panel open
 * under a row keeps its controls: Tab goes from the row into it.
 */
function useRowsOutOfTabOrder(group: RefObject<HTMLElement | null>, hasRows: boolean) {
  useLayoutEffect(() => {
    const el = group.current;
    if (!el) return;
    // The rows themselves are the Tab stops (their tabIndex is the list's).
    const out = (c: Element) => {
      if (c.getAttribute("role") !== "row" && c.getAttribute("tabindex") !== "-1" && !c.closest("[data-row-panel]")) c.setAttribute("tabindex", "-1");
    };
    const demote = (root: Element) => {
      if (root.matches(ROW_CONTROLS)) out(root);
      for (const c of root.querySelectorAll(ROW_CONTROLS)) out(c);
    };
    demote(el);
    if (typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) if (n instanceof Element) demote(n);
    });
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [group, hasRows]);
}

/** Whether el shows its text cut short: an ellipsis, or the start of a name cut in the middle. */
function isCut(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1;
}

/** A cut element's whole text: a middle-cut name's, a title, or what it says. */
function fullText(el: HTMLElement): string {
  const whole = el.closest<HTMLElement>("[data-full]");
  return (whole?.dataset.full ?? el.getAttribute("title") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** The whole text of what a cell cuts short, the part at x, y first; "" when it cuts nothing. */
export function cutTextIn(cell: HTMLElement, x?: number, y?: number): string {
  const cut = [cell, ...cell.querySelectorAll<HTMLElement>(".truncate, [data-full] > [data-mt-head]")].filter(isCut);
  if (cut.length === 0) return "";
  const at = x === undefined || y === undefined ? undefined : cut.reverse().find((el) => {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  });
  return fullText(at ?? cut[cut.length - 1]!);
}

/** The cell of a row at x, y in the window. */
function cellAt(row: HTMLElement, x: number, y: number): HTMLElement | undefined {
  return [...row.querySelectorAll<HTMLElement>(":scope > [role=gridcell]")].find((c) => {
    const r = c.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  });
}

/**
 * What the keyboard's focus shows of a row's cut cells: each one's header
 * and whole text, one per line; for a control in a row, its cell's.
 */
function focusTip(el: HTMLElement, headers: readonly string[]): string {
  const row = el.closest<HTMLElement>("[role=row]");
  if (!row) return "";
  const cells = [...row.querySelectorAll<HTMLElement>(":scope > [role=gridcell]")];
  if (el !== row) {
    const cell = el.closest<HTMLElement>("[role=gridcell]");
    return cell ? cutTextIn(cell) : "";
  }
  const lines = cells.flatMap((c) => {
    const text = cutTextIn(c);
    const header = headers[Number(c.dataset.col)];
    return text ? [header ? `${header}: ${text}` : text] : [];
  });
  return lines.join("\n");
}

/** Whether the focus on el came from the keyboard (:focus-visible), as tooltips go. */
function keyboardFocus(el: Element): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

/** Where the bubble with a cut cell's text goes: under the focused control's cell, or the focused row's. */
function tipPlace(el: HTMLElement, size = { width: 240, height: 24 }): TooltipPlace {
  const anchor = el.closest("[role=gridcell]") ?? el;
  const root = document.documentElement;
  return placeTooltip(anchor.getBoundingClientRect(), size, { top: 0, left: 0, right: root.clientWidth || window.innerWidth, bottom: root.clientHeight || window.innerHeight }, "bottom");
}

/**
 * Back (or Forward) to a list puts it where it was: its scroll position
 * and the cursor on the row it was on, the one opened. Below 1280 px an
 * object opens on its own page and the list goes away, and Back used to
 * start it again at its top. Kept per history entry, so two visits of
 * one list don't share a place. Returns the row the cursor went back to,
 * which the list doesn't scroll to: the scroll position has it in view.
 */
function useListPlace<T>(scrollRef: RefObject<HTMLDivElement | null>, label: string, rows: readonly T[], rowKey: (row: T) => string, focusedKey: string | undefined, onFocus: ((key: string) => void) | undefined) {
  const places = useContext(ListPlaces);
  const { key: entry } = useLocation();
  const navigation = useNavigationType();
  const placeKey = `${entry}\n${label}`;
  // Read before this visit's first save replaces it.
  const [saved] = useState(() => (navigation === NavigationType.Pop ? places?.get(placeKey) : undefined));
  const focused = useLatest(focusedKey);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !places) return;
    const save = () => rememberPlace(places, placeKey, { top: el.scrollTop, focused: focused.current });
    save();
    el.addEventListener("scroll", save, { passive: true });
    return () => el.removeEventListener("scroll", save);
  }, [scrollRef, places, placeKey, focused]);
  useEffect(() => {
    const place = places?.get(placeKey);
    if (place) place.focused = focusedKey;
  }, [places, placeKey, focusedKey]);

  const restoredFocus = useRef<string | undefined>(undefined);
  const done = useRef(false);
  const latest = useLatest({ rows, rowKey, onFocus });
  const hasRows = rows.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (!saved || done.current || !hasRows || !el) return;
    let stop: (() => void) | undefined;
    // On the next frame, so a remount in development's strict mode doesn't start it twice.
    const frame = requestAnimationFrame(() => {
      done.current = true;
      const { rows: now, rowKey: keyOf, onFocus: focus } = latest.current;
      if (saved.focused && focus && now.some((r) => keyOf(r) === saved.focused)) {
        restoredFocus.current = saved.focused;
        focus(saved.focused);
      }
      if (saved.top > 0) stop = restoreScroll(el, saved.top);
    });
    return () => {
      cancelAnimationFrame(frame);
      stop?.();
    };
  }, [scrollRef, saved, hasRows, latest]);
  return restoredFocus;
}

/** A row on screen: its key, and its top in px below the top of the list's scroller. */
interface Seen { key: string; top: number }

/** The scroller's top in the window, inside its border. */
function scrollerTop(el: HTMLElement): number {
  return el.getBoundingClientRect().top + el.clientTop;
}

/** The rows on screen, top first: those below the sticky header and above the scroller's bottom edge. */
function rowsOnScreen(el: HTMLElement, group: HTMLElement, keyAt: (index: number) => string | undefined): Seen[] {
  const top = scrollerTop(el);
  const under = el.querySelector(":scope > .kg-list-header")?.getBoundingClientRect().bottom ?? top;
  const bottom = top + el.clientHeight;
  const seen: Seen[] = [];
  for (const row of group.querySelectorAll<HTMLElement>(":scope > [role=row][data-index]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= under + 0.5) continue;
    if (box.top >= bottom) break;
    const key = keyAt(Number(row.dataset.index));
    if (key !== undefined) seen.push({ key, top: box.top - top });
  }
  return seen;
}

/**
 * How far most of the rows that were on screen moved: the shift that more
 * than half of those still in the list share. Objects that came or went
 * above the screen move them all alike; rows that moved on their own (a
 * re-sort by CPU, two pods that crash together) don't take the view with
 * them, and an object that came in among the rows moves the fewer of them.
 * Undefined when no shift has most of them.
 */
function rowsMoved(seen: readonly Seen[], index: ReadonlyMap<string, number>, topOf: (index: number) => number | undefined): number | undefined {
  const shifts: { by: number; rows: number }[] = [];
  let present = 0;
  for (const s of seen) {
    const i = index.get(s.key);
    const now = i === undefined ? undefined : topOf(i);
    if (now === undefined) continue;
    present++;
    const by = now - s.top;
    const same = shifts.find((x) => Math.abs(x.by - by) < 1);
    if (same) same.rows++;
    else shifts.push({ by, rows: 1 });
  }
  const most = shifts.reduce<{ by: number; rows: number } | undefined>((a, b) => (!a || b.rows > a.rows ? b : a), undefined);
  return most && most.rows * 2 > present ? most.by : undefined;
}

/** How long a touch scroll's fling goes on after its last scroll event, as far as the list can tell. */
const FLING_MS = 150;

interface KeepPlaceProps<T> {
  scroller: RefObject<HTMLDivElement | null>;
  group: RefObject<HTMLDivElement | null>;
  rows: readonly T[];
  rowKey: (row: T) => string;
  sort?: SortState;
  /** A long list's virtualizer, which has the place of rows not in the page; a short list's rows are all in it. */
  virtualizer?: Virtualizer<HTMLDivElement, Element>;
  /** Each row's place among the rows and group headings. */
  at: readonly number[];
  /** Where the virtualizer's first row starts: under the header. */
  margin: number;
}

/**
 * Keeps the rows on screen where they are while rows come or go above them,
 * as k9s keeps its place: before the rows change in the page it notes where
 * those on screen are, and after, it scrolls the list by as much as they
 * moved. Not at the list's top, where new rows show; not when the sort
 * changes; not while a touch scroll or its fling moves the list, which a
 * scroll from here would stop. A class for getSnapshotBeforeUpdate, which
 * reads the page before React changes it; hooks have no such moment.
 */
class KeepPlace<T> extends Component<KeepPlaceProps<T>> {
  private touching = false;
  private byTouch = false;
  private scrolledAt = -Infinity;
  /**
   * What the last scroll from here fell short by: the browser keeps whole
   * pixels and rows are 32.5 px tall, so each row that came and went would
   * leave the rows on screen a pixel higher.
   */
  private short = 0;
  private stop?: () => void;

  componentDidMount() {
    const el = this.props.scroller.current;
    if (!el) return;
    const touch = (e: Event) => {
      this.touching = e.type === "touchstart";
      this.byTouch = true;
    };
    const other = () => { this.byTouch = false; };
    const scroll = () => { this.scrolledAt = performance.now(); };
    const on: [string, EventListener][] = [["touchstart", touch], ["touchend", touch], ["touchcancel", touch], ["wheel", other], ["keydown", other], ["scroll", scroll]];
    for (const [type, fn] of on) el.addEventListener(type, fn, { passive: true });
    this.stop = () => { for (const [type, fn] of on) el.removeEventListener(type, fn); };
  }

  componentWillUnmount() {
    this.stop?.();
  }

  getSnapshotBeforeUpdate(prev: Readonly<KeepPlaceProps<T>>): Seen[] | null {
    const { scroller, group, rows, sort } = this.props;
    const el = scroller.current;
    const list = group.current;
    if (prev.rows === rows || prev.rows.length === 0 || !el || !list || el.scrollTop <= 0) return null;
    if (prev.sort?.column !== sort?.column || prev.sort?.dir !== sort?.dir) return null;
    if (this.byTouch && (this.touching || performance.now() - this.scrolledAt < FLING_MS)) return null;
    return rowsOnScreen(el, list, (i) => (i < prev.rows.length ? prev.rowKey(prev.rows[i]!) : undefined));
  }

  componentDidUpdate(_prev: Readonly<KeepPlaceProps<T>>, _state: unknown, seen: Seen[] | null) {
    const el = this.props.scroller.current;
    const list = this.props.group.current;
    if (!seen?.length || !el || !list) return;
    const { rows, rowKey, virtualizer, at, margin } = this.props;
    const index = new Map(rows.map((r, i) => [rowKey(r), i]));
    const top = scrollerTop(el);
    const groupTop = list.getBoundingClientRect().top - top;
    // Rows drawn in this commit were measured as they were (a row that came
    // in next to the screen), and the virtualizer has scrolled by what they
    // differ from its estimate: their places are worked out again with
    // those sizes, or the estimate would count on top of that.
    virtualizer?.getTotalSize();
    const topOf = (i: number) => {
      if (virtualizer) {
        const item = virtualizer.measurementsCache[at[i] ?? i];
        return item && groupTop + item.start - margin;
      }
      const row = list.querySelector(`:scope > [role=row][data-index="${i}"]`);
      return row ? row.getBoundingClientRect().top - top : undefined;
    };
    const by = rowsMoved(seen, index, topOf);
    if (by === undefined || Math.abs(by) < 0.5) return;
    const want = el.scrollTop + by + this.short;
    el.scrollTop = want;
    this.short = Math.max(-1, Math.min(1, want - el.scrollTop));
  }

  render() {
    return null;
  }
}

function DataListBase<T>(props: DataListProps<T>) {
  const { rows, rowKey, columns: allColumns, label, sort, onSort, sortLabel, onClearSort, filterKey, selection, focusedKey, onFocus, rowHref, onOpen, tone, actions, actionsWidth, expansion, estimateSize, empty, loading, error, what, onHiddenColumns, compact, groups, className } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const checkbox = !!selection && !compact;
  const toggle = !!expansion;
  const hasRows = rows.length > 0;

  // The columns that fit the list's own width, not the window's: beside a
  // pane or in a narrow panel the list drops its least needed columns
  // instead of scrolling sideways. The row actions have the last track,
  // narrower when the list is.
  const width = useInnerWidth(scrollRef);
  const narrow = width > 0 && width < NARROW_ACTIONS;
  const actionsTrack = actions && !compact ? actionsWidth?.(narrow) ?? ACTIONS_TRACK : undefined;
  const fixedTracks = [checkbox && CHECK_TRACK, toggle && TOGGLE_TRACK].filter((x): x is string => !!x);
  const endTracks = actionsTrack ? [actionsTrack] : [];
  const fixed = [...fixedTracks, ...endTracks].reduce((n, tr) => n + trackMin(tr, width ? rootRem() : 16), 0);
  const sortColumn = sort?.column;
  const columns = useMemo(() => (compact ? allColumns : fitColumns(allColumns, width, fixed, width ? rootRem() : 16, sortColumn)), [allColumns, width, fixed, compact, sortColumn]);
  // Sorted by a column the list doesn't show (a phone's few, or one turned off): a line over the rows says so.
  const sortedBy = sort && sortLabel && !columns.some((c) => c.id === sort.column) ? sortLabel : undefined;
  const hiddenIds = useMemo(() => allColumns.filter((c) => !columns.includes(c)).map((c) => c.id).join(" "), [allColumns, columns]);
  const lastHidden = useRef("");
  useEffect(() => {
    if (!onHiddenColumns || lastHidden.current === hiddenIds) return;
    lastHidden.current = hiddenIds;
    onHiddenColumns(hiddenIds ? hiddenIds.split(" ") : []);
  }, [hiddenIds, onHiddenColumns]);
  // Narrow tracks grow to their header's words where there is room.
  const fit = useHeaderFit(headerRef, columns.map((c) => `${c.id}:${c.header}`).join("\n"));
  const tracks = useMemo(() => widenTracks(columns, fit.need, width, fixed, width ? rootRem() : 16), [columns, fit.need, width, fixed]);
  const template = [...fixedTracks, ...tracks, ...endTracks].join(" ");

  // The row with the cursor, and its place among the rows and headings.
  const focusedIndex = useMemo(() => (focusedKey ? rows.findIndex((r) => rowKey(r) === focusedKey) : -1), [rows, focusedKey, rowKey]);
  // With no cursor, the first row on screen, as noted once a frame while the
  // list scrolls, when the rows change, and as Tab is pressed, before the
  // browser moves the focus: Tab goes there, as j's first move does
  // (useListKeyboard), not to the list's first row far above, and a Tab in
  // the frame after a flick doesn't scroll the list back.
  const noCursor = focusedIndex < 0;
  const [screenTop, setScreenTop] = useState<string>();
  useEffect(() => {
    const el = scrollRef.current;
    if (!noCursor || !el) return;
    const note = () => {
      const i = firstRowInView(el);
      setScreenTop(i !== undefined && i < rows.length ? rowKey(rows[i]!) : undefined);
    };
    note();
    let frame = 0;
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; note(); });
    };
    const onTab = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Tab" && !e.defaultPrevented) flushSync(note);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("keydown", onTab, true);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("scroll", onScroll);
      document.removeEventListener("keydown", onTab, true);
    };
  }, [noCursor, rows, rowKey]);
  const screenTopIndex = useMemo(() => (noCursor && screenTop !== undefined ? rows.findIndex((r) => rowKey(r) === screenTop) : -1), [noCursor, screenTop, rows, rowKey]);
  // The list's one Tab stop: the cursor's row, or the first on screen, or the first row.
  const tabStopIndex = noCursor ? Math.max(0, screenTopIndex) : focusedIndex;
  const tabStopKey = hasRows ? rowKey(rows[tabStopIndex]!) : undefined;

  // The sticky header sits above the rows in the scroller. Telling the
  // virtualizer keeps a row moved to with j/k out from under the header and
  // above the bottom edge (WCAG 2.4.11).
  const headerHeight = headerRef.current?.offsetHeight ?? HEADER;
  const { items, at } = useMemo(() => itemsOf(rows, groups), [rows, groups]);
  const virtual = rows.length > VIRTUAL_AFTER;
  const keyOf = (item: Item) => (item.type === "group" ? `group:${item.key}` : rowKey(rows[item.index]!));
  // The cursor's row, or the Tab stop without one, stays in the page while
  // it scrolls out of sight, so the focus stays on it and Tab comes back to it.
  const keptItem = hasRows ? at[tabStopIndex] ?? tabStopIndex : -1;
  const rangeExtractor = useCallback((range: VirtualRange) => {
    const shown = defaultRangeExtractor(range);
    return keptItem < 0 || shown.includes(keptItem) ? shown : [...shown, keptItem].sort((a, b) => a - b);
  }, [keptItem]);
  const virtualizer = useVirtualizer({
    count: virtual ? items.length : 0,
    getScrollElement: () => scrollRef.current,
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
    estimateSize: (i) => {
      const item = items[i]!;
      if (item.type === "group") return GROUP;
      return estimateSize ? estimateSize(rows[item.index]!) : ROW;
    },
    getItemKey: (i) => keyOf(items[i]!),
    // data-index stays the row's index in rows, which the row's handlers read.
    indexAttribute: "data-item",
    overscan: 12,
    rangeExtractor,
    // A size to start from until the browser measures the list (and in tests, where it can't).
    initialRect: { width: 1200, height: 800 },
  });

  const restoredFocus = useListPlace(scrollRef, label, rows, rowKey, focusedKey, onFocus);

  // Keep the cursor's row on screen when the cursor moves to it, not when
  // rows coming or going elsewhere move it in the list, or its object goes
  // and comes back under its name (a StatefulSet's pod): that would pull
  // the list back to a cursor left far above while you scroll.
  const shownKey = useRef<string | undefined>(undefined);
  // A new filter or sort is a new list: the effect below shows the cursor's
  // row in it, as after Escape clears a filter that hid it. A filter that
  // leaves the cursor's row out starts the list at its top, where the first
  // matches are, as k9s does; from far down it showed the last of them. So
  // does a sort with no cursor, which showed the middle of the new order.
  const sortKey = sort ? `${sort.column} ${sort.dir}` : "";
  const picked = useRef({ filterKey, sortKey });
  const toppedFor = useRef({ filterKey, sortKey });
  useLayoutEffect(() => {
    const was = toppedFor.current;
    if (was.filterKey === filterKey && was.sortKey === sortKey) return;
    toppedFor.current = { filterKey, sortKey };
    if (focusedIndex < 0 && scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [filterKey, sortKey, focusedIndex]);
  useEffect(() => {
    const was = picked.current;
    const repicked = was.filterKey !== filterKey || was.sortKey !== sortKey;
    picked.current = { filterKey, sortKey };
    if (focusedKey === undefined) {
      shownKey.current = undefined;
      return;
    }
    if (focusedIndex < 0) {
      // The new filter left the cursor's row out: when its object comes to
      // match on its own later (a pod that starts failing under z), it
      // doesn't pull the list.
      if (repicked) shownKey.current = focusedKey;
      return;
    }
    if (!repicked && focusedKey === shownKey.current) return;
    shownKey.current = focusedKey;
    if (restoredFocus.current !== undefined && restoredFocus.current === focusedKey) {
      // Back put the cursor there, and the list's place has it in view.
      restoredFocus.current = undefined;
      return;
    }
    // While the browser's focus is in this list (Tab, a click), it moves
    // with the cursor to the cursor's row, so one row is marked and screen
    // readers read it. The row is in the page (rangeExtractor), so it takes
    // the focus before the list scrolls: G and gg scroll the row that had it
    // out of a long list's page, which would drop the focus on the body.
    const list = scrollRef.current;
    // A sort from a header leaves the focus there, as the grid pattern has
    // it, and a screen reader on it hears the new order; a key that moves
    // the cursor (j on a header) still brings the focus to the row.
    const had = !!list && list.contains(document.activeElement) && document.activeElement !== list && !(repicked && headerRef.current?.contains(document.activeElement));
    // The cursor's row as drawn, which a later key may have moved on from.
    const focusRow = () => {
      const target = list?.querySelector<HTMLElement>(":scope > [role=rowgroup] > [role=row][data-focused]");
      const active = document.activeElement;
      if (target && target !== active && !target.contains(active)) target.focus({ preventScroll: true });
    };
    if (had) focusRow();
    if (virtual) virtualizer.scrollToIndex(at[focusedIndex] ?? focusedIndex, { align: "auto" });
    else list?.querySelector(`[data-index="${focusedIndex}"]`)?.scrollIntoView?.({ block: "nearest" });
    if (!had || !list) return;
    requestAnimationFrame(() => {
      // Unless the focus has moved on meanwhile, such as into a row's menu.
      const active = document.activeElement;
      if (active === document.body || list.contains(active)) focusRow();
    });
  }, [focusedIndex, focusedKey, restoredFocus, virtualizer, virtual, at, filterKey, sortKey]);

  useRowsOutOfTabOrder(groupRef, hasRows);

  // The arrows inside the list (the grid pattern): left and right go
  // through a row's controls and back to the row, up from the first row to
  // the header, and down from the header to the cursor's row. Up and down
  // between rows, Enter, Space and the rest are the list's keys
  // (useListKeyboard).
  const onGridKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") setTip(null);
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement;
    if (target.closest("input:not([type=checkbox]), select, textarea, [contenteditable=true], [role=menu]")) return;
    const header = headerRef.current;
    if (header?.contains(target)) {
      const controls = rowControls(header);
      const i = controls.indexOf(target);
      const go = (el: HTMLElement | undefined) => { e.preventDefault(); el?.focus(); };
      if (e.key === "ArrowRight") go(controls[Math.min(controls.length - 1, i + 1)]);
      else if (e.key === "ArrowLeft") go(controls[Math.max(0, i - 1)]);
      else if (e.key === "Home") go(controls[0]);
      else if (e.key === "End") go(controls[controls.length - 1]);
      else if (e.key === "ArrowDown" && hasRows) {
        e.preventDefault();
        const row = scrollRef.current?.querySelector<HTMLElement>(`[role=row][data-index="${Math.max(0, focusedIndex)}"]`);
        if (row) row.focus();
        if (focusedIndex < 0) onFocus?.(rowKey(rows[0]!));
      }
      return;
    }
    const row = target.closest<HTMLElement>("[role=row][data-index]");
    if (!row || !scrollRef.current?.contains(row)) return;
    const controls = rowControls(row);
    if (target === row) {
      const index = Number(row.dataset.index);
      if (e.key === "ArrowUp" && index === 0 && header) {
        const first = rowControls(header)[0];
        if (first) { e.preventDefault(); first.focus(); }
      } else if (e.key === "ArrowRight" && row.getAttribute("aria-expanded") !== "false") {
        // A row that can open its panel opens it first (the list's keys); then, its controls.
        if (controls[0]) { e.preventDefault(); controls[0].focus(); }
      }
      return;
    }
    const i = controls.indexOf(target);
    if (i < 0) return;
    if (e.key === "ArrowRight") { e.preventDefault(); controls[Math.min(controls.length - 1, i + 1)]?.focus(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); (i === 0 ? row : controls[i - 1])?.focus(); }
  };

  // A cut cell's whole text while the keyboard is on its row or one of its
  // controls (the pointer gets it as a title, see DataRow).
  const [tip, setTip] = useState<{ text: string; place: TooltipPlace } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const headers = useMemo(() => [...fixedTracks.map(() => ""), ...columns.map((c) => c.header)], [fixedTracks, columns]);
  const headersRef = useLatest(headers);
  const onGridFocus = (e: FocusEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    const text = keyboardFocus(el) && el.closest("[role=row][data-index]") ? focusTip(el, headers) : "";
    setTip(text ? { text, place: tipPlace(el) } : null);
  };
  // Placed under its row once drawn, and again whenever the list draws:
  // rows that come or go above the row move it, and its cells may say
  // something else. It goes when the focus has left the row's list, as when
  // the row itself went and took the focus with it, which no blur says.
  const placeTip = useCallback(() => {
    const bubble = tipRef.current;
    const el = document.activeElement;
    const inRow = el instanceof HTMLElement && !!scrollRef.current?.contains(el) && !!el.closest("[role=row][data-index]");
    const text = inRow ? focusTip(el, headersRef.current) : "";
    if (!text || !bubble) {
      setTip(null);
      return;
    }
    const next = tipPlace(el as HTMLElement, { width: bubble.offsetWidth, height: bubble.offsetHeight });
    setTip((prev) => (prev && (prev.text !== text || next.top !== prev.place.top || next.left !== prev.place.left || next.side !== prev.place.side) ? { text, place: next } : prev));
  }, [headersRef]);
  const tipShown = !!tip;
  useLayoutEffect(() => {
    if (tipShown) placeTip();
  });
  // And as the list scrolls under it.
  useLayoutEffect(() => {
    if (!tipShown) return;
    window.addEventListener("scroll", placeTip, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", placeTip, true);
  }, [tipShown, placeTip]);

  // Clear sort's button goes with the line it is on: the focus it had goes
  // to the list's Tab stop, not to the page's body.
  const clearSort = useMemo(() => onClearSort && (() => {
    const button = document.activeElement;
    onClearSort();
    requestAnimationFrame(() => {
      const now = document.activeElement;
      if (now !== document.body && now !== button) return;
      scrollRef.current?.querySelector<HTMLElement>(":scope > [role=rowgroup] > [role=row][tabindex='0']")?.focus({ preventScroll: true });
    });
  }), [onClearSort]);

  const allSelected = !!selection && rows.length > 0 && rows.every((r) => selection.selected.has(rowKey(r)));
  const someSelected = !!selection && !allSelected && rows.some((r) => selection.selected.has(rowKey(r)));
  const name = what ?? "";
  // With rows, the header's controls are reached with the arrows from the first row.
  const headerTab = hasRows ? -1 : undefined;

  return (
    <div data-tour="resource-table" className={cn("kg-list flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-surface", className)}>
      {error && hasRows && <StaleNotice title={name ? t("listState.couldNotRefresh", { what: name }) : t("listState.couldNotRefreshList")} error={error} />}
      <SortNotice column={sortedBy} dir={sort?.dir} onClear={clearSort} />
      {/* scroll-pt keeps a row that takes focus out from under the sticky header (WCAG 2.4.11). */}
      {/* The grid's focus is on its rows (one Tab stop), not on the grid itself, */}
      {/* which Firefox would make a Tab stop of its own, as it does a scroller's. */}
      <div
        ref={scrollRef}
        tabIndex={hasRows ? -1 : undefined}
        // Rows that open a panel make it a treegrid, whose rows say they are expanded.
        role={expansion ? "treegrid" : "grid"}
        aria-rowcount={items.length + 1}
        aria-label={label}
        aria-busy={loading && !hasRows ? true : undefined}
        aria-multiselectable={selection ? true : undefined}
        className={cn("kg-list-scroll min-h-0 overflow-auto scroll-pt-9", hasRows ? "flex-1" : "shrink-0")}
        onKeyDown={onGridKey}
        onFocus={onGridFocus}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setTip(null); }}
      >
        <div ref={headerRef} role="row" className="kg-list-header sticky top-0 z-10 grid items-center border-b border-border bg-surface-secondary text-xs font-medium text-content-secondary" style={{ gridTemplateColumns: template }}>
          {checkbox && (
            <div role="columnheader" className="flex justify-center">
              <input
                type="checkbox"
                aria-label={t("dataList.selectAll")}
                className="kg-list-check"
                checked={allSelected}
                disabled={!hasRows}
                tabIndex={headerTab}
                ref={(el) => { if (el) el.indeterminate = someSelected; }}
                onChange={selection.onToggleAll}
              />
            </div>
          )}
          {toggle && <div role="columnheader"><span className="sr-only">{t("dataList.details")}</span></div>}
          {columns.map((c) => (
            <div
              key={c.id}
              role="columnheader"
              aria-sort={sort?.column === c.id ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
              className={cn("flex min-w-0 self-stretch", (c.align === "end" || c.numeric) && "justify-end text-right", c.align === "center" && "justify-center text-center", !(c.sortable && onSort && c.header) && "items-center px-2 py-2")}
            >
              {c.sortable && onSort && c.header ? (
                // The whole cell sorts, not only its words.
                <Tooltip {...headerTip(c, fit.cut)} placement="bottom" className="w-full">
                  <button
                    type="button"
                    tabIndex={headerTab}
                    onClick={() => onSort(c.id)}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-1 px-2 py-2 hover:bg-surface-hover hover:text-content focus-visible:outline-offset-[-2px]",
                      (c.align === "end" || c.numeric) && "flex-row-reverse",
                      c.align === "center" && "justify-center",
                    )}
                  >
                    <span className="truncate" data-header={c.id} data-sortable="">{c.header}</span>
                    {sort?.column === c.id && (sort.dir === "asc" ? <ArrowUp className="size-3 shrink-0" aria-hidden /> : <ArrowDown className="size-3 shrink-0" aria-hidden />)}
                  </button>
                </Tooltip>
              ) : c.header ? (
                <Tooltip {...headerTip(c, fit.cut)} placement="bottom" className="max-w-full">
                  <span className="truncate" data-header={c.id}>{c.header}</span>
                </Tooltip>
              ) : (
                <span className="sr-only">{t("dataList.actions")}</span>
              )}
            </div>
          ))}
          {actionsTrack && <div role="columnheader"><span className="sr-only">{t("dataList.actions")}</span></div>}
        </div>

        {hasRows && (
          <div ref={groupRef} role="rowgroup" className="relative" style={virtual ? { height: virtualizer.getTotalSize() } : undefined} onPointerOver={(e) => titleIfCut(e.target, e.currentTarget)}>
            {(virtual ? virtualizer.getVirtualItems() : items.map((_, index) => ({ index, start: undefined }))).map((v) => {
              const item = items[v.index]!;
              const start = v.start === undefined ? undefined : v.start - headerHeight;
              if (item.type === "group") {
                return (
                  <div
                    key={keyOf(item)}
                    ref={virtual ? virtualizer.measureElement : undefined}
                    data-item={v.index}
                    role="row"
                    aria-rowindex={v.index + 2}
                    className={cn("kg-list-group flex items-center border-b border-border/60 bg-surface-inset/60", start === undefined ? "relative" : "absolute inset-x-0")}
                    style={{ minHeight: GROUP, transform: start === undefined ? undefined : `translateY(${start}px)` }}
                  >
                    <div role="rowheader" className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-xs text-content-secondary">{groups?.heading(item.key, item.rows)}</div>
                  </div>
                );
              }
              const row = rows[item.index]!;
              const key = rowKey(row);
              return (
                <DataRow
                  key={key}
                  rowKey={key}
                  index={item.index}
                  item={v.index}
                  start={start}
                  measure={virtual ? virtualizer.measureElement : undefined}
                  row={row}
                  template={template}
                  columns={columns}
                  firstCol={fixedTracks.length}
                  selection={checkbox ? selection : undefined}
                  focused={key === focusedKey}
                  tabStop={key === tabStopKey}
                  onFocus={onFocus}
                  href={rowHref?.(row)}
                  onOpen={onOpen}
                  tone={tone?.(row)}
                  actions={actionsTrack ? actions : undefined}
                  narrow={narrow}
                  expansion={expansion}
                />
              );
            })}
          </div>
        )}
      </div>
      <KeepPlace<T> scroller={scrollRef} group={groupRef} rows={rows} rowKey={rowKey} sort={sort} virtualizer={virtual ? virtualizer : undefined} at={at} margin={headerHeight} />
      {/* The screen reader reads the row's cells whole; the bubble is for the eye. */}
      {tip && createPortal(
        <div aria-hidden data-list-tip="" className={cn("pointer-events-none fixed z-[70] w-max max-w-[22.5rem]", tip.place.side.startsWith("top") ? "pb-1.5" : "pt-1.5")} style={{ top: tip.place.top, left: tip.place.left }}>
          <div ref={tipRef} className="whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-elevated px-2.5 py-1.5 font-mono text-xs leading-relaxed text-content shadow-dropdown">
            {tip.text}
          </div>
        </div>,
        document.body,
      )}
      {/* Without rows: skeletons until the first answer, then why it failed, or that there are none. */}
      {!hasRows && (
        <div className="min-h-0 flex-1 overflow-auto">
          {loading && !error ? (
            <SkeletonRows template={template} cells={fixedTracks.length + columns.length + endTracks.length} blank={fixedTracks.length} />
          ) : error ? (
            <ListErrorPanel title={name ? t("listState.couldNotLoad", { what: name }) : t("listState.couldNotLoadList")} error={error} />
          ) : (
            empty
          )}
        </div>
      )}
    </div>
  );
}

/** A generic memo keeps the list's type parameter. */
export const DataList = memo(DataListBase) as typeof DataListBase;

interface DataRowProps<T> {
  rowKey: string;
  index: number;
  /** Its place among the list's rows and group headings. */
  item: number;
  /** Where a virtual row sits; a short list's rows are in the flow. */
  start?: number;
  measure?: (el: HTMLElement | null) => void;
  row: T;
  template: string;
  columns: DataColumn<T>[];
  /** The grid track of the first column: after the checkbox and the toggle. */
  firstCol: number;
  selection?: DataListSelection<T>;
  focused: boolean;
  /** The list's one Tab stop. */
  tabStop: boolean;
  onFocus?: (key: string) => void;
  href?: string;
  onOpen?: (row: T) => void;
  tone?: Tone;
  actions?: (row: T, narrow: boolean) => ReactNode;
  narrow: boolean;
  expansion?: DataListExpansion<T>;
}

/** Clicks on these do their own thing rather than opening the row. */
const INTERACTIVE = "a, button, input, select, textarea, label, [role=menu], [role=menuitem]";

/**
 * The pointer is on the link under the cells (or the name's, which covers
 * the row), whatever cell it is over: that link carries the cut cell's
 * whole text as its title, so the tooltip is the cell's. A link above the
 * row's (a pod's node, its owner, an event's object) is under the pointer
 * itself, or the name in it is, so a cut one carries its own whole text.
 */
function titleUnderPointer(e: MouseEvent<HTMLElement>) {
  const target = e.target as HTMLElement;
  const above = target.closest?.<HTMLElement>("a.kg-list-above");
  if (above) {
    const text = above.hasAttribute("title") ? "" : cutTextIn(above);
    if (text) above.setAttribute("title", text);
    return;
  }
  if (!target.matches?.(".kg-list-row-link, .kg-list-link")) return;
  const cell = cellAt(e.currentTarget, e.clientX, e.clientY);
  const text = cell ? cutTextIn(cell, e.clientX, e.clientY) : "";
  if (text) {
    if (target.getAttribute("title") !== text) target.setAttribute("title", text);
  } else if (target.hasAttribute("title")) target.removeAttribute("title");
}

function DataRowBase<T>({ rowKey: key, index, item, start, measure, row, template, columns, firstCol, selection, focused, tabStop, onFocus, href, onOpen, tone, actions, narrow, expansion }: DataRowProps<T>) {
  const selected = !!selection?.selected.has(key);
  const canExpand = !!expansion && (!expansion.can || expansion.can(row));
  const expanded = canExpand && !!expansion?.expanded.has(key);
  const attention = tone === "error" || tone === "warn";
  // A row that isn't a link opens (or expands) on a click anywhere but its controls.
  const onClick = !href && (onOpen || canExpand)
    ? (e: MouseEvent) => {
        if ((e.target as Element).closest(INTERACTIVE)) return;
        if (onOpen) onOpen(row);
        else expansion?.onToggle(key);
      }
    : undefined;
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the list's keys (Enter, arrows) open and expand rows; the click is a shortcut for the mouse
    <div
      ref={measure}
      data-index={index}
      data-item={item}
      role="row"
      tabIndex={tabStop ? 0 : -1}
      aria-rowindex={item + 2}
      aria-selected={selection ? selected : undefined}
      aria-expanded={canExpand ? expanded : undefined}
      data-focused={focused || undefined}
      // The pointer marks the row it is over (:hover) and leaves the cursor
      // where the keys or a click put it, so the keys act on the row you
      // picked, not the one the pointer last crossed.
      onMouseMove={titleUnderPointer}
      // The cursor follows the focus: Tab into the list, a click on a link in it.
      onFocus={focused || !onFocus ? undefined : () => onFocus(key)}
      onClick={onClick}
      className={cn(
        "kg-list-row group/row grid items-center border-b border-border/60 text-[0.8125rem]",
        start === undefined ? "relative" : "absolute inset-x-0",
        selected && "kg-list-row-selected",
        attention && "kg-list-row-attention",
        href && "kg-list-row-linked",
        onClick && "cursor-pointer",
      )}
      style={{ gridTemplateColumns: template, transform: start === undefined ? undefined : `translateY(${start}px)` }}
    >
      {attention && <span aria-hidden className={cn("absolute left-0 w-0.5 rounded-full", expanded ? "top-1 h-7" : "inset-y-1", TONE_DOT[tone])} />}
      {href && (
        <Link
          to={href}
          className="kg-list-row-link"
          tabIndex={-1}
          aria-hidden
          data-row-link=""
          data-row-link-under=""
          onClick={onOpen ? (e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onOpen(row);
          } : undefined}
        />
      )}
      {selection && (
        <div role="gridcell" className="kg-list-above flex justify-center">
          <input
            type="checkbox"
            aria-label={selection.label(row)}
            className="kg-list-check"
            checked={selected}
            tabIndex={-1}
            onClick={(e) => selection.onToggle(row, e.shiftKey)}
            onChange={() => undefined}
          />
        </div>
      )}
      {expansion && (
        <div role="gridcell" className="kg-list-above flex justify-center">
          {canExpand && (
            <button
              type="button"
              tabIndex={-1}
              onClick={() => expansion.onToggle(key)}
              aria-expanded={expanded}
              aria-label={expanded ? t("dataList.hideDetails") : t("dataList.showDetails")}
              className="rounded p-0.5 text-content-tertiary hover:bg-surface-inset hover:text-content"
            >
              <ChevronRight className={cn("size-4 transition-transform", expanded && "rotate-90")} aria-hidden />
            </button>
          )}
        </div>
      )}
      {columns.map((c, i) => (
        <div
          key={c.id}
          role="gridcell"
          data-col={firstCol + i}
          className={cn("min-w-0 overflow-hidden px-2 py-1.5", !c.wrap && "whitespace-nowrap text-ellipsis", c.align === "end" && "text-right", c.align === "center" && "text-center", c.numeric && "kg-num")}
        >
          {c.render(row)}
        </div>
      ))}
      {actions && <div role="gridcell" className="kg-list-actions kg-list-above flex items-center justify-end gap-0.5 self-stretch pr-2 pl-1">{actions(row, narrow)}</div>}
      {expanded && (
        <div role="gridcell" data-row-panel="" className="kg-list-above col-span-full border-t border-border/60 bg-surface-inset/40 px-4 py-3">
          {expansion.render(row)}
        </div>
      )}
    </div>
  );
}

const DataRow = memo(DataRowBase) as typeof DataRowBase;
