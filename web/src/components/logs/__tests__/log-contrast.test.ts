// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { color, contrast, light, over, type Rgba, THEMES, themeVars, type Vars } from "@/lib/__tests__/theme-contrast";

/*
 * The log viewer's text on its rows, measured from the theme's tokens: the
 * ANSI colors a line has on every row, and a filter's match (the mark's
 * color on its tint) on every row, in the light and dark themes, with the
 * OS's higher contrast (base.css) and Settings › Higher contrast, alone and
 * together.
 */

/** The rows' backgrounds over the panel (LogViewer's LEVEL_TINT and RICH_TINT, hover, the current and linked rows). */
const ROWS: Record<string, (vars: Vars) => Rgba[]> = {
  plain: () => [],
  error: (v) => [color(v, "--log-error-muted")],
  warning: (v) => [color(v, "--log-warn-muted")],
  info: (v) => [color(v, "--log-info-muted")],
  debug: (v) => [color(v, "--log-debug-muted")],
  hovered: (v) => [color(v, "--surface-inset", 0.6)],
  current: (v) => [color(v, "--accent-subtle")],
  linked: (v) => [color(v, "--accent-muted")],
};

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

/** Each text color on each row, with the background it is drawn on. */
function pairs(vars: Vars) {
  const out: Array<{ what: string; ratio: number }> = [];
  for (const [row, tints] of Object.entries(ROWS)) {
    const bg = tints(vars).reduce((under, tint) => over(tint, under), color(vars, "--surface-elevated"));
    for (const name of ANSI) out.push({ what: `${name} on the ${row} row`, ratio: contrast(color(vars, `--ansi-${name}`), bg) });
    out.push({ what: `a match on the ${row} row`, ratio: contrast(color(vars, "--accent"), over(color(vars, "--accent-muted"), bg)) });
  }
  return out;
}

describe("the log's text contrast", () => {
  for (const [theme, layers] of Object.entries(THEMES)) {
    it(`is 4.5:1 or more for every color on every row, matches too, in ${theme}`, () => {
      const vars = themeVars(layers);
      const low = pairs(vars).filter((p) => p.ratio < 4.5).map((p) => `${p.what}: ${p.ratio.toFixed(2)}`);
      expect(low).toEqual([]);
    });
  }

  it("would drop under 4.5:1 for an ANSI color inside a match, so a match takes the mark's color", () => {
    const vars = { ...light };
    const linked = over(color(vars, "--accent-muted"), color(vars, "--surface-elevated"));
    expect(contrast(color(vars, "--ansi-green"), over(color(vars, "--accent-muted"), linked))).toBeCloseTo(4.07, 2);
  });
});
