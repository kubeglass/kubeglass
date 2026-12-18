// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { NamespaceChips } from "../namespaceFavorites";

describe("NamespaceChips", () => {
  // With no favorites, a list showed one pressed "0 all" that could change nothing.
  it("shows nothing on All namespaces without favorites, and the way back to all from a namespace", () => {
    const { unmount } = render(<NamespaceChips favorites={[]} current="all" onPick={() => {}} />);
    expect(screen.queryByRole("group")).toBeNull();
    unmount();

    render(<NamespaceChips favorites={[]} current="shop" onPick={() => {}} />);
    expect(screen.getByRole("button", { name: /all/ })).toHaveAttribute("aria-pressed", "false");
  });
});
