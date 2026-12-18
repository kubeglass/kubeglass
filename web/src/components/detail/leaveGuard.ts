// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How the parts of an object's page report work that leaving would lose:
 * the values editor's unsaved changes, the Files view's transfers, the YAML
 * tab's edits. Each calls useLeaveGuard while it has some, saying where it
 * lives; the page (ResourceDetailPage) passes it on to the app's list of
 * such work (lib/leave-guard), so the page asks before a tab change, a page
 * key, a link or Esc takes the user away from there, and the rest of the
 * app asks before it closes the page.
 */
import { createContext, use, useEffect, useId } from "react";

import { useLatest } from "@/hooks/useLatest";
import type { LeaveGuard } from "@/lib/leave-guard";

/** Notes a part's guard, or that it has none any more. */
export type RegisterLeaveGuard = (id: string, guard: LeaveGuard | null) => void;

export const LeaveGuardContext = createContext<RegisterLeaveGuard | null>(null);

/**
 * Reports guard to the page while it is set, and that it is gone when it
 * isn't or the part unmounts. Outside a page that asks, it does nothing.
 */
export function useLeaveGuard(guard: LeaveGuard | null): void {
  const register = use(LeaveGuardContext);
  const id = useId();
  const latest = useLatest(guard);
  // The guard's own words and place, so a new object with the same ones doesn't report again.
  const key = guard ? JSON.stringify(guard) : "";
  useEffect(() => {
    if (!register || !key) return;
    register(id, { ...(JSON.parse(key) as LeaveGuard), onDiscard: () => latest.current?.onDiscard?.() });
    return () => register(id, null);
  }, [register, id, key, latest]);
}
