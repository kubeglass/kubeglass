// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Pan and zoom for a canvas element: drag with a mouse or one finger,
 * pinch with two fingers or on a trackpad, scroll with a trackpad, zoom
 * with a mouse wheel. Keys are the caller's; it gets panBy and zoomBy.
 */
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { prefersReducedMotion } from "@/lib/motion";

import { clampZoom, ensureVisible, isMouseWheel, type Point, type Rect, type Size, type Viewport, zoomAt } from "./math";

/** Pixels a pointer moves before a press becomes a drag. */
const DRAG_THRESHOLD = 4;
const GLIDE_MS = 220;


export interface PanZoomOptions {
  /**
   * When this changes (new content, say), the viewport is set to
   * initial(size) as soon as the canvas has a size.
   */
  fitKey?: string;
  initial?: (size: Size) => Viewport;
  /** Kept on screen when the canvas changes size, such as when a pane opens beside it. */
  keepVisible?: Rect;
}

export interface PanZoom {
  /** The canvas element's ref callback. */
  attach: (el: HTMLElement | null) => void;
  viewport: Viewport;
  /** The canvas's size on screen. */
  size: Size;
  /** Set the viewport, gliding there when asked unless the user prefers less motion. */
  setViewport: (next: Viewport | ((vp: Viewport) => Viewport), opts?: { animate?: boolean }) => void;
  /** Zoom around the middle of the canvas. */
  zoomBy: (factor: number) => void;
  panBy: (dx: number, dy: number) => void;
  /** Whether the click being handled ends a drag, so it shouldn't pick anything. */
  wasDrag: () => boolean;
  dragging: boolean;
  /** For the canvas element. */
  handlers: {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  };
}

interface Gesture {
  start: Viewport;
  origin: Point;
  /** Two fingers: their distance and midpoint at the start. */
  pinch?: { distance: number; mid: Point };
  moved: boolean;
}

export function usePanZoom({ fitKey, initial, keepVisible }: PanZoomOptions = {}): PanZoom {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [viewport, setState] = useState<Viewport>({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [dragging, setDragging] = useState(false);
  // What the viewport was last fitted for and the size it last had, so it
  // can be adjusted while rendering when either changes.
  const [fitted, setFitted] = useState<string>();
  const [sizedFor, setSizedFor] = useState<Size>(size);
  if (size.width > 0 && size.height > 0) {
    if (fitKey !== undefined && fitted !== fitKey && initial) {
      setFitted(fitKey);
      setSizedFor(size);
      setState(initial(size));
    } else if (sizedFor.width !== size.width || sizedFor.height !== size.height) {
      setSizedFor(size);
      if (keepVisible && sizedFor.width > 0) setState(ensureVisible(viewport, keepVisible, size));
    }
  }

  const current = useRef(viewport);
  const glide = useRef(0);
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  const justDragged = useRef(false);
  // Handlers read the viewport here; changes made while rendering land after commit.
  useLayoutEffect(() => {
    current.current = viewport;
  }, [viewport]);

  const apply = useCallback((vp: Viewport) => {
    current.current = vp;
    setState(vp);
  }, []);

  const setViewport = useCallback<PanZoom["setViewport"]>((next, opts) => {
    const target = typeof next === "function" ? next(current.current) : next;
    cancelAnimationFrame(glide.current);
    if (!opts?.animate || prefersReducedMotion()) {
      apply(target);
      return;
    }
    const from = current.current;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / GLIDE_MS);
      const e = 1 - (1 - t) ** 3;
      apply({ x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e });
      if (t < 1) glide.current = requestAnimationFrame(step);
    };
    glide.current = requestAnimationFrame(step);
  }, [apply]);

  useEffect(() => () => cancelAnimationFrame(glide.current), []);

  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: Math.round(entry.contentRect.width), height: Math.round(entry.contentRect.height) });
    });
    ro.observe(el);
    // React's onWheel is passive, so the page would scroll as well.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      cancelAnimationFrame(glide.current);
      const box = el.getBoundingClientRect();
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.height : 1;
      const vp = current.current;
      const wheel = isMouseWheel(e);
      if (wheel || e.ctrlKey || e.metaKey) {
        // A trackpad pinch arrives as ctrl + wheel with small deltas.
        const factor = Math.min(2, Math.max(0.5, Math.exp(-e.deltaY * scale * (wheel ? 0.002 : 0.01))));
        apply(zoomAt(vp, vp.k * factor, { x: e.clientX - box.left, y: e.clientY - box.top }));
      } else {
        apply({ ...vp, x: vp.x - e.deltaX * scale, y: vp.y - e.deltaY * scale });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, [el, apply]);

  const local = useCallback((e: { clientX: number; clientY: number }): Point => {
    const box = el?.getBoundingClientRect();
    return { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) };
  }, [el]);

  const begin = useCallback(() => {
    const [a, b] = [...pointers.current.values()];
    if (!a) {
      gesture.current = null;
      return;
    }
    gesture.current = {
      start: current.current,
      origin: a,
      moved: gesture.current?.moved ?? false,
      ...(b && { pinch: { distance: Math.hypot(b.x - a.x, b.y - a.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } } }),
    };
  }, []);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Controls on the canvas keep their pointer.
    if ((e.target as Element).closest("button, a, input, select, textarea, [data-no-pan]")) return;
    cancelAnimationFrame(glide.current);
    justDragged.current = false;
    pointers.current.set(e.pointerId, local(e));
    begin();
  }, [local, begin]);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, local(e));
    const g = gesture.current;
    const [a, b] = [...pointers.current.values()];
    if (!g || !a) return;
    if (g.pinch && b) {
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const zoomed = zoomAt(g.start, clampZoom(g.start.k * (Math.hypot(b.x - a.x, b.y - a.y) / g.pinch.distance)), g.pinch.mid);
      g.moved = true;
      apply({ ...zoomed, x: zoomed.x + mid.x - g.pinch.mid.x, y: zoomed.y + mid.y - g.pinch.mid.y });
      return;
    }
    const dx = a.x - g.origin.x, dy = a.y - g.origin.y;
    if (!g.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      g.moved = true;
      // Captured only once it is a drag, so a plain click still reaches what was clicked.
      e.currentTarget.setPointerCapture?.(e.pointerId);
      setDragging(true);
    }
    apply({ ...g.start, x: g.start.x + dx, y: g.start.y + dy });
  }, [local, apply]);

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size > 0) {
      // A finger lifted from a pinch: carry on panning with the other.
      begin();
      return;
    }
    justDragged.current = gesture.current?.moved ?? false;
    gesture.current = null;
    setDragging(false);
  }, [begin]);

  const zoomBy = useCallback((factor: number) => {
    setViewport((vp) => zoomAt(vp, vp.k * factor, { x: size.width / 2, y: size.height / 2 }), { animate: true });
  }, [setViewport, size]);

  const panBy = useCallback((dx: number, dy: number) => {
    setViewport((vp) => ({ ...vp, x: vp.x + dx, y: vp.y + dy }));
  }, [setViewport]);

  const wasDrag = useCallback(() => justDragged.current, []);

  return {
    attach: setEl, viewport, size, setViewport, zoomBy, panBy, wasDrag, dragging,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp },
  };
}
