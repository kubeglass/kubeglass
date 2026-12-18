// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The dock's container picker is for a pod of the cluster it opened on;
 * picked after a switch, the shell opened on the pod of that name in the
 * other cluster. It and the node picker only pick: the palette and the
 * cluster switcher may open over them.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { changeDialogOpen } from "@/lib/key-scope";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  apiClient: { get: vi.fn(async () => ({ data: { metadata: { name: "web-1" }, spec: { containers: [{ name: "app" }, { name: "proxy" }] } } })) },
}));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), useClusterInfo: () => ({ data: undefined }), useNodes: () => ({ data: [] }) }));
const nodeShell = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/hooks/security/usePermissions", () => ({ useNodeShellEnabled: () => nodeShell.enabled, useShellsOffReason: () => undefined }));
vi.mock("@/hooks/ui/useTerminalShortcuts", () => ({ useTerminalShortcuts: () => undefined }));
vi.mock("../TerminalPaneContainer", () => ({ TerminalPaneContainer: ({ children }: { children?: ReactNode }) => <>{children}</> }));
vi.mock("../TerminalToolbar", () => ({ TerminalToolbar: () => null }));
vi.mock("../TerminalStatusBar", () => ({ TerminalStatusBar: () => null }));

import { TerminalPanel } from "../TerminalPanel";

const initial = useTerminalStore.getState();

describe("the dock's container picker", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "prod" });
    nodeShell.enabled = false;
    useTerminalStore.setState({ sessions: [], activeSessionId: null, pendingExecRequest: null, isPanelOpen: true });
  });
  afterEach(() => useTerminalStore.setState(initial, true));

  it("goes when the tab switches cluster", async () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><TerminalPanel /></MemoryRouter></QueryClientProvider>);
    act(() => useTerminalStore.getState().requestPodExec("shop", "web-1"));
    expect(await screen.findByRole("dialog", { name: "Container picker" })).toBeInTheDocument();
    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    expect(screen.queryByRole("dialog", { name: "Container picker" })).toBeNull();
  });

  const renderDock = () => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><TerminalPanel /></MemoryRouter></QueryClientProvider>);

  it("holds no change, so the palette and the cluster switcher open over it", async () => {
    renderDock();
    act(() => useTerminalStore.getState().requestPodExec("shop", "web-1"));
    expect(await screen.findByRole("dialog", { name: "Container picker" })).toBeInTheDocument();
    expect(changeDialogOpen()).toBe(false);
  });

  it("puts the focus on the first container, where Enter opens it", async () => {
    renderDock();
    act(() => useTerminalStore.getState().requestPodExec("shop", "web-1"));
    await screen.findByRole("dialog", { name: "Container picker" });
    await waitFor(() => expect(screen.getByRole("button", { name: /^app/ })).toHaveFocus());
  });

  it("has a node picker that holds no change either", () => {
    nodeShell.enabled = true;
    renderDock();
    fireEvent.click(screen.getByRole("option", { name: /Node shell/ }));
    expect(screen.getByRole("dialog", { name: "Node picker" })).toBeInTheDocument();
    expect(changeDialogOpen()).toBe(false);
  });
});
