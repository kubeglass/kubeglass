// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { useTerminalStore } from "@/stores/terminalStore";

import { launchDemoWorkspace } from "../demo";

const activateDemoMode = vi.fn();

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  activateDemoMode: () => activateDemoMode(),
}));

function setViewportWide(wide: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) => ({ matches: wide, media: query }) as MediaQueryList,
  );
}

function resetStore() {
  localStorage.clear();
  useTerminalStore.setState(useTerminalStore.getInitialState(), true);
}

describe("launchDemoWorkspace", () => {
  beforeEach(() => {
    resetStore();
    activateDemoMode.mockReset();
    setViewportWide(true);
  });

  it("activates demo mode and seeds demo shells as tabs in a closed panel, over nothing", () => {
    vi.spyOn(Date, "now").mockReturnValue(100);

    launchDemoWorkspace();

    const terminalState = useTerminalStore.getState();
    expect(activateDemoMode).toHaveBeenCalledTimes(1);
    expect(terminalState.layout).toBe("tabs");
    expect(terminalState.isPanelOpen).toBe(false);
    expect(terminalState.sessions).toHaveLength(4);
    expect(terminalState.sessions.map((session) => session.label)).toEqual([
      "api-gateway-7b9f4c6d8-xq2lm",
      "notification-svc-8f7e6d5c4-kl012",
      "prometheus-server-0",
      "Local shell",
    ]);
  });

  it("reuses an existing workspace instead of duplicating demo sessions", () => {
    useTerminalStore.getState().addSession({ id: "existing", label: "Existing session", type: "local-shell" });
    useTerminalStore.getState().setPanelOpen(false);
    useTerminalStore.getState().setLayout("tabs");

    launchDemoWorkspace();

    const terminalState = useTerminalStore.getState();
    expect(terminalState.sessions).toHaveLength(1);
    expect(terminalState.sessions[0]?.label).toBe("Existing session");
    // As it was left.
    expect(terminalState.layout).toBe("tabs");
    expect(terminalState.isPanelOpen).toBe(false);
  });

  it("seeds sessions but keeps the panel closed on narrow screens", () => {
    setViewportWide(false);

    launchDemoWorkspace();

    const terminalState = useTerminalStore.getState();
    expect(terminalState.sessions).toHaveLength(4);
    expect(terminalState.isPanelOpen).toBe(false);
  });
});
