// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

/**
 * Keeps the focus on the page when the tab changes under it: a key that
 * switches the tab from outside the tab bar (l or y on the list beside a
 * side pane) unmounts what had the focus in the old tab's panel, and the
 * focus fell to the page's body. It goes to the new tab instead, whose
 * button has the id TabBar gives it.
 */
export function useTabFocusKept(panel: RefObject<HTMLElement | null>, activeTab: string): void {
  const inPanel = useRef(false);
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      inPanel.current = e.target instanceof Node && !!panel.current?.contains(e.target);
    };
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  }, [panel]);
  useLayoutEffect(() => {
    if (!inPanel.current) return;
    const now = document.activeElement;
    if (now && now !== document.body && now.isConnected) return;
    document.getElementById(`tab-${activeTab}`)?.focus();
  }, [activeTab]);
}
