// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

/*
 * 12 px (--text-small, text-xs) is the smallest text (tokens.css). 1c2c23aa
 * held pages and detail cards to it; the logs, editor, terminal, dialogs and
 * the object pages' other parts still had 9, 10 and 11 px text.
 */
const sources = import.meta.glob<string>(
  [
    "/src/components/{detail,resources,resource-list,data-list,logs,editor,dialogs,terminal}/**/*.tsx",
    "/src/pages/{ResourceDetailPage,ResourceListPage}.tsx",
    "!**/__tests__/**",
  ],
  { query: "?raw", import: "default", eager: true },
);

/** The shell around the pages: the top bar, the palette, the cluster switcher, the bell, tips and error screens. */
const shell = import.meta.glob<string>(
  [
    "/src/components/layout/{TopBar,Breadcrumb,RBACScopeBadge}.tsx",
    "/src/components/ui/TabBar.tsx",
    "/src/components/shared/{ShellStatusChip,DataFreshness,ErrorBoundary}.tsx",
    "/src/components/onboarding/OnboardingTooltips.tsx",
    "/src/components/command-palette/CommandPalette.tsx",
    "/src/components/cluster/FleetClusterSwitcher.tsx",
    "/src/components/changes/{ChangeMeta,ChangeFields}.tsx",
    "/src/components/fleet/ClusterList.tsx",
    "/src/components/dashboard/OverviewExtras.tsx",
    "/src/components/layout/UserMenu.tsx",
    "/src/pages/MetricsExplorerPage.tsx",
  ],
  { query: "?raw", import: "default", eager: true },
);

/** 8 to 11 px written as a Tailwind size: 0.5rem, 0.5625rem, 0.625rem, 0.6875rem, or 8 to 11px. */
const UNDER_12PX = /text-\[(?:0\.5|0\.5625|0\.625|0\.6875)rem\]|text-\[(?:8|9|10|11)px\]/;

describe("text sizes", () => {
  // The production chip, the connection state and the data's age were 9 to 11 px;
  // the user menu's groups and hints 10 px, the PromQL library's badges 8 px.
  it("has no text under 12 px in the shell around the pages", () => {
    expect(Object.keys(shell).length).toBe(16);
    const small = Object.entries(shell).flatMap(([file, text]) =>
      text.split("\n").flatMap((line, i) => (UNDER_12PX.test(line) ? [`${file}:${i + 1}`] : [])),
    );
    expect(small).toEqual([]);
  });

  it("has no text under 12 px on the object pages, in the logs, editor, terminal and dialogs", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    const small = Object.entries(sources).flatMap(([file, text]) =>
      text.split("\n").flatMap((line, i) => (UNDER_12PX.test(line) ? [`${file}:${i + 1}`] : [])),
    );
    expect(small).toEqual([]);
  });

  // The Apply hint at 60% on the accent fill was 3.74:1 in light and 3.01:1 in dark.
  it("draws key hints in a color that keeps 4.5:1, not faded", () => {
    const faded = Object.entries(sources).flatMap(([file, text]) =>
      text.split("\n").flatMap((line, i) => (/<kbd[^>]*(?:opacity-\d|text-content-tertiary\/\d)/.test(line) ? [`${file}:${i + 1}`] : [])),
    );
    expect(faded).toEqual([]);
  });

  // The kubectl menu's command descriptions at 70% were 3.6:1 in light and 3.7:1 in dark.
  it("draws text in a color that keeps 4.5:1, not faded; a disabled control, an icon or a mark kept from screen readers may be", () => {
    const faded = Object.entries(sources).flatMap(([file, text]) =>
      text.split("\n").flatMap((line, i) =>
        /text-content-(?:tertiary|secondary)\/\d/.test(line) && !/aria-hidden|cursor-not-allowed|<[A-Z]\w* /.test(line) ? [`${file}:${i + 1}`] : []),
    );
    expect(faded).toEqual([]);
  });

  // The dock's recent shells named their cluster in the accent at 60 %, 2.8:1 in light and 3.4:1 in dark.
  it("draws accent text at full strength; a hover may fade it", () => {
    const faded = Object.entries(sources).flatMap(([file, text]) =>
      text.split("\n").flatMap((line, i) => (/(?<![\w:-])text-accent\/\d/.test(line) ? [`${file}:${i + 1}`] : [])),
    );
    expect(faded).toEqual([]);
  });
});
