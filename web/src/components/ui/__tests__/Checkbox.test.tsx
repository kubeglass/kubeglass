// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Checkbox } from "../Checkbox";

describe("Checkbox", () => {
  it("toggles", async () => {
    const onChange = vi.fn();
    render(<Checkbox checked={false} onChange={onChange} label="web" />);
    await userEvent.click(screen.getByRole("checkbox", { name: "web" }));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("locked, keeps its state and its focus, and is described by why", async () => {
    const onChange = vi.fn();
    render(
      <>
        <Checkbox checked onChange={onChange} label="web" locked aria-describedby="why" />
        <p id="why">Your user may not label it.</p>
      </>,
    );
    const box = screen.getByRole("checkbox", { name: "web", description: "Your user may not label it." });
    expect(box).toHaveAttribute("aria-disabled", "true");
    expect(box).toBeEnabled();
    await userEvent.click(box);
    await userEvent.keyboard(" ");
    expect(box).toBeChecked();
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.tab();
    await userEvent.tab({ shift: true });
    expect(box).toHaveFocus();
  });
});
