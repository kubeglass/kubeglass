// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Asks before a route change drops unsaved work on an object's page
 * (lib/leave-guard): a navigate() from anywhere (the palette, the go-to
 * keys, an extension's hotkey, a link, a page's own keys) and the browser's
 * Back and Forward. Each page says where on it the new address is, so
 * another tab or view of the page loses only what isn't there. Told to
 * stay, the address stays as it was.
 */
import { useEffect, useRef } from "react";
import { type BlockerFunction, createPath, useBlocker } from "react-router";

import { useLatest } from "@/hooks/useLatest";
import { confirmRouteChange, routeChangeAsks } from "@/lib/leave-guard";

const asks: BlockerFunction = ({ nextLocation }) => routeChangeAsks(nextLocation);

/** For the app as a whole, once: a router has one blocker. */
export function useLeaveBlocker(): void {
  const blocker = useBlocker(asks);
  const latest = useLatest(blocker);
  // One question at a time: Back pressed again while it is open asks nothing more.
  const asking = useRef(false);
  useEffect(() => {
    if (blocker.state !== "blocked" || asking.current) return;
    asking.current = true;
    const to = createPath(blocker.location);
    void confirmRouteChange(blocker.location).then((ok) => {
      asking.current = false;
      const now = latest.current;
      if (now.state !== "blocked") return;
      // The answer was about one address; a way out to another one tried meanwhile stays.
      if (ok && createPath(now.location) === to) now.proceed();
      else now.reset();
    });
  }, [blocker, latest]);
}
