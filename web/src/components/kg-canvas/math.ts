// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Viewport arithmetic for a pan-and-zoom canvas. A viewport maps the
 * canvas's own coordinates (world) to the screen: screen = world × k + (x, y).
 */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  x: number;
  y: number;
  /** Zoom: 1 is 100%. */
  k: number;
}

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 2;

export function clampZoom(k: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));
}

/** The world point under a point on the canvas (relative to its top left). */
export function toWorld(vp: Viewport, p: Point): Point {
  return { x: (p.x - vp.x) / vp.k, y: (p.y - vp.y) / vp.k };
}

/** Zoom to k, keeping the world point under p where it is. */
export function zoomAt(vp: Viewport, k: number, p: Point): Viewport {
  const next = clampZoom(k);
  const w = toWorld(vp, p);
  return { x: p.x - w.x * next, y: p.y - w.y * next, k: next };
}

/** The viewport that shows all of rect, centered, no closer than maxZoom. */
export function fitRect(rect: Rect, size: Size, { padding = 24, maxZoom = 1 }: { padding?: number; maxZoom?: number } = {}): Viewport {
  if (size.width <= 0 || size.height <= 0 || rect.width <= 0 || rect.height <= 0) return { x: padding, y: padding, k: 1 };
  const k = clampZoom(Math.min((size.width - 2 * padding) / rect.width, (size.height - 2 * padding) / rect.height, maxZoom));
  return centerOn(rect, size, k);
}

/** The viewport with rect's center in the middle of the canvas at zoom k. */
export function centerOn(rect: Rect, size: Size, k: number): Viewport {
  const z = clampZoom(k);
  return {
    x: size.width / 2 - (rect.x + rect.width / 2) * z,
    y: size.height / 2 - (rect.y + rect.height / 2) * z,
    k: z,
  };
}

/** The part of the world the canvas shows. */
export function visibleWorld(vp: Viewport, size: Size): Rect {
  return { x: -vp.x / vp.k, y: -vp.y / vp.k, width: size.width / vp.k, height: size.height / vp.k };
}

/** The viewport moved as little as it takes to show rect, with margin around it. */
export function ensureVisible(vp: Viewport, rect: Rect, size: Size, margin = 24): Viewport {
  const left = rect.x * vp.k + vp.x;
  const top = rect.y * vp.k + vp.y;
  const width = rect.width * vp.k;
  const height = rect.height * vp.k;
  const dx = left < margin ? margin - left : left + width > size.width - margin ? Math.max(margin - left, size.width - margin - (left + width)) : 0;
  const dy = top < margin ? margin - top : top + height > size.height - margin ? Math.max(margin - top, size.height - margin - (top + height)) : 0;
  return { x: vp.x + dx, y: vp.y + dy, k: vp.k };
}

/**
 * Whether a wheel event came from a mouse wheel rather than a trackpad.
 * Wheels scroll by lines, or by whole notches of 50 or more with no
 * sideways part; trackpads send small, fractional, two-way deltas.
 */
export function isMouseWheel(e: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY">): boolean {
  if (e.deltaMode !== 0) return true;
  return e.deltaX === 0 && Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50;
}
