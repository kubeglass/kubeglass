// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { PageSkeleton, Skeleton, TableSkeleton } from "../TableSkeleton";

describe("Skeleton", () => {
  it("renders with kg-skeleton class", () => {
    const { container } = render(<Skeleton />);
    expect(container.querySelector(".kg-skeleton")).toBeTruthy();
  });

  it("merges className", () => {
    const { container } = render(<Skeleton className="h-4 w-20" />);
    const el = container.querySelector(".kg-skeleton");
    expect(el?.classList.contains("h-4")).toBe(true);
  });

  it("applies inline style", () => {
    const { container } = render(<Skeleton style={{ animationDelay: "100ms" }} />);
    const el = container.querySelector(".kg-skeleton") as HTMLElement;
    expect(el.style.animationDelay).toBe("100ms");
  });
});

describe("TableSkeleton", () => {
  it("renders with role=status and aria-label", () => {
    render(<TableSkeleton />);
    const el = screen.getByRole("status");
    expect(el.getAttribute("aria-label")).toBe("Loading data");
    expect(el.getAttribute("aria-busy")).toBe("true");
  });

  it("renders default 5 columns and 8 rows", () => {
    const { container } = render(<TableSkeleton />);
    const headerCells = container.querySelectorAll("thead th");
    expect(headerCells.length).toBe(5);
    const bodyRows = container.querySelectorAll("tbody tr");
    expect(bodyRows.length).toBe(8);
  });

  it("renders custom column and row counts", () => {
    const { container } = render(<TableSkeleton columns={3} rows={2} />);
    const headerCells = container.querySelectorAll("thead th");
    expect(headerCells.length).toBe(3);
    const bodyRows = container.querySelectorAll("tbody tr");
    expect(bodyRows.length).toBe(2);
  });

  it("hides header when showHeader=false", () => {
    const { container } = render(<TableSkeleton showHeader={false} />);
    expect(container.querySelector("thead")).toBeNull();
  });

  it("applies className", () => {
    render(<TableSkeleton className="mt-4" />);
    const wrapper = screen.getByRole("status");
    expect(wrapper.classList.contains("mt-4")).toBe(true);
  });
});

describe("PageSkeleton", () => {
  it("renders with role=status", () => {
    render(<PageSkeleton />);
    const statuses = screen.getAllByRole("status");
    // Outer PageSkeleton + inner TableSkeleton
    expect(statuses.length).toBe(2);
  });

  it("renders breadcrumb, header, tabs, and table skeleton", () => {
    const { container } = render(<PageSkeleton tabs={3} columns={4} rows={5} />);
    // Check table exists within
    expect(container.querySelector("table")).toBeTruthy();
    // Skeleton blocks should be present
    expect(container.querySelectorAll(".kg-skeleton").length).toBeGreaterThan(10);
  });
});
