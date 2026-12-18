// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { Breadcrumb } from "../Breadcrumb";

describe("Breadcrumb", () => {
  // The nav cuts off what overflows: the Home link's focus ring showed as a 2 px sliver.
  it("keeps room inside its clipping edge for its links' focus rings, without moving them", () => {
    render(<MemoryRouter><Breadcrumb items={[{ label: "Nodes", path: "/resources/nodes" }, { label: "node-1" }]} /></MemoryRouter>);
    const nav = screen.getByRole("navigation");
    expect(nav).toHaveClass("overflow-hidden");
    // The padding gives the rings room; the margin takes it back from the layout.
    expect(nav).toHaveClass("p-1");
    expect(nav).toHaveClass("-m-1");
  });

  // The tooltips were drawn inside the nav, which clips what overflows, so none ever showed.
  it("names the icon-only Home link in a tooltip drawn outside the nav, and repeats no link's text", () => {
    vi.useFakeTimers();
    try {
      render(<MemoryRouter><Breadcrumb items={[{ label: "Deployments", path: "/resources/deployments" }, { label: "web" }]} /></MemoryRouter>);
      const nav = screen.getByRole("navigation");
      const home = screen.getByRole("link", { name: "Home" });
      fireEvent.pointerOver(home, { pointerType: "mouse" });
      fireEvent.mouseEnter(home);
      act(() => { vi.advanceTimersByTime(1000); });
      const tip = document.querySelector<HTMLElement>("[role=tooltip][data-state=open]");
      expect(tip).toHaveTextContent("Home");
      expect(nav).not.toContainElement(tip);
      // Its name is Home already: the bubble doesn't describe it again.
      expect(home).not.toHaveAttribute("aria-describedby");
      const deployments = screen.getByRole("link", { name: "Deployments" });
      fireEvent.pointerOver(deployments, { pointerType: "mouse" });
      fireEvent.mouseEnter(deployments);
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.queryByText("Go to Deployments")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
