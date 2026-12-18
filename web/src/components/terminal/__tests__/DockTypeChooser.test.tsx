// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Open in the dock, while the empty dock offered its New tab chooser,
 * added the tab under the chooser, which stayed over it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askNewTab, useTerminalStore } from "@/stores/terminalStore";

vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: vi.fn(() => new Promise(() => {})) } }));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), useClusterInfo: () => ({ data: undefined }), useNodes: () => ({ data: [] }) }));
vi.mock("@/hooks/security/usePermissions", () => ({ useNodeShellEnabled: () => false, useShellsOffReason: () => undefined }));
vi.mock("@/hooks/ui/useTerminalShortcuts", () => ({ useTerminalShortcuts: () => undefined }));
// The panes are left out; the overlays it holds, the chooser among them, are drawn.
vi.mock("../TerminalPaneContainer", () => ({ TerminalPaneContainer: ({ children }: { children?: ReactNode }) => <>{children}</> }));
vi.mock("../TerminalToolbar", () => ({ TerminalToolbar: () => null }));
vi.mock("../TerminalStatusBar", () => ({ TerminalStatusBar: () => null }));

import { TerminalPanel } from "../TerminalPanel";

const initial = useTerminalStore.getState();
const renderDock = () => render(
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><TerminalPanel /></MemoryRouter>
  </QueryClientProvider>,
);

describe("the empty dock's New tab chooser", () => {
  beforeEach(() => {
    useTerminalStore.setState({ sessions: [], activeSessionId: null, pendingExecRequest: null, isPanelOpen: true });
  });
  afterEach(() => useTerminalStore.setState(initial, true));

  it("goes when a tab arrives from a page", async () => {
    renderDock();
    expect(await screen.findByRole("group", { name: "New tab" })).toBeInTheDocument();
    act(() => useTerminalStore.getState().requestPodLogs("production", "api-gateway-x"));
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
    expect(screen.queryByRole("group", { name: "New tab" })).toBeNull();
  });

  it("stays when the user asked for it", async () => {
    renderDock();
    await screen.findByRole("group", { name: "New tab" });
    act(() => askNewTab());
    expect(screen.getByRole("dialog", { name: "New tab" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "New tab" })).toHaveAttribute("data-holds-no-change");
    act(() => useTerminalStore.getState().requestPodLogs("production", "api-gateway-x"));
    expect(screen.getByRole("dialog", { name: "New tab" })).toBeInTheDocument();
  });
});
