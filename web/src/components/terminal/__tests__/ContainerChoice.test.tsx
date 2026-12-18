// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The list of a pod's containers to open a shell in takes the keyboard as a list does. */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ContainerList } from "../ContainerChoice";

describe("ContainerList", () => {
  it("starts on the default container, which is the Tab stop", () => {
    render(<ContainerList containers={[{ name: "sidecar" }, { name: "app", isDefault: true }]} onPick={vi.fn()} label="Containers" takeFocus />);
    expect(screen.getByRole("button", { name: /app/ })).toHaveFocus();
    expect(screen.getByRole("button", { name: /app/ })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("button", { name: /sidecar/ })).toHaveAttribute("tabindex", "-1");
  });

  it("picks the container Enter is pressed on", () => {
    const onPick = vi.fn();
    render(<ContainerList containers={[{ name: "a" }, { name: "b" }]} onPick={onPick} label="Containers" takeFocus />);
    fireEvent.keyDown(screen.getByRole("button", { name: /a/ }), { key: "ArrowDown" });
    fireEvent.click(document.activeElement!);
    expect(onPick).toHaveBeenCalledWith("b");
  });
});
