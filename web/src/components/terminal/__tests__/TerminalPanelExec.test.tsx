// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A shell asked for from a page (requestPodExec) opens one dock tab. The
 * dock mounts with the request already waiting, so in development React
 * runs its effects twice; in production once.
 */
import { act, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { detailKeyOf } from "@/components/detail/detailKeys";
import { focusOnConnect, useTerminalStore } from "@/stores/terminalStore";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));
vi.mock("@/hooks/kube-query", () => ({ useClusterInfo: () => ({ data: undefined }), useNodes: () => ({ data: [] }) }));
vi.mock("@/hooks/security/usePermissions", () => ({ useNodeShellEnabled: () => false, useShellsOffReason: () => undefined }));
vi.mock("@/hooks/ui/useTerminalShortcuts", () => ({ useTerminalShortcuts: () => undefined }));
vi.mock("../TerminalPaneContainer", () => ({ TerminalPaneContainer: () => null }));
vi.mock("../TerminalToolbar", () => ({ TerminalToolbar: () => null }));
vi.mock("../TerminalStatusBar", () => ({ TerminalStatusBar: () => null }));

import { TerminalPanel } from "../TerminalPanel";

const initial = useTerminalStore.getState();
const shells = () => useTerminalStore.getState().sessions.filter((s) => s.pod === "web-1");

beforeEach(() => {
  useTerminalStore.setState({ sessions: [], activeSessionId: null, pendingExecRequest: null, isPanelOpen: false });
});
afterEach(() => {
  useTerminalStore.setState(initial, true);
  get.mockReset();
});

describe("a shell asked for from a page", () => {
  it("opens one tab when the dock mounts in StrictMode with it waiting", () => {
    useTerminalStore.getState().requestPodExec("shop", "web-1", "app");
    render(<StrictMode><TerminalPanel /></StrictMode>);
    expect(shells().map((s) => s.container)).toEqual(["app"]);
    expect(useTerminalStore.getState().pendingExecRequest).toBeNull();
  });

  it("opens one tab in StrictMode when the pod says which container", async () => {
    get.mockResolvedValue({ data: { spec: { containers: [{ name: "app" }] } } });
    useTerminalStore.getState().requestPodExec("shop", "web-1");
    await act(async () => { render(<StrictMode><TerminalPanel /></StrictMode>); });
    expect(shells()).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("opens one tab without StrictMode, as in production", () => {
    useTerminalStore.getState().requestPodExec("shop", "web-1", "app");
    render(<TerminalPanel />);
    expect(shells()).toHaveLength(1);
  });

  it("opens a second tab when the same shell is asked for again", () => {
    render(<StrictMode><TerminalPanel /></StrictMode>);
    act(() => useTerminalStore.getState().requestPodExec("shop", "web-1", "app"));
    act(() => useTerminalStore.getState().requestPodExec("shop", "web-1", "app"));
    expect(shells()).toHaveLength(2);
    // Each its own tab, even when asked for in the same millisecond.
    expect(new Set(shells().map((s) => s.id)).size).toBe(2);
  });
});

describe("the dock and the keyboard", () => {
  it("gives a shell asked for from a page the keyboard when it connects, and not a tab restored from the last visit", () => {
    useTerminalStore.setState({ sessions: [{ id: "restored", label: "web-0", clusterContext: "c", clusterDisplayName: "c", clusterColor: "#888", type: "pod-exec", createdAt: 0, fontSize: 12 }] });
    useTerminalStore.getState().requestPodExec("shop", "web-1", "app");
    render(<TerminalPanel />);
    expect(focusOnConnect.has(shells()[0]!.id)).toBe(true);
    expect(focusOnConnect.has("restored")).toBe(false);
  });

  it("keeps the page's single keys off while the focus is in it", () => {
    useTerminalStore.setState({ isPanelOpen: true });
    const { container } = render(<TerminalPanel />);
    const inside = document.createElement("button");
    container.querySelector(".terminal-panel-frame")!.append(inside);
    inside.focus();
    expect(detailKeyOf(new KeyboardEvent("keydown", { key: "e" }))).toBeUndefined();
    inside.remove();
  });
});
