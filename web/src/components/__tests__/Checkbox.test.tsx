// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Checkbox } from "@/components/ui/Checkbox";

describe("Checkbox", () => {
  it("renders with label", () => {
    render(<Checkbox checked={false} onChange={() => {}} label="Select all" />);
    expect(screen.getByLabelText("Select all")).toBeTruthy();
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });

  it("reflects checked state", () => {
    render(<Checkbox checked={true} onChange={() => {}} label="Checked" />);
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("reflects unchecked state", () => {
    render(<Checkbox checked={false} onChange={() => {}} label="Unchecked" />);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });

  it("calls onChange when clicked", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Checkbox checked={false} onChange={onChange} label="Click me" />);
    await user.click(screen.getByRole("checkbox"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("renders rich label content via children", () => {
    render(
      <Checkbox checked={false} onChange={() => {}}>
        I agree to the <a href="/terms">terms</a>
      </Checkbox>,
    );
    expect(screen.getByText("terms")).toBeTruthy();
  });

  it("disables when disabled prop is set", () => {
    render(<Checkbox checked={false} onChange={() => {}} label="Disabled" disabled />);
    expect(screen.getByRole("checkbox")).toBeDisabled();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <Checkbox checked={false} onChange={() => {}} label="Select all" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
