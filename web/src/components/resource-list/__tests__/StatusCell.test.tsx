// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { cutTextIn } from "@/components/data-list/DataList";
import type { Row } from "@/kinds/types";

import { StatusCell } from "../cells";

const row = (state: string): Row => ({ obj: { metadata: { name: "badinit-1", namespace: "shop" } }, summary: { tone: "error", state } });

describe("StatusCell", () => {
  // "Init:CrashLoopBackOff" was clipped to "Init:CrashLoopBackO", with no ellipsis and nothing on hover.
  it("cuts a long state with an ellipsis inside the cell, where the list's tooltip finds its whole text", () => {
    const { container } = render(<div role="gridcell" style={{ width: 120 }}><StatusCell row={row("Init:CrashLoopBackOff")} /></div>);
    const outer = container.querySelector("[role=gridcell] > span")!;
    // A block that the cell's width bounds, not an inline box as wide as its text.
    expect(outer).toHaveClass("flex", "min-w-0", "max-w-full");
    expect(outer).not.toHaveClass("inline-flex");
    const text = outer.querySelector(".truncate") as HTMLElement;
    expect(text).toHaveClass("min-w-0");
    Object.defineProperty(text, "scrollWidth", { value: 160 });
    Object.defineProperty(text, "clientWidth", { value: 100 });
    expect(cutTextIn(container.querySelector("[role=gridcell]")!)).toBe("Init:CrashLoopBackOff");
  });
});
