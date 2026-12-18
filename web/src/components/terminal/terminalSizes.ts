// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Terminal sizes. Dragging a terminal's edge or a divider between panes sets
 * any size; the sizes here are what the terminal's menus offer instead, so
 * terminals can be resized with a click or a tap too (WCAG 2.5.7).
 */
import { t } from "@/i18n";
import type { TerminalLayout } from "@/types/terminal";

export type TerminalSize = "small" | "medium" | "large";

export const TERMINAL_SIZES: TerminalSize[] = ["small", "medium", "large"];

export function terminalSizeLabel(size: TerminalSize): string {
  if (size === "small") return t("terminalHeight.small");
  if (size === "medium") return t("terminalHeight.medium");
  return t("terminalHeight.large");
}

// ─── The dock at the bottom of the window ────────────────────────────────────

export const MIN_PANEL_HEIGHT = 120;

/** The panel can cover all of the window but its top 100 px. */
export function maxPanelHeight(): number {
  return window.innerHeight - 100;
}

export function clampPanelHeight(height: number): number {
  return Math.min(Math.max(height, MIN_PANEL_HEIGHT), maxPanelHeight());
}

/** The share of the window each size of panel takes. */
const PANEL_SHARE: Record<TerminalSize, number> = { small: 0.25, medium: 0.4, large: 0.6 };

export function panelHeightFor(size: TerminalSize): number {
  return clampPanelHeight(Math.round(window.innerHeight * PANEL_SHARE[size]));
}

/** The size a panel height is, or null when it was dragged to another. */
export function panelSizeOf(height: number): TerminalSize | null {
  return TERMINAL_SIZES.find((size) => Math.abs(panelHeightFor(size) - height) <= 1) ?? null;
}

// ─── The terminal on a pod's Shell tab ───────────────────────────────────────

/** It sits in the page, which scrolls, so its sizes are fixed. */
export const INLINE_MIN_HEIGHT = 200;
export const INLINE_MAX_HEIGHT = 900;
export const INLINE_HEIGHTS: Record<TerminalSize, number> = { small: 400, medium: 600, large: INLINE_MAX_HEIGHT };

// ─── Panes in a split or grid ────────────────────────────────────────────────

/** How far a pane's menu grows or shrinks it, as a share of the split. */
const PANE_STEP = 0.1;
/** A divider stops this close to either side, whether dragged or not. */
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

/**
 * The split ratios a pane's size depends on, each with the way it moves when
 * the pane grows. A ratio is the first pane's share, so the second pane
 * grows as it falls. A grid has a ratio per row and one between the rows.
 */
function paneRatios(layout: TerminalLayout, pane: number): Array<[key: string, sign: 1 | -1]> {
  const first = pane % 2 === 0 ? 1 : -1;
  if (layout === "split-h") return [["h", first]];
  if (layout === "split-v") return [["v", first]];
  if (layout === "grid") return [[pane < 2 ? "gx-top" : "gx-bottom", first], ["gy", pane < 2 ? 1 : -1]];
  return [];
}

/**
 * The ratios that change when a pane grows (1) or shrinks (-1) by a step, or
 * null when it can't go further. A ratio not set yet is an even split.
 */
export function resizePane(
  ratios: Record<string, number>,
  layout: TerminalLayout,
  pane: number,
  grow: 1 | -1,
): Record<string, number> | null {
  const changed: Record<string, number> = {};
  for (const [key, sign] of paneRatios(layout, pane)) {
    const now = ratios[key] ?? 0.5;
    const next = Math.round(Math.min(Math.max(now + sign * grow * PANE_STEP, MIN_SPLIT_RATIO), MAX_SPLIT_RATIO) * 100) / 100;
    if (next !== now) changed[key] = next;
  }
  return Object.keys(changed).length > 0 ? changed : null;
}
