// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Which views with keys of their own are on screen: a list, an object's
 * page, a log viewer, the map, the clusters page, the dock. Each registers
 * while it is shown (useKeyView), so the shortcut list (?) shows their
 * keys first, under "On this page".
 */
import { useEffect, useSyncExternalStore } from "react";

import type { KeySection } from "@/lib/extension-keys";

/** The sections a view can have, most specific first: the order "On this page" lists them in. */
export const VIEW_SECTIONS: readonly Exclude<KeySection, "general">[] = ["logs", "map", "lists", "pages", "clusters", "terminal"];

type ViewSection = (typeof VIEW_SECTIONS)[number];

const counts = new Map<ViewSection, number>();
const listeners = new Set<() => void>();
let shown: readonly ViewSection[] = [];

function changed() {
  shown = VIEW_SECTIONS.filter((s) => (counts.get(s) ?? 0) > 0);
  for (const l of listeners) l();
}

/** Says the view's keys apply while it is mounted and active. */
export function useKeyView(section: ViewSection, active = true) {
  useEffect(() => {
    if (!active) return;
    counts.set(section, (counts.get(section) ?? 0) + 1);
    changed();
    return () => {
      counts.set(section, Math.max(0, (counts.get(section) ?? 1) - 1));
      changed();
    };
  }, [section, active]);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The views on screen, in VIEW_SECTIONS's order. */
export function useKeyViews(): readonly ViewSection[] {
  return useSyncExternalStore(subscribe, () => shown, () => shown);
}

/** The view the focus is in, whose keys come first. */
export function viewAtFocus(el: Element | null): ViewSection | undefined {
  if (!el) return undefined;
  if (el.closest(".terminal-panel-frame")) return "terminal";
  if (el.closest("[data-log-viewer]")) return "logs";
  if (el.closest("[data-map-canvas]")) return "map";
  if (el.closest("[role=grid], [role=treegrid]")) return "lists";
  return undefined;
}
