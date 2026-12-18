// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { axe } from "vitest-axe";

import { Badge } from "@/components/ui/Badge";

describe("Badge", () => {
  it("renders with default variant", () => {
    render(<Badge>Default</Badge>);
    expect(screen.getByText("Default")).toBeTruthy();
  });

  it("applies variant class", () => {
    const { container } = render(<Badge variant="success">OK</Badge>);
    const badge = container.querySelector(".kg-badge-success");
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toContain("OK");
  });

  it.each(["default", "success", "warning", "error", "info", "accent"] as const)(
    "renders %s variant without crashing",
    (variant) => {
      render(<Badge variant={variant}>{variant}</Badge>);
      expect(screen.getByText(variant)).toBeTruthy();
    },
  );

  it("renders with dot indicator", () => {
    const { container } = render(<Badge variant="success" dot>Running</Badge>);
    const dot = container.querySelector(".bg-status-success");
    expect(dot).toBeTruthy();
  });

  it("renders with icon", () => {
    render(
      <Badge icon={<svg data-testid="icon" />}>With Icon</Badge>,
    );
    expect(screen.getByTestId("icon")).toBeTruthy();
    expect(screen.getByText("With Icon")).toBeTruthy();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<Badge variant="error">Error</Badge>);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("forwards className", () => {
    const { container } = render(<Badge className="custom-cls">Test</Badge>);
    expect(container.firstElementChild?.classList.contains("custom-cls")).toBe(true);
  });
});
