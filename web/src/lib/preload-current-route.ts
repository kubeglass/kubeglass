// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Starts downloading the code of the page in the address bar. main.tsx
 * imports this first, so the download runs while the rest of the app is
 * evaluated, and waits for it before the first render so the page renders
 * in that first pass instead of after a loading state.
 */
import { withoutBase } from "@/lib/base-path";
import { preloadRoute } from "@/pages/routes";

/** Longest the first render waits for the page's code; after that the app renders its loading state, so a slow link doesn't show a blank screen. */
const MAX_WAIT_MS = 400;

const { pathname, search } = window.location;

/** Settles when the current page's code has loaded, failed or taken too long. */
export const currentRouteLoaded: Promise<void> = Promise.race([
  // A failure shows when React renders the page, which loads it again.
  preloadRoute(withoutBase(pathname) + search).catch(() => undefined),
  new Promise<void>((resolve) => setTimeout(resolve, MAX_WAIT_MS)),
]);
