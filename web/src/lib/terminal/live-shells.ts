// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The browser's "Leave site?" prompt while a shell is connected, in the
 * dock or on a pod's Shell tab: closing or reloading the page ends it and
 * whatever runs in it.
 */
import { isDemoMode } from "@/lib/demoMode";
import { holdUnload } from "@/lib/unload-guard";
import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { isShellSession } from "./dock";

/** A connected shell, outside the demo, whose shells are a simulation. */
const live = (sessions: readonly TerminalSession[]) => !isDemoMode() && sessions.some((s) => isShellSession(s) && s.connected);

/** Holds the prompt while a shell is connected, until the returned function runs. */
export function guardLiveShells(): () => void {
  let release: (() => void) | undefined;
  const check = (sessions: readonly TerminalSession[]) => {
    // Soft: the app's own navigations (to the sign-in page) pass it.
    if (live(sessions)) release ??= holdUnload({ soft: true });
    else if (release) {
      release();
      release = undefined;
    }
  };
  check(useTerminalStore.getState().sessions);
  const unsubscribe = useTerminalStore.subscribe((s) => check(s.sessions));
  return () => {
    unsubscribe();
    release?.();
  };
}
