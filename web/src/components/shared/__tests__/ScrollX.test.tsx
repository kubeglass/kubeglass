// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * On a phone, a table of plain text that ran past the screen's edge (a pod's
 * environment variables, a node's pod allocation) couldn't be scrolled from
 * the keyboard: nothing in it took the focus (axe scrollable-region-focusable).
 */
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { scrollsWithoutFocus, ScrollX } from "../ScrollX";

/** jsdom lays nothing out: every box is as wide as the test says. */
function widths(scrollWidth: number, clientWidth: number) {
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(scrollWidth);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(clientWidth);
}

afterEach(() => vi.restoreAllMocks());

describe("ScrollX", () => {
  it("is a named tab stop while it scrolls with nothing in it that takes the focus", () => {
    widths(900, 390);
    render(<ScrollX label="Environment variables"><table><tbody><tr><td>PATH</td></tr></tbody></table></ScrollX>);
    const box = screen.getByRole("region", { name: "Environment variables" });
    expect(box).toHaveAttribute("tabindex", "0");
    // kg-scroll-x: on a phone the table in it stays a table and doesn't
    // scroll as well (components.css), a second scroller with no tab stop.
    expect(box).toHaveClass("overflow-x-auto", "kg-scroll-x");
  });

  it("adds no tab stop when it fits", () => {
    widths(390, 390);
    const { container } = render(<ScrollX label="Environment variables"><table /></ScrollX>);
    expect(screen.queryByRole("region")).toBeNull();
    expect(container.firstElementChild).not.toHaveAttribute("tabindex");
  });

  it("adds no tab stop when a link in it takes the focus, from which arrows scroll it", () => {
    widths(900, 390);
    render(<ScrollX label="Pods"><a href="/resources/pods/shop/web-1">web-1</a></ScrollX>);
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("counts a disabled button or a tabindex -1 as taking no focus", () => {
    const el = document.createElement("div");
    el.innerHTML = `<button disabled>x</button><span tabindex="-1">y</span>`;
    Object.defineProperty(el, "scrollWidth", { value: 900 });
    Object.defineProperty(el, "clientWidth", { value: 390 });
    expect(scrollsWithoutFocus(el)).toBe(true);
  });
});
