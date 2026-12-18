// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The dock's pickers cover the dock only, so an Esc on the page above it is
 * the page's. Every Esc in the window closed them: clearing the list's
 * filter closed the picker too, and so did the Esc that closed the shortcut
 * list opened over one, leaving the focus on nothing.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeyboardShortcuts } from "@/components/dialogs/KeyboardShortcuts";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  apiClient: { get: vi.fn(async () => ({ data: { metadata: { name: "web-1" }, spec: { containers: [{ name: "app" }, { name: "proxy" }] } } })) },
}));
vi.mock("@/hooks/kube-query", async (orig) => ({
  ...(await orig<object>()),
  useClusterInfo: () => ({ data: undefined }),
  useNodes: () => ({ data: [] }),
  useContexts: () => ({ data: [{ name: "prod", isCurrent: true }] }),
  usePods: () => ({ data: [{ metadata: { name: "api-0", namespace: "shop" }, spec: { containers: [{ name: "app" }] }, status: { phase: "Running" } }] }),
}));
vi.mock("@/hooks/security/usePermissions", () => ({ useNodeShellEnabled: () => false, useShellsOffReason: () => undefined }));
vi.mock("@/hooks/ui/useTerminalShortcuts", async (orig) => ({ ...(await orig<object>()), useTerminalShortcuts: () => undefined }));
vi.mock("../TerminalPaneContainer", () => ({ TerminalPaneContainer: ({ children }: { children?: ReactNode }) => <>{children}</> }));
vi.mock("../TerminalToolbar", () => ({ TerminalToolbar: () => null }));
vi.mock("../TerminalStatusBar", () => ({ TerminalStatusBar: () => null }));

import { PodPicker } from "../PodPicker";
import { TerminalPanel } from "../TerminalPanel";

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;

const initial = useTerminalStore.getState();
const queries = (ui: ReactNode) => <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>;

beforeEach(() => {
  useAppStore.setState({ currentContext: "prod" });
  useTerminalStore.setState({ sessions: [], activeSessionId: null, pendingExecRequest: null, isPanelOpen: true });
});
afterEach(() => {
  useAppStore.getState().setShortcutsModalOpen(false);
  useTerminalStore.setState(initial, true);
});

describe("the dock's pickers and Esc", () => {
  it("keep the container picker open on an Esc from the page, and close it on one from inside", async () => {
    render(queries(<><input aria-label="Filter Deployments" /><TerminalPanel /></>));
    act(() => useTerminalStore.getState().requestPodExec("shop", "web-1"));
    const picker = await screen.findByRole("dialog", { name: "Container picker" });
    fireEvent.keyDown(screen.getByLabelText("Filter Deployments"), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Container picker" })).toBeInTheDocument();
    fireEvent.keyDown(picker.querySelector("button")!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Container picker" })).toBeNull();
  });

  it("keep the pod picker, and the focus in it, when the Esc closes the shortcut list opened over it", () => {
    const onClose = vi.fn();
    render(queries(<><PodPicker visible namespace="shop" onClose={onClose} onSelectPod={() => {}} /><KeyboardShortcuts /></>));
    const pod = screen.getByRole("button", { name: /api-0/ });
    pod.focus();
    act(() => useAppStore.getState().setShortcutsModalOpen(true));
    const list = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(list.contains(document.activeElement)).toBe(true);
    act(() => { fireEvent.keyDown(document.activeElement!, { key: "Escape" }); });
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(pod).toHaveFocus();
  });
});
