// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { axe } from "vitest-axe";

import { Skeleton } from "@/components/ui/Skeleton";

describe("Skeleton", () => {
  it("renders a loading placeholder", () => {
    render(<Skeleton />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("has accessible loading label", () => {
    render(<Skeleton />);
    expect(screen.getByLabelText("Loading")).toBeTruthy();
  });

  it("stays quiet inside a larger loading area", () => {
    const { container } = render(<Skeleton quiet />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
    expect(container.firstElementChild?.className).toContain("kg-skeleton");
  });

  it("applies kg-skeleton class", () => {
    render(<Skeleton />);
    expect(screen.getByRole("status").className).toContain("kg-skeleton");
  });

  it("defaults to rect variant (rounded)", () => {
    render(<Skeleton />);
    expect(screen.getByRole("status").className).toContain("rounded");
    expect(screen.getByRole("status").className).not.toContain("rounded-full");
  });

  it("applies circle variant", () => {
    render(<Skeleton variant="circle" />);
    expect(screen.getByRole("status").className).toContain("rounded-full");
  });

  it("applies text variant", () => {
    render(<Skeleton variant="text" />);
    const el = screen.getByRole("status");
    expect(el.className).toContain("h-3");
  });

  it("renders multiple lines for text variant", () => {
    render(<Skeleton variant="text" lines={3} />);
    const container = screen.getByRole("status");
    const lines = container.querySelectorAll(".kg-skeleton");
    expect(lines).toHaveLength(3);
  });

  it("makes the last text line shorter", () => {
    render(<Skeleton variant="text" lines={3} />);
    const lines = screen.getByRole("status").querySelectorAll(".kg-skeleton");
    expect(lines[2]!.className).toContain("w-3/4");
    expect(lines[0]!.className).toContain("w-full");
  });

  it("merges custom className", () => {
    render(<Skeleton className="h-8 w-32" />);
    const el = screen.getByRole("status");
    expect(el.className).toContain("h-8");
    expect(el.className).toContain("w-32");
  });

  it("merges className on text lines", () => {
    render(<Skeleton variant="text" lines={2} className="h-4" />);
    const lines = screen.getByRole("status").querySelectorAll(".kg-skeleton");
    expect(lines[0]!.className).toContain("h-4");
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<Skeleton className="h-6 w-48" />);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no a11y violations for multi-line text", async () => {
    const { container } = render(<Skeleton variant="text" lines={3} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
