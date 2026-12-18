// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The phone's menu drawer let Tab out under itself, onto controls it
 * covers, and Esc left the focus on nothing.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const view = vi.hoisted(() => ({ mobile: true, wide: false }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useDashboardSummary: () => ({ data: undefined, isPlaceholderData: false }),
}));
vi.mock("@/hooks/ui/useMediaQuery", async (orig) => ({ ...(await orig<object>()), useWideScreen: () => view.wide }));
vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => view.mobile }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: vi.fn(() => new Promise(() => {})) } }));

import { SIDEBAR_MENU_BUTTON_ID } from "@/components/layout/Sidebar";
import { Sidebar } from "@/components/layout/Sidebar";
import { useAppStore } from "@/stores/appStore";

function renderShell() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Sidebar />
        <button type="button" id={SIDEBAR_MENU_BUTTON_ID}>Open menu</button>
        <button type="button">Namespace</button>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the sidebar over the page", () => {
  beforeEach(() => {
    view.mobile = true;
    view.wide = false;
    useAppStore.setState({ sidebarChoice: null, sidebarOpen: false });
    // jsdom lays nothing out; the trap takes only controls on screen.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  });
  afterEach(() => vi.restoreAllMocks());

  it("is a dialog that keeps the keyboard in it, and gives the focus back to the menu button on Esc", () => {
    renderShell();
    screen.getByRole("button", { name: "Open menu" }).focus();
    act(() => { useAppStore.setState({ sidebarOpen: true }); });
    const drawer = screen.getByRole("dialog", { name: "Main navigation" });
    expect(drawer).toHaveAttribute("aria-modal", "true");
    // It holds no change: the palette may open over it.
    expect(drawer).toHaveAttribute("data-holds-no-change");
    expect(drawer).toContainElement(document.activeElement as HTMLElement);
    const controls = [...drawer.querySelectorAll<HTMLElement>("a[href], button")];
    controls.at(-1)!.focus();
    fireEvent.keyDown(controls.at(-1)!, { key: "Tab" });
    expect(document.activeElement).toBe(controls[0]);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open menu" }));
  });

  it("gives the focus to the menu button when it was opened with the focus nowhere", () => {
    renderShell();
    act(() => { useAppStore.setState({ sidebarOpen: true }); });
    expect(screen.getByRole("dialog", { name: "Main navigation" })).toContainElement(document.activeElement as HTMLElement);
    act(() => { useAppStore.setState({ sidebarOpen: false }); });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open menu" }));
  });

  it("is a dialog too as the 1024 px rail opened over the page, starting on its links", () => {
    view.mobile = false;
    renderShell();
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => { useAppStore.setState({ sidebarOpen: true }); });
    const drawer = screen.getByRole("dialog", { name: "Main navigation" });
    expect(screen.getByRole("navigation", { name: "Main navigation" })).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(drawer).not.toHaveAttribute("role");
  });

  // Its Expand button unmounts while it is over the page, and the fallback was the phone's menu button.
  it("gives the focus back to the rail's Expand button when the 1024 px rail closes, by Esc or the scrim", () => {
    view.mobile = false;
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}><MemoryRouter><Sidebar /></MemoryRouter></QueryClientProvider>,
    );
    const expand = () => screen.getByRole("button", { name: "Expand sidebar" });
    for (const close of ["Escape", "scrim"] as const) {
      expand().focus();
      fireEvent.click(expand());
      expect(screen.getByRole("dialog", { name: "Main navigation" })).toBeInTheDocument();
      // From Keep the sidebar open, which goes with the overlay.
      screen.getByRole("button", { name: /Keep the sidebar open/i }).focus();
      if (close === "Escape") fireEvent.keyDown(document, { key: "Escape" });
      else fireEvent.click(container.querySelector<HTMLElement>(".fixed.inset-0[aria-hidden=true]")!);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(expand());
    }
  });

  // Keep the sidebar open goes with the overlay, and so did the Expand button: the focus fell to the page's body.
  it("gives the focus to the docked sidebar's Collapse button after Keep the sidebar open at 1024 px", () => {
    view.mobile = false;
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><Sidebar /></MemoryRouter></QueryClientProvider>);
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    expand.focus();
    fireEvent.click(expand);
    const keep = screen.getByRole("button", { name: /Keep the sidebar open/i });
    keep.focus();
    fireEvent.click(keep);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse sidebar" }));
  });

  it("is no dialog beside the page", () => {
    view.mobile = false;
    useAppStore.setState({ sidebarChoice: "expanded" });
    renderShell();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("navigation", { name: "Main navigation" })).toBeInTheDocument();
  });

  // The top bar has the same search box beside it; the second one took room the nav needed.
  it("leaves search to the top bar on a wide screen, and keeps it on the narrower rail", () => {
    view.mobile = false;
    view.wide = true;
    useAppStore.setState({ sidebarChoice: null });
    renderShell();
    expect(screen.queryByRole("button", { name: "Search or jump to a page or resource" })).toBeNull();
    cleanup();
    view.wide = false;
    renderShell();
    expect(screen.getByRole("button", { name: "Search or jump to a page or resource" })).toBeInTheDocument();
  });
});
