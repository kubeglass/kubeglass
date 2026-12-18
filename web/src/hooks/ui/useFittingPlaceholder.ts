// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type RefObject, useLayoutEffect, useState } from "react";

let canvas: HTMLCanvasElement | undefined;

/** How wide `text` is in the input's font, in px. */
function textWidth(input: HTMLInputElement, text: string): number {
  const ctx = (canvas ??= document.createElement("canvas")).getContext("2d");
  if (!ctx) return 0;
  const s = getComputedStyle(input);
  ctx.font = s.font || `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
  return ctx.measureText(text).width;
}

/** The input's room for text: its width less its padding. */
function room(input: HTMLInputElement): number {
  const s = getComputedStyle(input);
  return input.clientWidth - (parseFloat(s.paddingLeft) || 0) - (parseFloat(s.paddingRight) || 0);
}

/**
 * The first of `candidates` that fits the input whole, longest first: the
 * filter's syntax where there is room, plain "Filter…" on a phone. The last
 * one when none fits, and the first until the input is laid out. Measured
 * again when the input changes size or the fonts arrive.
 */
export function useFittingPlaceholder(ref: RefObject<HTMLInputElement | null>, candidates: readonly string[]): string {
  const key = candidates.join("\n");
  const [pick, setPick] = useState({ key, index: 0 });
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    const list = key.split("\n");
    const measure = () => {
      const width = room(input);
      // Not laid out (hidden, or a test without layout): keep the first.
      if (input.clientWidth <= 0) return;
      let index = list.findIndex((text) => textWidth(input, text) <= width);
      if (index < 0) index = list.length - 1;
      setPick((prev) => (prev.key === key && prev.index === index ? prev : { key, index }));
    };
    measure();
    let live = true;
    void document.fonts?.ready.then(() => { if (live) measure(); });
    if (typeof ResizeObserver === "undefined") return () => { live = false; };
    const ro = new ResizeObserver(measure);
    ro.observe(input);
    return () => { live = false; ro.disconnect(); };
  }, [ref, key]);
  return candidates[pick.key === key ? pick.index : 0] ?? "";
}
