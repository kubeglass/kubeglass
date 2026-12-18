// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { InlineError } from "@/components/ui/InlineError";

describe("InlineError", () => {
  it("renders error message", () => {
    render(<InlineError message="Failed to load" />);
    expect(screen.getByText("Failed to load")).toBeTruthy();
  });

  it("has alert role", () => {
    render(<InlineError message="Error" />);
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("renders retry button when onRetry is provided", () => {
    render(<InlineError message="Failed" onRetry={() => {}} />);
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("does not render retry button without onRetry", () => {
    render(<InlineError message="Failed" />);
    expect(screen.queryByText("Try again")).toBeNull();
  });

  it("calls onRetry when retry button is clicked", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(<InlineError message="Failed" onRetry={onRetry} />);
    await user.click(screen.getByText("Try again"));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("renders detail content", () => {
    render(<InlineError message="Error" detail="Status 503" />);
    expect(screen.getByText("Status 503")).toBeTruthy();
  });

  it("renders rich detail content", () => {
    render(<InlineError message="Error" detail={<code>500 Internal</code>} />);
    expect(screen.getByText("500 Internal")).toBeTruthy();
  });

  it("applies compact styling", () => {
    const { container } = render(<InlineError message="Error" compact />);
    const alert = container.querySelector("[role='alert']")!;
    expect(alert.className).toContain("kg-text-small");
    expect(alert.className).toContain("px-3");
  });

  it("applies default (non-compact) styling", () => {
    const { container } = render(<InlineError message="Error" />);
    const alert = container.querySelector("[role='alert']")!;
    expect(alert.className).toContain("kg-text-body");
    expect(alert.className).toContain("px-4");
  });

  it("merges custom className", () => {
    render(<InlineError message="Error" className="mt-2" />);
    expect(screen.getByRole("alert").className).toContain("mt-2");
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <InlineError message="Failed to load" onRetry={() => {}} detail="Error code: 503" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
