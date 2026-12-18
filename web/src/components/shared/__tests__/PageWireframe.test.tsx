// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { PageWireframe } from "../PageWireframe";

describe("PageWireframe", () => {
  it("renders title and role=status", () => {
    render(<PageWireframe title="No data" />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByText("No data")).toBeTruthy();
  });

  it("renders description when provided", () => {
    render(<PageWireframe title="Empty" description="Connect a cluster" />);
    expect(screen.getByText("Connect a cluster")).toBeTruthy();
  });

  it("does not render description when not provided", () => {
    const { container } = render(<PageWireframe title="Empty" />);
    // Only h3 text, no p
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs.length).toBe(0);
  });

  it("renders primary action button", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<PageWireframe title="X" action={{ label: "Connect", onClick, variant: "primary" }} />);
    const btn = screen.getByRole("button", { name: /connect/i });
    expect(btn).toBeTruthy();
    await user.click(btn);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("renders secondary action button", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<PageWireframe title="X" secondaryAction={{ label: "Learn More", onClick }} />);
    await user.click(screen.getByRole("button", { name: /learn more/i }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("renders both actions", () => {
    render(
      <PageWireframe
        title="X"
        action={{ label: "Go", onClick: vi.fn() }}
        secondaryAction={{ label: "Skip", onClick: vi.fn() }}
      />,
    );
    expect(screen.getByRole("button", { name: /go/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /skip/i })).toBeTruthy();
  });

  it("does not render action buttons when none provided", () => {
    render(<PageWireframe title="X" />);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it('renders dashboard preset with ghost cards and table', () => {
    const { container } = render(<PageWireframe title="X" preset="dashboard" />);
    // Ghost cards grid
    expect(container.querySelectorAll("[aria-hidden='true']").length).toBeGreaterThan(0);
  });

  it('renders analytics preset with chart placeholder', () => {
    const { container } = render(<PageWireframe title="X" preset="analytics" />);
    expect(container.querySelectorAll("[aria-hidden='true']").length).toBeGreaterThan(0);
  });

  it('renders table preset', () => {
    const { container } = render(<PageWireframe title="X" preset="table" />);
    expect(container.querySelectorAll("[aria-hidden='true']").length).toBeGreaterThan(0);
  });

  it('renders graph preset with SVG edges', () => {
    const { container } = render(<PageWireframe title="X" preset="graph" />);
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("renders feature labels on ghost cards", () => {
    render(<PageWireframe title="X" preset="dashboard" features={["CPU", "Memory", "Pods", "Nodes"]} />);
    expect(screen.getByText("CPU")).toBeTruthy();
    expect(screen.getByText("Memory")).toBeTruthy();
  });

  it("applies className", () => {
    const { container } = render(<PageWireframe title="X" className="mt-8" />);
    expect(container.firstElementChild?.classList.contains("mt-8")).toBe(true);
  });

  it("heading has unique id for aria-labelledby", () => {
    render(<PageWireframe title="Test" />);
    const heading = screen.getByText("Test");
    expect(heading.id).toBeTruthy();
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-labelledby")).toBe(heading.id);
  });
});
