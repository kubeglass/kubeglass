// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Switch } from "@/components/ui/Switch";

describe("Switch", () => {
  it("renders with label", () => {
    render(<Switch checked={false} onChange={() => {}} label="Auto-refresh" />);
    expect(screen.getByText("Auto-refresh")).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
  });

  it("reflects checked state via aria-checked", () => {
    render(<Switch checked={true} onChange={() => {}} label="On" />);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  });

  it("reflects unchecked state", () => {
    render(<Switch checked={false} onChange={() => {}} label="Off" />);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  });

  it("calls onChange when clicked", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} label="Toggle" />);
    await user.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("calls onChange when pressing Space", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Switch checked={true} onChange={onChange} label="Toggle" />);
    screen.getByRole("switch").focus();
    await user.keyboard(" ");
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("does not toggle when disabled", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} label="Toggle" disabled />);
    await user.click(screen.getByRole("switch"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <Switch checked={false} onChange={() => {}} label="Auto-refresh" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
