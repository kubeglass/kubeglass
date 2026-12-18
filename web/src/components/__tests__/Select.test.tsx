// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Select } from "@/components/ui/Select";

const OPTIONS = [
  { value: "default", label: "default" },
  { value: "kube-system", label: "kube-system" },
  { value: "monitoring", label: "monitoring" },
];

describe("Select", () => {
  it("renders all options", () => {
    render(<Select value="default" onChange={() => {}} options={OPTIONS} aria-label="Namespace" />);
    const select = screen.getByRole("combobox");
    expect(select).toBeTruthy();
    expect(screen.getByText("default")).toBeTruthy();
    expect(screen.getByText("kube-system")).toBeTruthy();
    expect(screen.getByText("monitoring")).toBeTruthy();
  });

  it("renders with visible label", () => {
    render(<Select value="default" onChange={() => {}} options={OPTIONS} label="Namespace" />);
    expect(screen.getByLabelText("Namespace")).toBeTruthy();
  });

  it("calls onChange with new value", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Select value="default" onChange={onChange} options={OPTIONS} aria-label="ns" />);
    await user.selectOptions(screen.getByRole("combobox"), "kube-system");
    expect(onChange).toHaveBeenCalledWith("kube-system");
  });

  it("renders placeholder option", () => {
    render(
      <Select value="" onChange={() => {}} options={OPTIONS} placeholder="Select namespace…" aria-label="ns" />,
    );
    expect(screen.getByText("Select namespace…")).toBeTruthy();
  });

  it("disables when disabled prop is set", () => {
    render(<Select value="default" onChange={() => {}} options={OPTIONS} disabled aria-label="ns" />);
    expect(screen.getByRole("combobox")).toBeDisabled();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <Select value="default" onChange={() => {}} options={OPTIONS} label="Namespace" />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
