// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { centerOn, clampZoom, ensureVisible, fitRect, isMouseWheel, MAX_ZOOM, MIN_ZOOM, toWorld, visibleWorld, zoomAt } from "../math";

describe("viewport math", () => {
  it("zooms around a point, keeping what is under it in place", () => {
    const vp = { x: 40, y: -20, k: 1 };
    const p = { x: 300, y: 200 };
    const before = toWorld(vp, p);
    const after = toWorld(zoomAt(vp, 2, p), p);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });

  it("clamps the zoom", () => {
    expect(clampZoom(100)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(zoomAt({ x: 0, y: 0, k: 1 }, 50, { x: 0, y: 0 }).k).toBe(MAX_ZOOM);
  });

  it("fits a rect, no closer than 100%, and centers it", () => {
    const size = { width: 1000, height: 600 };
    const big = fitRect({ x: 0, y: 0, width: 1904, height: 552 }, size, { padding: 24 });
    expect(big.k).toBeCloseTo(0.5);
    const small = fitRect({ x: 0, y: 0, width: 100, height: 100 }, size);
    expect(small.k).toBe(1);
    const shown = visibleWorld(small, size);
    expect(shown.x + shown.width / 2).toBeCloseTo(50);
    expect(shown.y + shown.height / 2).toBeCloseTo(50);
  });

  it("centers on a rect at a zoom", () => {
    const vp = centerOn({ x: 100, y: 100, width: 200, height: 100 }, { width: 800, height: 400 }, 2);
    expect(vp).toEqual({ x: 400 - 200 * 2, y: 200 - 150 * 2, k: 2 });
  });

  it("moves only as far as it takes to show a rect", () => {
    const size = { width: 400, height: 300 };
    const vp = { x: 0, y: 0, k: 1 };
    expect(ensureVisible(vp, { x: 10, y: 10, width: 50, height: 20 }, size, 0)).toEqual(vp);
    expect(ensureVisible(vp, { x: 500, y: 10, width: 50, height: 20 }, size, 10)).toEqual({ x: -160, y: 0, k: 1 });
    expect(ensureVisible(vp, { x: -80, y: 350, width: 50, height: 20 }, size, 10)).toEqual({ x: 90, y: -80, k: 1 });
  });

  it("tells a mouse wheel from a trackpad", () => {
    expect(isMouseWheel({ deltaMode: 1, deltaX: 0, deltaY: 3 })).toBe(true);
    expect(isMouseWheel({ deltaMode: 0, deltaX: 0, deltaY: 100 })).toBe(true);
    expect(isMouseWheel({ deltaMode: 0, deltaX: 0, deltaY: 4.5 })).toBe(false);
    expect(isMouseWheel({ deltaMode: 0, deltaX: 12, deltaY: 100 })).toBe(false);
  });
});
