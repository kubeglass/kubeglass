// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The row with the cursor, which the keys act on, and the row under the
 * pointer are two rows now that the pointer doesn't move the cursor. Both
 * had the hover fill, and only a 2 px bar told the cursor's apart; then a
 * 5% tint that read about as faint as the hover fill, and as faint in the
 * higher contrast themes; then a 10% tint as strong as a selected row's in
 * the light themes. In forced colors the bar, the tint and the focus ring
 * went altogether.
 */
import { describe, expect, it } from "vitest";

import { color, contrast, over, type Rgba, THEMES, themeVars, type Vars } from "@/lib/__tests__/theme-contrast";

import css from "../data-list.css?raw";

const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, "");

/** The background each selector of data-list.css ends up with outside @media, the last rule winning. */
const backgrounds: Record<string, string> = {};
for (const m of plainCss.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const value = /(?:^|;)\s*background:\s*([^;]+);/.exec(m[2]!)?.[1]?.trim();
  if (value) for (const sel of m[1]!.split(",")) backgrounds[sel.trim()] = value;
}

/** A fill as painted over the list's surface: a token, or a token's tint over another's color. */
function fill(vars: Vars, value: string): Rgba {
  const surface = color(vars, "--surface");
  const token = (v: string) => /^var\((--[\w-]+)\)$/.exec(v.trim())?.[1];
  const layered = /^linear-gradient\((var\(--[\w-]+\)),\s*\1\),\s*(var\(--[\w-]+\))$/.exec(value);
  if (layered) return over(color(vars, token(layered[1]!)!), over(color(vars, token(layered[2]!)!), surface));
  const one = token(value);
  if (!one) throw new Error(`can't read ${value}`);
  return over(color(vars, one), surface);
}

/** How far the cursor's fill stands from the pointer's row, a plain row and a selected row, at the least, in every theme. */
const FROM_HOVER = 1.12;
const FROM_PLAIN = 1.12;
const FROM_SELECTED = 1.12;

describe("the cursor's row", () => {
  const hover = backgrounds[".kg-list-row:hover"]!;
  const cursor = backgrounds[".kg-list-row[data-focused]"]!;
  const selected = backgrounds[".kg-list-row-selected[data-focused]"]!;
  const strong = (name: string) => name.includes("igher contrast") || name.includes("both");

  it.each(Object.entries(THEMES))("stands out from the pointer's row, a plain row and a selected row, and text reads on it and a selected row, in %s", (name, layers) => {
    const vars = themeVars(layers);
    const surface = color(vars, "--surface");
    expect(cursor).not.toBe(hover);
    expect(contrast(fill(vars, cursor), fill(vars, hover))).toBeGreaterThanOrEqual(FROM_HOVER);
    expect(contrast(fill(vars, cursor), surface)).toBeGreaterThanOrEqual(FROM_PLAIN);
    // A selected row keeps its own fill under the cursor, apart from the cursor's.
    expect(selected).toBe(backgrounds[".kg-list-row-selected"]);
    expect(contrast(fill(vars, cursor), fill(vars, selected))).toBeGreaterThanOrEqual(FROM_SELECTED);
    const min = name.includes("Higher contrast") || name.includes("both") ? 7 : 4.5;
    for (const row of [cursor, selected]) {
      for (const text of ["--content", "--content-secondary"]) expect(contrast(color(vars, text), fill(vars, row)), `${text} on ${row}`).toBeGreaterThanOrEqual(min);
    }
  });

  it.each(Object.entries(THEMES).filter(([name]) => strong(name)))("has a stronger tint in %s", (name, layers) => {
    const base = themeVars(THEMES[name.startsWith("dark") ? "dark" : "light"]!);
    expect(color(themeVars(layers), "--row-cursor")[3]).toBeGreaterThan(color(base, "--row-cursor")[3]);
  });

  // Windows High Contrast: data-list.css's own `outline: none` came after base.css's forced-colors ring, which it beat.
  it("has an outline in the system's highlight color in forced colors, as the focused row does", () => {
    const media = /@media \(forced-colors: active\) \{([\s\S]*?\})\s*\}/.exec(plainCss);
    expect(media).not.toBeNull();
    const rule = /([^{}]+)\{([^{}]*)\}/.exec(media![1]!)!;
    const selectors = rule[1]!.split(",").map((s) => s.trim());
    expect(selectors).toEqual(expect.arrayContaining([".kg-list-row[data-focused]", ".kg-list-row:focus-visible"]));
    expect(rule[2]).toMatch(/outline:\s*2px solid Highlight;/);
    expect(plainCss.indexOf("@media (forced-colors: active)")).toBeGreaterThan(plainCss.indexOf("outline: none"));
  });
});
