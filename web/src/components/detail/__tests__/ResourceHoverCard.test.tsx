// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The hover card's buttons open tabs of the object's page. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  apiClient: {
    get: vi.fn(() => Promise.resolve({ data: { metadata: { name: "web-1", namespace: "shop" }, status: { phase: "Running" } } })),
  },
}));

import { placeHoverCard, ResourceHoverCard } from "@/components/detail/ResourceHoverCard";
import { apiClient } from "@/lib/api";
import { resourceDetailHref } from "@/lib/utils";

function Location() {
  const { pathname, search } = useLocation();
  return <output aria-label="location">{pathname + search}</output>;
}

function show() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ResourceHoverCard kind="Pod" name="web-1" namespace="shop"><span>web-1</span></ResourceHoverCard>
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.mouseEnter(screen.getByText("web-1"));
}

describe("ResourceHoverCard", () => {
  // The card counted the main containers only, where the pod list counts a native sidecar's restarts too.
  it("counts a pod's restarts as the pod list does", async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ data: {
      metadata: { name: "web-1", namespace: "shop" },
      spec: { initContainers: [{ name: "proxy", restartPolicy: "Always" }], containers: [{ name: "app" }] },
      status: {
        phase: "Running",
        conditions: [{ type: "Initialized", status: "True" }],
        initContainerStatuses: [{ name: "proxy", ready: true, started: true, restartCount: 4, state: { running: {} } }],
        containerStatuses: [{ name: "app", ready: true, restartCount: 1, state: { running: {} } }],
      },
    } });
    show();
    expect(await screen.findByText("5 restarts")).toBeInTheDocument();
  });

  it("opens the object's YAML tab", async () => {
    show();
    fireEvent.click(await screen.findByRole("link", { name: "View YAML" }));
    expect(screen.getByRole("status", { name: "location" })).toHaveTextContent(`${resourceDetailHref("Pod", "shop", "web-1")}?tab=yaml`);
  });

  it("opens the object's events", async () => {
    show();
    fireEvent.click(await screen.findByRole("link", { name: "View events" }));
    expect(screen.getByRole("status", { name: "location" })).toHaveTextContent(`${resourceDetailHref("Pod", "shop", "web-1")}?tab=events`);
  });

  describe("on screen", () => {
    afterEach(() => vi.restoreAllMocks());

    /** A page that scrolls under a 56 px top bar inside a table that scrolls sideways, with the link `top` px down the window. */
    function showAt(top: number) {
      const rect = (r: { top: number; left: number; width: number; height: number }) =>
        ({ ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r }) as DOMRect;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "tooltip") return rect({ top: 0, left: 0, width: 288, height: 200 });
        if (this.tagName === "MAIN") return rect({ top: 56, left: 0, width: 1024, height: 712 });
        // The table's box starts just above the link: the card mustn't stay inside it.
        if (this.dataset.table !== undefined) return rect({ top: top - 30, left: 80, width: 300, height: 60 });
        if (this.dataset.trigger !== undefined) return rect({ top, left: 100, width: 60, height: 20 });
        return rect({ top: 0, left: 0, width: 0, height: 0 });
      });
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            {/* jsdom doesn't read the overflow shorthand into overflowX and overflowY. */}
            <main style={{ overflowX: "auto", overflowY: "auto" }}>
              <div data-table style={{ overflowX: "auto" }}>
                <ResourceHoverCard kind="Pod" name="web-1" namespace="shop"><span>web-1</span></ResourceHoverCard>
              </div>
            </main>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      // The card's wrapper is the trigger: its box is the link's.
      const wrapper = screen.getByText("web-1").parentElement!;
      wrapper.dataset.trigger = "";
      fireEvent.mouseEnter(wrapper);
    }

    it("opens below a link near the top of the page, clear of the top bar", async () => {
      showAt(80);
      const card = await screen.findByRole("tooltip");
      expect(card).toHaveAttribute("data-side", "bottom");
      expect(card).toHaveStyle({ top: "108px", left: "100px" });
    });

    it("opens above a link with room above it, out of the table around the link", async () => {
      showAt(400);
      const card = await screen.findByRole("tooltip");
      expect(card).toHaveAttribute("data-side", "top");
      expect(card).toHaveStyle({ top: "192px" });
      // In the body, so the table that scrolls sideways doesn't cut it off.
      expect(card.parentElement).toBe(document.body);
    });
  });

  it("stays inside the page, its arrow at the link", () => {
    const area = { top: 56, right: 390, bottom: 844, left: 0 };
    // A link near the right edge of a phone: the card moves left, the arrow stays over the link.
    expect(placeHoverCard({ top: 300, right: 380, bottom: 320, left: 300 }, { width: 288, height: 200 }, area)).toEqual({ below: false, top: 92, left: 94, arrow: 222 });
    // No room either way: the side with more of it.
    expect(placeHoverCard({ top: 100, right: 160, bottom: 120, left: 100 }, { width: 288, height: 900 }, area).below).toBe(true);
    expect(placeHoverCard({ top: 800, right: 160, bottom: 820, left: 100 }, { width: 288, height: 900 }, area).below).toBe(false);
  });

  it("takes Tab through its buttons as if they followed the link, and Escape back to the link", async () => {
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ResourceHoverCard kind="Pod" name="web-1" namespace="shop"><a href="/pod">web-1</a></ResourceHoverCard>
          <button type="button">after</button>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const link = screen.getByRole("link", { name: "web-1" });
    link.focus();
    const details = await screen.findByRole("link", { name: "View details" });
    fireEvent.keyDown(link, { key: "Tab" });
    expect(details).toHaveFocus();
    fireEvent.keyDown(details, { key: "Tab", shiftKey: true });
    expect(link).toHaveFocus();
    const events = await screen.findByRole("link", { name: "View events" });
    events.focus();
    fireEvent.keyDown(events, { key: "Tab" });
    expect(screen.getByRole("button", { name: "after" })).toHaveFocus();

    link.focus();
    (await screen.findByRole("link", { name: "View YAML" })).focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(link).toHaveFocus();
    expect(screen.queryByRole("tooltip")).toBeNull();
    vi.restoreAllMocks();
  });
});
