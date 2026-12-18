// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How wide text is on the map, so names and reasons can be shortened to
 * fit a node instead of running out of it. Measured with a canvas where
 * there is one, estimated elsewhere (tests).
 */

type Face = "mono" | "sans";

const FONTS: Record<Face, string> = {
  mono: '12px "JetBrains Mono", ui-monospace, monospace',
  sans: "12px Inter, system-ui, sans-serif",
};
const ESTIMATE: Record<Face, number> = { mono: 7.2, sans: 6.3 };

let context: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

function measurer(): CanvasRenderingContext2D | null {
  if (context === undefined) {
    context = typeof document === "undefined" || navigator.userAgent.includes("jsdom") ? null : document.createElement("canvas").getContext("2d");
  }
  return context;
}

export function textWidth(text: string, face: Face): number {
  const key = `${face}\u0000${text}`;
  const known = widths.get(key);
  if (known !== undefined) return known;
  const ctx = measurer();
  let w: number;
  if (ctx) {
    ctx.font = FONTS[face];
    w = ctx.measureText(text).width;
  } else {
    w = text.length * ESTIMATE[face];
  }
  if (widths.size > 20_000) widths.clear();
  widths.set(key, w);
  return w;
}

/**
 * text shortened with "…" to fit max pixels: at the end, or in the middle
 * for names, whose ends tell them apart (notification-svc-8f7…-kl012).
 */
export function fitText(text: string, max: number, face: Face, where: "end" | "middle" = "end"): string {
  if (textWidth(text, face) <= max) return text;
  let lo = 0, hi = text.length;
  const cut = (n: number) => {
    if (where === "end") return `${text.slice(0, n).trimEnd()}…`;
    const head = Math.ceil(n / 2);
    return `${text.slice(0, head)}…${text.slice(text.length - (n - head))}`;
  };
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(cut(mid), face) <= max) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}
