// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type PanZoom, usePanZoom } from "../usePanZoom";

// What the hook returned at the last render, for the assertions.
const seen: { pz?: PanZoom; clicks: boolean[] } = { clicks: [] };

function Harness({ fitKey }: { fitKey?: string }) {
  const panZoom = usePanZoom({ fitKey, initial: (size) => ({ x: size.width / 4, y: 10, k: 0.5 }) });
  useEffect(() => {
    seen.pz = panZoom;
  });
  return <Surface pz={panZoom} />;
}

/** The canvas, given the hook's result as the map's canvas is. */
function Surface({ pz }: { pz: PanZoom }) {
  // The handlers read the hook's refs only when events fire.
  // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions, react-hooks/refs -- a test surface
  return <div ref={pz.attach} data-testid="canvas" {...pz.handlers} onClick={() => seen.clicks.push(pz.wasDrag())} />;
}

const original = globalThis.ResizeObserver;

beforeEach(() => {
  seen.clicks = [];
  // A canvas 800 by 400 on screen at the page's top left.
  globalThis.ResizeObserver = class {
    constructor(private cb: ResizeObserverCallback) {}
    observe() {
      this.cb([{ contentRect: { width: 800, height: 400 } } as ResizeObserverEntry], this);
    }
    unobserve() {}
    disconnect() {}
  };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 800, height: 400, right: 800, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
});

afterEach(() => {
  globalThis.ResizeObserver = original;
  vi.restoreAllMocks();
});

describe("usePanZoom", () => {
  it("sets the first viewport once the canvas has a size, and again when the content changes", () => {
    const { rerender } = render(<Harness fitKey="a" />);
    expect(seen.pz!.size).toEqual({ width: 800, height: 400 });
    expect(seen.pz!.viewport).toEqual({ x: 200, y: 10, k: 0.5 });
    act(() => seen.pz!.setViewport({ x: 1, y: 2, k: 1 }));
    rerender(<Harness fitKey="a" />);
    expect(seen.pz!.viewport).toEqual({ x: 1, y: 2, k: 1 });
    rerender(<Harness fitKey="b" />);
    expect(seen.pz!.viewport).toEqual({ x: 200, y: 10, k: 0.5 });
  });

  // Settings > Turn off animations sets data-a11y-motion; the zoom glide read only the OS setting.
  it("moves at once with Turn off animations on, whatever the OS says", () => {
    document.documentElement.setAttribute("data-a11y-motion", "reduce");
    try {
      render(<Harness fitKey="a" />);
      act(() => seen.pz!.setViewport({ x: 100, y: 20, k: 2 }, { animate: true }));
      expect(seen.pz!.viewport).toEqual({ x: 100, y: 20, k: 2 });
    } finally {
      document.documentElement.removeAttribute("data-a11y-motion");
    }
  });

  it("pans by dragging, and the click that ends a drag says so", () => {
    render(<Harness />);
    const el = screen.getByTestId("canvas");
    el.setPointerCapture = vi.fn();
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100, clientY: 100, pointerType: "mouse" });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 160, clientY: 130, pointerType: "mouse" });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 160, clientY: 130, pointerType: "mouse" });
    fireEvent.click(el);
    expect(seen.pz!.viewport).toEqual({ x: 60, y: 30, k: 1 });
    // A plain click after it is not a drag.
    fireEvent.pointerDown(el, { pointerId: 2, button: 0, clientX: 10, clientY: 10, pointerType: "mouse" });
    fireEvent.pointerUp(el, { pointerId: 2, clientX: 11, clientY: 10, pointerType: "mouse" });
    fireEvent.click(el);
    expect(seen.clicks).toEqual([true, false]);
  });

  it("zooms with a mouse wheel or a pinch and pans with a trackpad", () => {
    render(<Harness />);
    const el = screen.getByTestId("canvas");
    // A trackpad's two-finger scroll.
    fireEvent.wheel(el, { deltaX: 12.5, deltaY: 30.25, deltaMode: 0, clientX: 400, clientY: 200 });
    expect(seen.pz!.viewport).toEqual({ x: -12.5, y: -30.25, k: 1 });
    // A wheel notch toward you zooms out around the pointer.
    fireEvent.wheel(el, { deltaX: 0, deltaY: 100, deltaMode: 0, clientX: 400, clientY: 200 });
    expect(seen.pz!.viewport.k).toBeCloseTo(Math.exp(-0.2));
    // A pinch (ctrl + wheel) zooms in.
    const k = seen.pz!.viewport.k;
    fireEvent.wheel(el, { deltaX: 0, deltaY: -10, ctrlKey: true, deltaMode: 0, clientX: 400, clientY: 200 });
    expect(seen.pz!.viewport.k).toBeGreaterThan(k);
  });

  it("pinches with two fingers", () => {
    render(<Harness />);
    const el = screen.getByTestId("canvas");
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 300, clientY: 200, pointerType: "touch" });
    fireEvent.pointerDown(el, { pointerId: 2, clientX: 500, clientY: 200, pointerType: "touch" });
    fireEvent.pointerMove(el, { pointerId: 2, clientX: 700, clientY: 200, pointerType: "touch" });
    expect(seen.pz!.viewport.k).toBeCloseTo(2);
  });
});
