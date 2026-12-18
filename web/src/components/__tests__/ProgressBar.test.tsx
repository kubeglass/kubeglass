// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { axe } from "vitest-axe";

import { ProgressBar } from "@/components/ui/ProgressBar";

describe("ProgressBar", () => {
  it("renders with default props", () => {
    render(<ProgressBar value={50} label="CPU" />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toBeTruthy();
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
  });

  it("renders percentage text when showValue is true", () => {
    render(<ProgressBar value={75} showValue label="Memory" />);
    expect(screen.getByText("75%")).toBeTruthy();
  });

  it("clamps value to 0-100%", () => {
    const { container } = render(<ProgressBar value={150} max={100} label="Over" />);
    const inner = container.querySelector(".kg-progress-bar");
    expect(inner?.getAttribute("style")).toContain("width: 100%");
  });

  it("handles zero max gracefully", () => {
    render(<ProgressBar value={0} max={0} label="Zero" />);
    expect(screen.getByRole("progressbar")).toBeTruthy();
  });

  it("renders success variant", () => {
    const { container } = render(
      <ProgressBar value={80} variant="success" label="Health" />,
    );
    expect(container.querySelector(".success")).toBeTruthy();
  });

  it("renders indeterminate state", () => {
    render(<ProgressBar indeterminate label="Loading" />);
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <ProgressBar value={60} label="Disk usage" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
