// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useCallback, useSyncExternalStore } from "react";

import { useAppStore } from "@/stores/appStore";

/** Whether the media query matches, kept up to date. */
function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((cb: () => void) => {
    const mql = window.matchMedia(query);
    mql.addEventListener("change", cb);
    return () => mql.removeEventListener("change", cb);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

/** Wide enough for a list and an object side by side, and for the full sidebar: Tailwind's xl. */
const WIDE = "(min-width: 1280px)";

/** Whether the window is at least 1280 px wide (xl). */
export function useWideScreen(): boolean {
  return useMediaQuery(WIDE);
}

/** Whether objects open beside their list: the screen is wide enough and the setting is on. */
export function useDetailPaneEnabled(): boolean {
  const on = useAppStore((s) => s.detailPane);
  return useMediaQuery(WIDE) && on;
}
