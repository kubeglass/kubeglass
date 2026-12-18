// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Closing the tab with two shells open asked nothing: a page reload or a
 * closed tab ends a shell and what runs in it, and the page's own Shell
 * tab doesn't come back.
 */
import { afterEach, describe, expect, it } from "vitest";

import { setDemoMode } from "@/lib/demoMode";
import { leaveForApp, unloadHeld } from "@/lib/unload-guard";
import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { guardLiveShells } from "../live-shells";

const session = (id: string, type: TerminalSession["type"], connected: boolean): TerminalSession => ({
  id, label: id, type, connected, clusterContext: "dev", clusterDisplayName: "dev", clusterColor: "", createdAt: 0, fontSize: 13,
});

const initial = useTerminalStore.getState();
afterEach(() => useTerminalStore.setState(initial, true));

describe("guardLiveShells", () => {
  it("has the browser ask before the page goes while a shell is connected", () => {
    useTerminalStore.setState({ sessions: [session("logs", "pod-logs", true)] });
    const stop = guardLiveShells();
    try {
      expect(unloadHeld()).toBe(false);
      useTerminalStore.setState({ sessions: [session("logs", "pod-logs", true), session("sh", "pod-exec", true)] });
      expect(unloadHeld()).toBe(true);
      useTerminalStore.setState({ sessions: [session("logs", "pod-logs", true), session("sh", "pod-exec", false)] });
      expect(unloadHeld()).toBe(false);
      useTerminalStore.setState({ sessions: [session("local", "local-shell", true)] });
      expect(unloadHeld()).toBe(true);
    } finally {
      stop();
    }
    expect(unloadHeld()).toBe(false);
  });

  // The demo's shell is a simulation: there was nothing to lose, and leaving the demo asked.
  it("doesn't ask in the demo", () => {
    setDemoMode(true);
    useTerminalStore.setState({ sessions: [session("sh", "pod-exec", true)] });
    const stop = guardLiveShells();
    try {
      expect(unloadHeld()).toBe(false);
    } finally {
      stop();
      setDemoMode(false);
    }
  });

  // A session that ran out sent the tab to the sign-in page, and the prompt held it there.
  it("lets the app's own navigations go, but not past edits that aren't applied", async () => {
    const { holdUnload } = await import("@/lib/unload-guard");
    useTerminalStore.setState({ sessions: [session("sh", "pod-exec", true)] });
    const stop = guardLiveShells();
    const prompted = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    try {
      expect(prompted()).toBe(true);
      const edits = holdUnload();
      leaveForApp();
      expect(prompted()).toBe(true);
      edits();
      leaveForApp();
      expect(prompted()).toBe(false);
    } finally {
      stop();
      const { resumeUnloadGuards } = await import("@/lib/unload-guard");
      resumeUnloadGuards();
    }
  });
});
