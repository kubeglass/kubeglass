// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreScroll } from "../scroll-restore";

/** A scroller whose content is `tall` px taller than it, as scrollTo clamps. */
function scroller() {
  const el = document.createElement("main");
  const state = { top: 0, tall: 0 };
  Object.defineProperty(el, "scrollTop", { get: () => state.top, configurable: true });
  el.scrollTo = ((opts: ScrollToOptions) => {
    state.top = Math.min(opts.top ?? 0, state.tall);
  }) as typeof el.scrollTo;
  return { el, state };
}

describe("restoreScroll", () => {
  let frames: FrameRequestCallback[];
  let clock: number;
  const runFrame = () => {
    clock += 16;
    const due = frames;
    frames = [];
    due.forEach((f) => f(clock));
  };

  beforeEach(() => {
    frames = [];
    clock = 0;
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("waits for the page to grow tall enough, then stops", () => {
    const { el, state } = scroller();
    restoreScroll(el, 300, () => clock);
    runFrame();
    expect(state.top).toBe(0);
    state.tall = 1000; // the page rendered what made it tall
    runFrame();
    expect(state.top).toBe(300);
    expect(frames).toHaveLength(0);
  });

  it("stops when the user scrolls or clicks first", () => {
    const { el, state } = scroller();
    restoreScroll(el, 300, () => clock);
    runFrame();
    el.dispatchEvent(new Event("wheel"));
    state.tall = 1000;
    runFrame();
    expect(state.top).toBe(0);
  });

  it("gives up after a while on a page that stays short", () => {
    const { el, state } = scroller();
    state.tall = 120;
    restoreScroll(el, 300, () => clock);
    for (let i = 0; i < 200 && frames.length > 0; i++) runFrame();
    expect(frames).toHaveLength(0);
    expect(state.top).toBe(120);
  });
});
