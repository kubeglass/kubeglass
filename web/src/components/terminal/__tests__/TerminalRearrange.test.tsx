// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Terminal tabs and split panes can be rearranged and resized from their
 * menus as well as by dragging (WCAG 2.5.7).
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { TerminalPaneContainer } from "../TerminalPaneContainer";
import { resizePane } from "../terminalSizes";
import { TerminalTabBar } from "../TerminalTabBar";

// xterm needs a canvas; the panes only need something to stand in for it.
// It counts mounts, as each mount of the real one opens a new shell.
const mounts = vi.hoisted(() => new Map<string, number>());
vi.mock("../Terminal", async () => {
  const { useEffect } = await import("react");
  return {
    Terminal: ({ sessionId }: { sessionId: string }) => {
      useEffect(() => { mounts.set(sessionId, (mounts.get(sessionId) ?? 0) + 1); }, [sessionId]);
      return <div data-testid={`terminal-${sessionId}`} />;
    },
  };
});

const initial = useTerminalStore.getState();

function session(id: string, pinned = false): TerminalSession {
  return { id, label: id, clusterContext: "c", clusterDisplayName: "c", clusterColor: "#888", type: "pod-exec", createdAt: 0, fontSize: 12, pinned };
}

const order = () => useTerminalStore.getState().sessions.map((s) => s.id);

beforeEach(() => {
  useTerminalStore.setState({ sessions: [session("a"), session("b"), session("c")], activeSessionId: "b", layout: "tabs", splitRatios: {}, zoomedPaneId: null });
});

afterEach(() => {
  useTerminalStore.setState(initial, true);
});

describe("resizePane", () => {
  it("grows the first pane of a split by raising the ratio, the second by lowering it", () => {
    expect(resizePane({}, "split-h", 0, 1)).toEqual({ h: 0.6 });
    expect(resizePane({}, "split-h", 1, 1)).toEqual({ h: 0.4 });
    expect(resizePane({ v: 0.6 }, "split-v", 0, -1)).toEqual({ v: 0.5 });
  });

  it("changes a grid pane's row and the split between the rows", () => {
    expect(resizePane({}, "grid", 0, 1)).toEqual({ "gx-top": 0.6, gy: 0.6 });
    expect(resizePane({}, "grid", 3, 1)).toEqual({ "gx-bottom": 0.4, gy: 0.4 });
  });

  it("stops where dragging stops, and says when a pane can't go further", () => {
    expect(resizePane({ h: 0.8 }, "split-h", 0, 1)).toEqual({ h: 0.85 });
    expect(resizePane({ h: 0.85 }, "split-h", 0, 1)).toBeNull();
    expect(resizePane({ h: 0.85 }, "split-h", 1, 1)).toEqual({ h: 0.75 });
    expect(resizePane({ "gx-top": 0.15, gy: 0.5 }, "grid", 1, 1)).toEqual({ gy: 0.6 });
    expect(resizePane({}, "tabs", 0, 1)).toBeNull();
  });
});

describe("TerminalTabBar moving tabs", () => {
  function openContextMenu(id: string) {
    fireEvent.contextMenu(screen.getByRole("tab", { name: `Terminal: ${id}` }));
    return within(screen.getByRole("menu", { name: "Dock tab menu" }));
  }

  it("moves a tab left and right from its context menu", () => {
    render(<TerminalTabBar onNewTerminal={vi.fn()} />);
    fireEvent.click(openContextMenu("b").getByRole("menuitem", { name: "Move left" }));
    expect(order()).toEqual(["b", "a", "c"]);
    fireEvent.click(openContextMenu("a").getByRole("menuitem", { name: "Move right" }));
    expect(order()).toEqual(["b", "c", "a"]);
  });

  it("moves the right tab when a page's own shell comes first in the store, which the tab bar doesn't show", () => {
    useTerminalStore.setState({ sessions: [{ ...session("page-shell"), inline: true }, session("a"), session("b"), session("c")] });
    render(<TerminalTabBar onNewTerminal={vi.fn()} />);
    fireEvent.click(openContextMenu("c").getByRole("menuitem", { name: "Move left" }));
    expect(order()).toEqual(["page-shell", "a", "c", "b"]);
  });

  it("can't move the first tab left or the last right", () => {
    render(<TerminalTabBar onNewTerminal={vi.fn()} />);
    expect(openContextMenu("a").getByRole("menuitem", { name: "Move left" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Close context menu" }));
    expect(openContextMenu("c").getByRole("menuitem", { name: "Move right" })).toHaveProperty("disabled", true);
  });

  it("keeps pinned tabs ahead of the rest", () => {
    useTerminalStore.setState({ sessions: [session("a"), session("p", true), session("c")] });
    render(<TerminalTabBar onNewTerminal={vi.fn()} />);
    // The bar shows p, a, c: a can't pass p, but c can pass a.
    expect(openContextMenu("a").getByRole("menuitem", { name: "Move left" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Close context menu" }));
    fireEvent.click(openContextMenu("c").getByRole("menuitem", { name: "Move left" }));
    expect(useTerminalStore.getState().sessions.filter((s) => !s.pinned).map((s) => s.id)).toEqual(["c", "a"]);
  });

  it("moves the active tab from the menu Shift+F10 opens on it", () => {
    render(<TerminalTabBar onNewTerminal={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole("tab", { selected: true }), { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Move right" }));
    expect(order()).toEqual(["a", "c", "b"]);
  });

  it("closes a tab with Delete, since the tab can't contain a close button", () => {
    render(<TerminalTabBar onNewTerminal={vi.fn()} />);
    const before = order().length;
    fireEvent.keyDown(screen.getByRole("tab", { selected: true }), { key: "Delete" });
    expect(order()).toHaveLength(before - 1);
  });
});

describe("TerminalPaneContainer pane size", () => {
  function openPaneMenu(index: number) {
    fireEvent.click(screen.getAllByRole("button", { name: "Quick terminal actions" })[index]!);
  }

  it("grows and shrinks a pane of a split from its menu, and keeps the menu open", () => {
    useTerminalStore.setState({ layout: "split-h", focusedPaneId: "a" });
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    openPaneMenu(0);
    fireEvent.click(screen.getByRole("button", { name: "Make this pane larger" }));
    expect(useTerminalStore.getState().splitRatios.h).toBe(0.6);
    fireEvent.click(screen.getByRole("button", { name: "Make this pane larger" }));
    fireEvent.click(screen.getByRole("button", { name: "Make this pane smaller" }));
    expect(useTerminalStore.getState().splitRatios.h).toBe(0.6);
  });

  it("grows the second pane by narrowing the first", () => {
    useTerminalStore.setState({ layout: "split-h", focusedPaneId: "b" });
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    openPaneMenu(1);
    fireEvent.click(screen.getByRole("button", { name: "Make this pane larger" }));
    expect(useTerminalStore.getState().splitRatios.h).toBe(0.4);
  });

  it("can't grow a pane past where a divider stops", () => {
    useTerminalStore.setState({ layout: "split-v", splitRatios: { v: 0.85 } });
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    openPaneMenu(0);
    expect(screen.getByRole("button", { name: "Make this pane larger" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Make this pane smaller" })).toHaveProperty("disabled", false);
  });
});

describe("TerminalPaneContainer keeps shells", () => {
  beforeEach(() => mounts.clear());

  it("keeps every terminal mounted through layout changes, zooming and swapping panes", () => {
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    const once = { a: 1, b: 1, c: 1 };
    expect(Object.fromEntries(mounts)).toEqual(once);

    act(() => { useTerminalStore.setState({ layout: "split-h" }); });
    // c isn't in either pane, and still runs.
    expect(screen.getByTestId("terminal-c").isConnected).toBe(true);
    act(() => { useTerminalStore.setState({ layout: "grid" }); });
    act(() => { useTerminalStore.setState({ zoomedPaneId: "b" }); });
    act(() => { useTerminalStore.setState({ zoomedPaneId: null, layout: "split-v" }); });
    act(() => { useTerminalStore.getState().reorderSessions(2, 0); });
    act(() => { useTerminalStore.setState({ layout: "tabs", activeSessionId: "c" }); });
    expect(Object.fromEntries(mounts)).toEqual(once);
  });

  it("shows each pane's own terminal", () => {
    useTerminalStore.setState({ layout: "split-h" });
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    const panes = screen.getAllByRole("group");
    expect(within(panes[0]!).getByTestId("terminal-a")).toBeTruthy();
    expect(within(panes[1]!).getByTestId("terminal-b")).toBeTruthy();
  });

  it("puts the session picked in a pane in that pane, with a page's own shell first in the store", () => {
    useTerminalStore.setState({ sessions: [{ ...session("page-shell"), inline: true }, session("a"), session("b"), session("c")], layout: "split-h" });
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    const second = screen.getAllByRole("group")[1]!;
    fireEvent.click(within(second).getAllByRole("button").find((b) => b.textContent?.trim() === "b")!);
    fireEvent.click(within(second).getAllByRole("button").find((b) => b.textContent?.trim() === "c")!);
    expect(order()).toEqual(["page-shell", "a", "c", "b"]);
  });

  it("marks the pane whose terminal takes focus", () => {
    useTerminalStore.setState({ layout: "split-h", focusedPaneId: "a" });
    render(<TerminalPaneContainer onNewTerminal={vi.fn()} onCloseTerminal={vi.fn()} />);
    fireEvent.focusIn(screen.getByTestId("terminal-b"));
    expect(useTerminalStore.getState().focusedPaneId).toBe("b");
  });
});
