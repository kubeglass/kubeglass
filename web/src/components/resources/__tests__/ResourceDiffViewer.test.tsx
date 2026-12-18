// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The diff's editor fills its box, so the box needs a height, and full screen needs the whole window. */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/editor/lazyMonaco", () => ({
  DiffEditor: () => <div data-testid="diff" />,
}));

import { ResourceDiffViewer } from "../ResourceDiffViewer";

const region = () => screen.getByRole("region", { name: "Resource diff viewer" });
const heights = (el: HTMLElement) => [...el.classList].filter((c) => /^(min-)?h-/.test(c));

describe("ResourceDiffViewer", () => {
  it("has a height when its caller gives none, which the editor under the toolbar fills", () => {
    render(<ResourceDiffViewer leftYaml="a: 1" rightYaml="a: 2" />);
    expect(heights(region())).toEqual(["h-[clamp(400px,60vh,800px)]"]);
    expect(screen.getByTestId("diff").parentElement).toHaveClass("min-h-0", "flex-1");
  });

  it("takes the caller's height instead", () => {
    render(<ResourceDiffViewer leftYaml="a: 1" rightYaml="a: 2" className="h-80" />);
    expect(heights(region())).toEqual(["h-80"]);
  });

  it("fills the window in full screen, whatever height the caller set", () => {
    render(<ResourceDiffViewer leftYaml="a: 1" rightYaml="a: 2" className="h-80 min-h-[24rem]" />);
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    expect(region()).toHaveClass("fixed", "inset-0");
    expect(heights(region())).toEqual(["h-auto", "min-h-0"]);
  });

  it("shows full screen above the page, out of boxes that would put the top bar over it, and Escape leaves it", () => {
    const onPageKey = vi.fn();
    document.addEventListener("keydown", onPageKey);
    const { container } = render(<ResourceDiffViewer leftYaml="a: 1" rightYaml="a: 2" />);
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    expect(region().parentElement).toBe(document.body);
    expect(container).toBeEmptyDOMElement();
    expect(screen.getByRole("button", { name: "Exit full screen" })).toHaveFocus();

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(container).toContainElement(region());
    expect(screen.getByRole("button", { name: "Full screen" })).toHaveFocus();
    expect(onPageKey).not.toHaveBeenCalled();
    document.removeEventListener("keydown", onPageKey);
  });
});
