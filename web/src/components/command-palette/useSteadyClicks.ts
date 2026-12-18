// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type MouseEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** How long the rows must stay put before a click on one that moved under a still pointer counts. */
export const SETTLE_MS = 300;

/** How long after a press its click can come. */
const PRESS_MS = 2000;

/** The row (its cmdk value) an event happened on, "" elsewhere in the palette's frame, null outside it. */
function placeOf(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest("[cmdk-item]");
  if (row) return row.getAttribute("data-value") ?? "";
  return target.closest("[cmdk-root]") ? "" : null;
}

/**
 * Where each of the palette's rows is, from the list's top: the frame's
 * opening slide moves them all 1-3 px on screen, which isn't a row moving.
 * A scroll of the list is.
 */
function rowTops(): Map<string, number> {
  const list = document.querySelector("[cmdk-root] [cmdk-list]");
  const top = list?.getBoundingClientRect().top ?? 0;
  const rows = document.querySelectorAll("[cmdk-root] [cmdk-item]");
  return new Map([...rows].map((el) => [el.getAttribute("data-value") ?? "", el.getBoundingClientRect().top - top]));
}

/**
 * Guards the palette's pointer clicks against rows that just moved: results
 * arriving, groups changing places, the list getting shorter. A click aims
 * where it was pressed. A press on the row the pointer last moved onto, or
 * on one that hasn't moved for SETTLE_MS, counts at once; a press on a row
 * that moved under a pointer that stayed still, or on the backdrop after the
 * list got shorter under it, counts once it has stayed put for SETTLE_MS,
 * long enough to see what is there now. That goes for a tap and for a mouse resting over the palette
 * from before it opened too, which have no move to aim with. A click that
 * ends elsewhere than it was pressed doesn't count. Keys aren't clicks:
 * Enter picks the highlighted row as before.
 *
 * aiming says the pointer moved over the list, or a press on it is under
 * way until its click (a touch leaves the list before its click comes): the
 * palette then keeps the rows on screen where they are. A pointer the list
 * came under without a move doesn't aim (Chrome sends it pointerenter as the
 * list appears under a mouse resting there since before the palette opened).
 *
 * rows names the rows shown, in order; open resets what the pointer was over.
 */
export function useSteadyClicks(rows: string, open: boolean) {
  const changedAt = useRef(0);
  // Where each row was after the last change, and when it last moved there (or showed).
  const tops = useRef(new Map<string, number>());
  const movedAt = useRef(new Map<string, number>());
  // Where the pointer last moved: a row, the frame, outside (null), or not over the palette yet (undefined).
  const pointerAt = useRef<string | null | undefined>(undefined);
  // Where the click under way was pressed, and whether the press counts.
  const pressed = useRef<{ at: string | null; counts: boolean; time: number } | undefined>(undefined);
  const [over, setOver] = useState(false);
  const [pressing, setPressing] = useState(false);
  const pressEnds = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Each opening starts with the pointer where it is: an element that goes gets no pointerleave.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setOver(false);
    setPressing(false);
  }
  useLayoutEffect(() => {
    const now = performance.now();
    changedAt.current = now;
    const next = rowTops();
    for (const [row, top] of next) {
      const was = tops.current.get(row);
      if (was === undefined || Math.abs(was - top) >= 1) movedAt.current.set(row, now);
    }
    tops.current = next;
  }, [rows]);
  useEffect(() => {
    if (!open) {
      pointerAt.current = undefined;
      pressed.current = undefined;
      clearTimeout(pressEnds.current);
    }
  }, [open]);

  const steady = useCallback(() => performance.now() - changedAt.current >= SETTLE_MS, []);
  // A row counts as steady when it hasn't moved for SETTLE_MS, whatever else changed.
  const rowSteady = useCallback((row: string | null) => {
    if (!row) return steady();
    return performance.now() - (movedAt.current.get(row) ?? changedAt.current) >= SETTLE_MS;
  }, [steady]);

  const onPointerMove = useCallback((e: PointerEvent) => {
    pointerAt.current = placeOf(e.target);
    if (e.target instanceof Element && e.target.closest("[cmdk-list]")) setOver(true);
  }, []);

  const onPointerDown = useCallback((e: PointerEvent) => {
    const at = placeOf(e.target);
    // Only a row's or the backdrop's: a press in the search box or on a button is
    // its own click's, not the next one's, which may come with no press
    // (assistive tech, element.click()).
    pressed.current = at === "" ? undefined : { at, counts: at === pointerAt.current || rowSteady(at), time: performance.now() };
    if (e.target instanceof Element && e.target.closest("[cmdk-list]")) {
      clearTimeout(pressEnds.current);
      setPressing(true);
    }
  }, [rowSteady]);

  /** The press is over: at its click, or a moment after it ends without one. */
  const endPress = useCallback((after = 0) => {
    clearTimeout(pressEnds.current);
    if (after) pressEnds.current = setTimeout(() => setPressing(false), after);
    else setPressing(false);
  }, []);
  const onPointerUp = useCallback(() => endPress(500), [endPress]);
  const onPointerCancel = useCallback(() => {
    pressed.current = undefined;
    endPress();
  }, [endPress]);

  const onListPointerLeave = useCallback(() => setOver(false), []);

  /** Whether a click on at counts: where it was pressed, or by the pointer's moves for one without a press (a synthetic click). */
  const clickCounts = useCallback((at: string | null) => {
    const press = pressed.current;
    pressed.current = undefined;
    // A press with no click after it (dragged away) isn't a later click's.
    if (press && performance.now() - press.time < PRESS_MS) return press.counts && press.at === at;
    return pointerAt.current === undefined || at === pointerAt.current || rowSteady(at);
  }, [rowSteady]);

  /** For the list's onClickCapture: stops a click on a row that moved under the pointer before cmdk picks it. */
  const onListClickCapture = useCallback((e: MouseEvent) => {
    endPress();
    const at = placeOf(e.target);
    if (!at || clickCounts(at)) return;
    e.stopPropagation();
    e.preventDefault();
  }, [clickCounts, endPress]);

  /** Whether a click on the backdrop closes the palette: not when the list got shorter under a pointer that was on it. */
  const backdropClickCounts = useCallback((e: MouseEvent) => clickCounts(placeOf(e.target)), [clickCounts]);

  return {
    aiming: open && (over || pressing),
    onPointerMove, onPointerDown, onPointerUp, onPointerCancel, onListPointerLeave, onListClickCapture, backdropClickCounts,
  };
}
