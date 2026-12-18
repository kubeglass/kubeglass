// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Input } from "@/components/ui/Input";

describe("Input", () => {
  it("renders an input element", () => {
    render(<Input aria-label="Name" />);
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it("renders with a visible label", () => {
    render(<Input label="Email" />);
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("associates label with input via htmlFor", () => {
    render(<Input label="Email" />);
    const input = screen.getByLabelText("Email");
    expect(input.tagName).toBe("INPUT");
  });

  it("applies kg-input class", () => {
    render(<Input aria-label="test" />);
    expect(screen.getByRole("textbox").className).toContain("kg-input");
  });

  it("forwards value and onChange", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Input label="Name" value="" onChange={onChange} />);
    await user.type(screen.getByLabelText("Name"), "a");
    expect(onChange).toHaveBeenCalled();
  });

  it("renders placeholder", () => {
    render(<Input label="URL" placeholder="https://..." />);
    expect(screen.getByPlaceholderText("https://...")).toBeTruthy();
  });

  it("renders error message", () => {
    render(<Input label="Email" error="Invalid email" />);
    expect(screen.getByText("Invalid email")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("sets aria-invalid when error is present", () => {
    render(<Input label="Email" error="Required" />);
    expect(screen.getByLabelText("Email")).toHaveAttribute("aria-invalid", "true");
  });

  it("sets aria-describedby linking to error", () => {
    render(<Input label="Email" error="Required" />);
    const input = screen.getByLabelText("Email");
    const errorId = input.getAttribute("aria-describedby")!;
    expect(errorId).toBeTruthy();
    expect(document.getElementById(errorId)!.textContent).toBe("Required");
  });

  it("does not set aria-invalid without error", () => {
    render(<Input label="Email" />);
    expect(screen.getByLabelText("Email").hasAttribute("aria-invalid")).toBe(false);
  });

  it("applies error styling to input border", () => {
    render(<Input label="Email" error="Bad" />);
    expect(screen.getByLabelText("Email").className).toContain("border-status-error");
  });

  it("supports disabled state", () => {
    render(<Input label="Locked" disabled />);
    expect(screen.getByLabelText("Locked")).toBeDisabled();
  });

  it("accepts a custom id", () => {
    render(<Input label="Custom" id="my-input" />);
    expect(screen.getByLabelText("Custom")).toHaveAttribute("id", "my-input");
  });

  it("merges custom className", () => {
    render(<Input label="Class" className="font-mono" />);
    expect(screen.getByLabelText("Class").className).toContain("font-mono");
  });

  it("forwards native input props", () => {
    render(<Input label="Max" type="number" min={0} max={100} />);
    const input = screen.getByLabelText("Max");
    expect(input).toHaveAttribute("type", "number");
    expect(input).toHaveAttribute("min", "0");
    expect(input).toHaveAttribute("max", "100");
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<Input label="Accessible input" />);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no a11y violations with error", async () => {
    const { container } = render(<Input label="Email" error="Invalid email address" />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
