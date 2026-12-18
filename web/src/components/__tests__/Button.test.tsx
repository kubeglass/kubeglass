// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Button } from "@/components/ui/Button";

describe("Button", () => {
  it("renders children", () => {
    render(<Button>Save</Button>);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("defaults to type=button", () => {
    render(<Button>Click</Button>);
    expect(screen.getByRole("button")).toHaveAttribute("type", "button");
  });

  it("applies default variant class", () => {
    render(<Button>Default</Button>);
    expect(screen.getByRole("button").className).toContain("kg-btn");
  });

  it("applies primary variant class", () => {
    render(<Button variant="primary">Primary</Button>);
    expect(screen.getByRole("button").className).toContain("kg-btn-primary");
  });

  it("applies danger variant class", () => {
    render(<Button variant="danger">Danger</Button>);
    expect(screen.getByRole("button").className).toContain("kg-btn-danger");
  });

  it("applies ghost variant class", () => {
    render(<Button variant="ghost">Ghost</Button>);
    expect(screen.getByRole("button").className).toContain("kg-btn-ghost");
  });

  it("applies size classes", () => {
    const { rerender } = render(<Button size="xs">XS</Button>);
    expect(screen.getByRole("button").className).toContain("text-xs");

    rerender(<Button size="lg">LG</Button>);
    expect(screen.getByRole("button").className).toContain("min-h-9");
  });

  it("fires onClick when clicked", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Click me</Button>);
    await user.click(screen.getByRole("button"));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("disables when disabled prop is set", () => {
    render(<Button disabled>Disabled</Button>);
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByRole("button")).toHaveAttribute("aria-disabled", "true");
  });

  it("shows spinner and disables when loading", () => {
    render(<Button loading>Saving…</Button>);
    const btn = screen.getByRole("button");
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("aria-busy", "true");
    expect(btn.querySelector(".animate-spin")).toBeTruthy();
  });

  it("does not fire onClick when loading", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Button loading onClick={onClick}>Save</Button>);
    await user.click(screen.getByRole("button"));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("renders iconLeft", () => {
    render(<Button iconLeft={<span data-testid="icon-left">+</span>}>Add</Button>);
    expect(screen.getByTestId("icon-left")).toBeTruthy();
  });

  it("renders iconRight", () => {
    render(<Button iconRight={<span data-testid="icon-right">→</span>}>Next</Button>);
    expect(screen.getByTestId("icon-right")).toBeTruthy();
  });

  it("hides icons when loading", () => {
    render(
      <Button loading iconLeft={<span data-testid="icon-left">+</span>}>Save</Button>,
    );
    expect(screen.queryByTestId("icon-left")).toBeNull();
  });

  it("merges custom className", () => {
    render(<Button className="mt-4">Custom</Button>);
    expect(screen.getByRole("button").className).toContain("mt-4");
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<Button variant="primary">Accessible</Button>);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no a11y violations when disabled", async () => {
    const { container } = render(<Button disabled>Disabled</Button>);
    expect(await axe(container)).toHaveNoViolations();
  });
});
