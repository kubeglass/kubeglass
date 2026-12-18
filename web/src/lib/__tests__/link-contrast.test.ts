// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { color, contrast, over, type Rgba, THEMES, themeVars, type Vars } from "./theme-contrast";

/*
 * Links (text-content-link) on the backgrounds the app puts them on, in the
 * light and dark themes, with the OS's higher contrast and Settings ›
 * Higher contrast, alone and together. In light, #0e7490 was 4.45:1 on a
 * list's selected row, where an event's Object link, a pod's node and a
 * ReplicaSet's owner are links.
 */

/** Each background, as drawn over the page. */
const BACKGROUNDS: Record<string, (v: Vars) => Rgba> = {
  "the page": (v) => color(v, "--surface-secondary"),
  "a list or a card": (v) => over(color(v, "--surface"), color(v, "--surface-secondary")),
  "a panel or a dialog": (v) => over(color(v, "--surface-elevated"), color(v, "--surface-secondary")),
  "an inset block": (v) => over(color(v, "--surface-inset"), color(v, "--surface-secondary")),
  // DataList: the list is bg-surface, and its rows draw these over it (data-list.css).
  "a list's hovered row": (v) => over(color(v, "--surface-hover"), color(v, "--surface")),
  "a list's cursor row": (v) => over(color(v, "--row-cursor"), over(color(v, "--surface-hover"), color(v, "--surface"))),
  "a list's selected row": (v) => over(color(v, "--row-selected"), over(color(v, "--surface"), color(v, "--surface-secondary"))),
  "a row's open panel": (v) => over(color(v, "--surface-inset", 0.4), color(v, "--surface")),
  "the What's new banner": (v) => over(color(v, "--accent-muted", 0.5), color(v, "--surface-secondary")),
  "an error notice in a dialog": (v) => over(color(v, "--status-error-muted"), color(v, "--surface-elevated")),
  "a list's notice that it couldn't refresh": (v) => over(color(v, "--status-warning-muted"), color(v, "--surface")),
  // EventsTab: a warning's row is tinted with Settings › Event colors on, and every row is under the pointer.
  "an Events tab's warning row, hovered": (v) => over(color(v, "--surface-inset", 0.6), over(color(v, "--status-warning", 0.04), color(v, "--surface-elevated"))),
};

const lowLinks = (vars: Vars) =>
  Object.entries(BACKGROUNDS)
    .map(([where, bg]) => ({ where, ratio: contrast(color(vars, "--content-link"), bg(vars)) }))
    .filter((p) => p.ratio < 4.5)
    .map((p) => `${p.where}: ${p.ratio.toFixed(2)}`);

describe("a link's contrast", () => {
  for (const [theme, layers] of Object.entries(THEMES)) {
    it(`is 4.5:1 or more on every background links are on, in ${theme}`, () => {
      expect(lowLinks(themeVars(layers))).toEqual([]);
    });
  }

  it("is 4.5:1 or more on a list's selected row in light, where most rows' first link is", () => {
    const vars = themeVars(THEMES.light!);
    expect(contrast(color(vars, "--content-link"), BACKGROUNDS["a list's selected row"]!(vars))).toBeGreaterThanOrEqual(4.5);
  });
});
