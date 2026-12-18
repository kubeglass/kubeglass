// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Each cluster's color, so the top bar tells clusters apart at a glance.
 * The user picks it in Settings › Clusters; until then the name
 * picks one. Production gets no color of its own: red means something is
 * failing everywhere else in KubeGlass. Whoever wants production red picks
 * red for it.
 */
import { useCallback, useMemo } from "react";

import { selectResolvedTheme, useAppStore } from "@/stores/appStore";

export interface ClusterColor {
  /** The pill's background. */
  bg: string;
  /** The pill's border, the stripe above the page and the swatch. */
  border: string;
  /** Text on bg. */
  text: string;
}

const LIGHT_TEXT = "#111827";

const PALETTE = {
  blue: { light: { bg: "#EBF0FE", border: "#3B82F6" }, dark: { bg: "rgba(59, 130, 246, 0.24)", border: "#60A5FA", text: "#DBEAFE" } },
  purple: { light: { bg: "#F0EBFE", border: "#8B5CF6" }, dark: { bg: "rgba(139, 92, 246, 0.24)", border: "#A78BFA", text: "#EDE9FE" } },
  green: { light: { bg: "#E8FAF0", border: "#22C55E" }, dark: { bg: "rgba(34, 197, 94, 0.24)", border: "#4ADE80", text: "#DCFCE7" } },
  orange: { light: { bg: "#FEF1E8", border: "#F97316" }, dark: { bg: "rgba(249, 115, 22, 0.24)", border: "#FB923C", text: "#FFEDD5" } },
  pink: { light: { bg: "#FDEAF2", border: "#EC4899" }, dark: { bg: "rgba(236, 72, 153, 0.24)", border: "#F472B6", text: "#FCE7F3" } },
  cyan: { light: { bg: "#E6F7FA", border: "#06B6D4" }, dark: { bg: "rgba(6, 182, 212, 0.24)", border: "#22D3EE", text: "#CFFAFE" } },
  amber: { light: { bg: "#FEF5E7", border: "#F59E0B" }, dark: { bg: "rgba(245, 158, 11, 0.24)", border: "#FBBF24", text: "#FEF3C7" } },
  emerald: { light: { bg: "#E7F8F2", border: "#10B981" }, dark: { bg: "rgba(16, 185, 129, 0.24)", border: "#34D399", text: "#D1FAE5" } },
  red: { light: { bg: "#FDE8E8", border: "#EF4444" }, dark: { bg: "rgba(239, 68, 68, 0.26)", border: "#F87171", text: "#FEE2E2" } },
  gray: { light: { bg: "#F1F3F5", border: "#6B7280" }, dark: { bg: "rgba(148, 163, 184, 0.2)", border: "#94A3B8", text: "#E2E8F0" } },
} as const;

export type ClusterColorName = keyof typeof PALETTE;

/** The colors to pick from, in the order the picker shows them. */
export const CLUSTER_COLORS = Object.keys(PALETTE) as ClusterColorName[];

/** The colors a name picks from: not red, which reads as failing, and not gray. */
const BY_NAME: ClusterColorName[] = ["blue", "purple", "green", "orange", "pink", "cyan", "amber", "emerald"];

function isClusterColor(v: unknown): v is ClusterColorName {
  return typeof v === "string" && Object.hasOwn(PALETTE, v);
}

/** FNV-1a with a final mix, so names that differ in a few letters (shop-prod-us, shop-prod-eu) differ in color. */
function hash(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x45d9f3b);
  h ^= h >>> 16;
  return h >>> 0;
}

/** The color the name picks when the user hasn't. */
export function colorFromName(name: string): ClusterColorName {
  return BY_NAME[hash(name) % BY_NAME.length]!;
}

export function clusterColorName(name: string, chosen?: string): ClusterColorName {
  return isClusterColor(chosen) ? chosen : colorFromName(name);
}

export function clusterColor(name: string, chosen: string | undefined, dark: boolean): ClusterColor {
  const c = PALETTE[clusterColorName(name, chosen)];
  return dark ? c.dark : { ...c.light, text: LIGHT_TEXT };
}

/** A palette color in the current theme, for swatches. */
export function swatch(name: ClusterColorName, dark: boolean): ClusterColor {
  return dark ? PALETTE[name].dark : { ...PALETTE[name].light, text: LIGHT_TEXT };
}

/** A cluster's color in the current theme; the current cluster's without a name. */
export function useClusterColor(context?: string): ClusterColor {
  const current = useAppStore((s) => s.currentContext);
  const name = context ?? current ?? "";
  // Tests stub the store without marks.
  const chosen = useAppStore((s) => s.clusterMarks?.[name]?.color);
  const dark = useAppStore(selectResolvedTheme) === "dark";
  return useMemo(() => clusterColor(name, chosen, dark), [name, chosen, dark]);
}

/** Any cluster's color in the current theme, for components that draw several clusters (terminal sessions). */
export function useClusterColorOf(): (context: string) => ClusterColor {
  // Tests stub the store without marks.
  const marks = useAppStore((s) => s.clusterMarks);
  const dark = useAppStore(selectResolvedTheme) === "dark";
  return useCallback((context: string) => clusterColor(context, marks?.[context]?.color, dark), [marks, dark]);
}
