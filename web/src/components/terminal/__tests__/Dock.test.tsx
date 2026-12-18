// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The dock: tabs with shells, logs and YAML, how they close, and broadcast
 * to the shells picked.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";
import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { BroadcastIndicator } from "../BroadcastMode";
import { closeAllDockTabs, closeDockTab, setDockTabUnsaved } from "../dockTabs";
import { TerminalPaneContainer } from "../TerminalPaneContainer";
import { TerminalTabBar } from "../TerminalTabBar";

vi.mock("../Terminal", () => ({ Terminal: ({ sessionId }: { sessionId: string }) => <div data-testid={`shell-${sessionId}`} /> }));
vi.mock("../DockLogs", () => ({ DockLogs: ({ session }: { session: TerminalSession }) => <div data-testid={`logs-${session.id}`} /> }));
vi.mock("../DockYaml", () => ({ DockYaml: ({ session }: { session: TerminalSession }) => <div data-testid={`yaml-${session.id}`} /> }));

const initial = useTerminalStore.getState();

function tab(id: string, type: TerminalSession["type"], extra: Partial<TerminalSession> = {}): TerminalSession {
  return { id, label: id, clusterContext: "c", clusterDisplayName: "c", clusterColor: "#888", type, createdAt: 0, fontSize: 12, disconnected: true, ...extra };
}

beforeEach(() => {
  useTerminalStore.setState({
    sessions: [tab("sh", "pod-exec"), tab("lg", "pod-logs"), tab("ym", "yaml-edit", { object: { kind: "Deployment", plural: "deployments", group: "apps", namespace: "shop", name: "web" } })],
    activeSessionId: "sh",
    layout: "grid",
    zoomedPaneId: null,
    broadcastMode: false,
    broadcastTargets: [],
  });
});
afterEach(() => {
  for (const id of ["sh", "lg", "ym"]) setDockTabUnsaved(id, false);
  useTerminalStore.setState(initial, true);
});

describe("the dock's tabs", () => {
  it("show a shell, logs or a YAML editor, by what each tab is", () => {
    render(<TerminalPaneContainer onNewTerminal={() => {}} onCloseTerminal={() => {}} />);
    expect(screen.getByTestId("shell-sh")).toBeInTheDocument();
    expect(screen.getByTestId("logs-lg")).toBeInTheDocument();
    expect(screen.getByTestId("yaml-ym")).toBeInTheDocument();
    // Search and clear are a shell's, in its pane only.
    const shellPane = screen.getByRole("group", { name: /sh/ });
    expect(within(shellPane).getByRole("button", { name: "Search terminal" })).toBeInTheDocument();
    const logsPane = screen.getByRole("group", { name: /lg/ });
    expect(within(logsPane).queryByRole("button", { name: "Search terminal" })).toBeNull();
  });

  it("are named by what they show, and only shells say they are disconnected", () => {
    useTerminalStore.setState({ layout: "tabs" });
    render(<TerminalTabBar onNewTerminal={() => {}} />);
    const shell = screen.getByRole("tab", { name: "Terminal: sh" });
    expect(within(shell).getByLabelText("Disconnected")).toBeInTheDocument();
    const logs = screen.getByRole("tab", { name: "Logs: lg" });
    expect(within(logs).queryByLabelText("Disconnected")).toBeNull();
    expect(screen.getByRole("tab", { name: "YAML: ym" })).toBeInTheDocument();
  });

  it("bring the active tab into view, so a narrow dock shows the tab it is on", () => {
    useTerminalStore.setState({ layout: "tabs" });
    const into = vi.fn();
    const was = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = into;
    try {
      render(<TerminalTabBar onNewTerminal={() => {}} />);
      expect(into.mock.contexts.at(-1)).toBe(screen.getByRole("tab", { name: "Terminal: sh" }));
      act(() => useTerminalStore.getState().setActiveSession("ym"));
      expect(into.mock.contexts.at(-1)).toBe(screen.getByRole("tab", { name: "YAML: ym" }));
      expect(into).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
    } finally {
      Element.prototype.scrollIntoView = was;
    }
  });

  it("YAML tabs have no Duplicate, so two editors never apply over each other", () => {
    useTerminalStore.setState({ layout: "tabs" });
    render(<TerminalTabBar onNewTerminal={() => {}} />);
    fireEvent.contextMenu(screen.getByRole("tab", { name: "YAML: ym" }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Duplicate" })).toBeNull();
  });
});

describe("closeDockTab", () => {
  it("closes a tab at once, and keeps a pinned one", async () => {
    await act(() => closeDockTab("lg"));
    expect(useTerminalStore.getState().sessions.map((s) => s.id)).toEqual(["sh", "ym"]);
    useTerminalStore.getState().togglePinSession("sh");
    await expect(closeDockTab("sh")).resolves.toBe(false);
    expect(useTerminalStore.getState().sessions).toHaveLength(2);
  });

  it("asks first when its YAML has edits that aren't applied, and the page asks before it unloads", async () => {
    render(<ConfirmProvider />);
    setDockTabUnsaved("ym", true);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    let closed = closeDockTab("ym");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await expect(closed).resolves.toBe(false);
    expect(useTerminalStore.getState().sessions.some((s) => s.id === "ym")).toBe(true);

    closed = closeDockTab("ym");
    fireEvent.click(await screen.findByRole("button", { name: "Close and drop the edits" }));
    await expect(closed).resolves.toBe(true);
    expect(useTerminalStore.getState().sessions.some((s) => s.id === "ym")).toBe(false);
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("closeAllDockTabs (the palette's >clear all terminals)", () => {
  it("closes the dock's tabs but the pinned ones, asks for a YAML tab's edits, and leaves a page's own shell", async () => {
    render(<ConfirmProvider />);
    useTerminalStore.setState({ sessions: [tab("page", "pod-exec", { inline: true }), tab("pin", "pod-exec", { pinned: true }), ...useTerminalStore.getState().sessions] });
    setDockTabUnsaved("ym", true);
    const done = closeAllDockTabs();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await act(() => done);
    expect(useTerminalStore.getState().sessions.map((s) => s.id)).toEqual(["page", "pin", "ym"]);
  });
});

describe("broadcast", () => {
  it("picks its shells: on, the toolbar says how many and its menu takes them out and in", () => {
    useTerminalStore.setState({ sessions: [tab("a", "pod-exec"), tab("b", "local-shell"), tab("lg", "pod-logs")] });
    useTerminalStore.getState().setBroadcastMode(true);
    render(<BroadcastIndicator />);
    fireEvent.click(screen.getByRole("button", { name: /Broadcast to 2 shells/ }));
    const menu = screen.getByRole("menu", { name: "Shells to broadcast to" });
    // Logs take no input, so they aren't offered.
    expect(within(menu).getAllByRole("menuitemcheckbox").map((m) => m.textContent)).toEqual(["a", "b"]);
    fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "b" }));
    expect(useTerminalStore.getState().broadcastTargets).toEqual(["a"]);
    expect(screen.getByRole("button", { name: /Broadcast to 1 shell$/ })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "All shells" }));
    expect(useTerminalStore.getState().broadcastTargets).toEqual(["a", "b"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Stop broadcasting" }));
    expect(useTerminalStore.getState().broadcastMode).toBe(false);
  });
});
