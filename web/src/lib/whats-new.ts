// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What's new (components/layout/WhatsNewBanner) is for people who used an
 * earlier version. Someone who just installed KubeGlass has nothing for
 * this version to be new against, so their first visit marks its news as
 * seen.
 */
import { APP_VERSION } from "@/lib/app-version";
import { baseScoped } from "@/lib/base-path";

/** Where the version whose What's new was dismissed is kept. */
export const WHATS_NEW_KEY = "kg-whats-new-dismissed";

/** The app store's key (stores/appStore), there once KubeGlass saved anything in this browser. */
const STORE_KEY = "kubeglass-store";

/**
 * On a browser's first visit, marks this version's news as seen. Call it at
 * start, before the stores save anything; a browser with KubeGlass's store
 * or a dismissed What's new from before has used an earlier version.
 */
export function markNewsSeenOnFirstVisit(): void {
  try {
    if (localStorage.getItem(baseScoped(STORE_KEY)) === null && localStorage.getItem(baseScoped(WHATS_NEW_KEY)) === null) {
      localStorage.setItem(baseScoped(WHATS_NEW_KEY), APP_VERSION);
    }
  } catch {
    // Blocked storage: the banner can't be dismissed for good either.
  }
}
