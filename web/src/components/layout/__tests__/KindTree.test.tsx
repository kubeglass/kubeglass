// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { KindTree } from "../KindTree";

function renderTree(narrow: boolean, attention: Record<string, "warn" | "error">) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter><KindTree narrow={narrow} attention={attention} /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("KindTree", () => {
  // The rail drew every attention red, while the open sidebar draws a warning amber.
  it("draws the collapsed rail's dot amber for a warning and red for an error, and names it", () => {
    const { unmount } = renderTree(true, { deployments: "warn" });
    const workloads = screen.getByRole("button", { name: /^Workloads/ });
    expect(workloads).toHaveAccessibleName("Workloads, needs attention");
    expect(workloads.querySelector(".bg-status-warning")).toBeTruthy();
    expect(workloads.querySelector(".bg-status-error")).toBeNull();
    unmount();

    renderTree(true, { deployments: "warn", pods: "error" });
    expect(screen.getByRole("button", { name: /^Workloads/ }).querySelector(".bg-status-error")).toBeTruthy();
  });
});
