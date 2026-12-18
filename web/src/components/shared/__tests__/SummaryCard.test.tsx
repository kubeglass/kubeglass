// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render } from "@testing-library/react";
import { Shield } from "lucide-react";
import { describe, expect, it } from "vitest";

import { SummaryCard, SummaryCards } from "../SummaryCard";

const cards = (n: number) => Array.from({ length: n }, (_, i) => <SummaryCard key={i} label={`Card ${i}`} value={i} icon={Shield} color="text-content" bgColor="bg-surface-inset" />);

describe("SummaryCards", () => {
  // Seven cards wrapped 5 + 2 at 1024 px: they take one row where they fit
  // at 9rem each, and two even rows where they don't.
  it.each([
    [7, ["@min-[39rem]:grid-cols-4", "@min-[69rem]:grid-cols-7"]],
    [8, ["@min-[39rem]:grid-cols-4", "@min-[79rem]:grid-cols-8"]],
    [6, ["@min-[29rem]:grid-cols-3", "@min-[59rem]:grid-cols-6"]],
    [5, ["@min-[29rem]:grid-cols-3", "@min-[49rem]:grid-cols-5"]],
  ])("lays %i cards out in one row or two even ones", (n, classes) => {
    const { container } = render(<SummaryCards>{cards(n)}</SummaryCards>);
    const grid = container.querySelector(".grid")!;
    expect(grid.parentElement).toHaveClass("@container");
    expect(grid).toHaveClass("grid-cols-2", ...classes);
    expect(grid.children).toHaveLength(n);
  });

  it("counts only the cards shown", () => {
    const { container } = render(<SummaryCards>{cards(6)}{false}{null}{cards(1)}</SummaryCards>);
    expect(container.querySelector(".grid")).toHaveClass("@min-[69rem]:grid-cols-7");
  });
});
