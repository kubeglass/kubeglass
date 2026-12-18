// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { createContext, use } from "react";

/**
 * When a page is rendered inside a hub (Infrastructure, Observe, Govern, Extend),
 * the hub provides this context so child pages can suppress their own chrome
 * (header, subtitle, breadcrumb, RelatedFeatures) to avoid double-headers.
 */
export const HubContext = createContext(false);

/** Returns `true` when the current component is rendered inside a hub page tab panel. */
export function useIsInsideHub(): boolean {
  return use(HubContext);
}
