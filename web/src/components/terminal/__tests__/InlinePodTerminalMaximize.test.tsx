// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Esc restores a maximized Shell tab, and never takes the object page up to
 * its list, which closed the shell. In Safari and Firefox on a Mac a click
 * on Maximize left the focus on the page around the terminal (they don't
 * focus a clicked button; jsdom doesn't either), where Esc meant "up"; in
 * Chrome the focus stayed on Restore size, where Esc did nothing at all.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { flushSync } from "react-dom";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { detailKeyOf } from "@/components/detail/detailKeys";
import { useTerminalStore } from "@/stores/terminalStore";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("../Terminal", () => ({
  Terminal: () => (
    <div data-testid="shell">
      <div className="xterm"><textarea aria-label="shell input" /></div>
      <input aria-label="Find in the shell" />
    </div>
  ),
}));

import { InlinePodTerminal } from "../InlinePodTerminal";

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;

const pod = { data: { metadata: { name: "web-1", namespace: "shop" }, spec: { containers: [{ name: "app" }] }, status: { containerStatuses: [{ name: "app", ready: true, state: { running: {} } }] } } };

async function maximized() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <main tabIndex={-1} aria-label="Page content"><InlinePodTerminal namespace="shop" podName="web-1" /></main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByTestId("shell");
  screen.getByRole("main").focus();
  // A mouse's click, as Safari and Firefox on a Mac send it: the press, then
  // the click, with no focus on the button.
  const button = screen.getByRole("button", { name: "Maximize" });
  fireEvent.pointerDown(button, { pointerType: "mouse" });
  fireEvent.mouseDown(button);
  fireEvent.pointerUp(button, { pointerType: "mouse" });
  fireEvent.mouseUp(button);
  fireEvent.click(button);
  return screen.getByRole("button", { name: "Restore size" });
}

const esc = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });

beforeEach(() => {
  api.get = vi.fn().mockResolvedValue(pod);
  useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
});

describe("a maximized Shell tab", () => {
  it("keeps the focus on Restore size after a click on Maximize", async () => {
    const restore = await maximized();
    expect(restore).toHaveFocus();
  });

  it("restores its size on Esc from the page around it, and the page doesn't go up", async () => {
    await maximized();
    const main = screen.getByRole("main");
    main.focus();
    const press = esc();
    expect(detailKeyOf(press)).toBeUndefined();
    act(() => { main.dispatchEvent(press); });
    expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
  });

  it("restores its size on Esc from its toolbar", async () => {
    const restore = await maximized();
    restore.focus();
    act(() => { restore.dispatchEvent(esc()); });
    expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
  });

  // Esc there closes the field's own search or new command first.
  it("keeps its size on an Esc in a field of its own", async () => {
    await maximized();
    const field = screen.getByLabelText("Find in the shell");
    field.focus();
    act(() => { field.dispatchEvent(esc()); });
    expect(screen.getByRole("button", { name: "Restore size" })).toBeInTheDocument();
  });

  // A browser renders between the menu's Esc listener (on the document) and
  // the shell's (on the window); jsdom doesn't, so this listener does it.
  it("closes its More menu on Esc and stays maximized, with a render in between", async () => {
    const restore = await maximized();
    fireEvent.click(screen.getByRole("button", { name: "More terminal actions" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const render = () => { flushSync(() => {}); };
    document.addEventListener("keydown", render);
    try {
      act(() => { (screen.getAllByRole("menuitem")[0] ?? restore).dispatchEvent(esc()); });
    } finally {
      document.removeEventListener("keydown", render);
    }
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: "Restore size" })).toBeInTheDocument();
  });

  // Over the page, Tab went on to the page it covers.
  it("keeps Tab round its own controls", async () => {
    const restore = await maximized();
    const root = restore.closest<HTMLElement>("[data-covers-page]")!;
    const collapse = screen.getByRole("button", { name: "Collapse terminal" });
    collapse.focus();
    fireEvent.keyDown(collapse, { key: "Tab" });
    expect(root.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(collapse);
    const first = document.activeElement as HTMLElement;
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(collapse).toHaveFocus();
    screen.getByRole("main").focus();
    fireEvent.keyDown(screen.getByRole("main"), { key: "Tab" });
    expect(root.contains(document.activeElement)).toBe(true);
  });

  // The shell keeps Tab and Esc; Ctrl+Shift+Up (⌘↑ on a Mac) leaves it for the toolbar, where Esc restores the size.
  it("leaves the shell for its toolbar on Ctrl+Shift+Up, off a Mac", async () => {
    await maximized();
    const input = screen.getByLabelText("shell input");
    input.focus();
    const press = new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(press); });
    expect(press.defaultPrevented).toBe(true);
    expect(screen.getByRole("toolbar").contains(document.activeElement)).toBe(true);
    // The keyboard's focus shows the button's tooltip, which the first Esc hides.
    act(() => { document.activeElement!.dispatchEvent(esc()); });
    expect(screen.getByRole("button", { name: "Restore size" })).toBeInTheDocument();
    act(() => { document.activeElement!.dispatchEvent(esc()); });
    expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
  });

  it("leaves Esc to the shell while the shell has the focus", async () => {
    await maximized();
    const input = screen.getByLabelText("shell input");
    input.focus();
    act(() => { input.dispatchEvent(esc()); });
    expect(screen.getByRole("button", { name: "Restore size" })).toBeInTheDocument();
  });
});
