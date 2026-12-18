// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A fix in the banner that worked (Revert change) took the banner, and the
 * focus on its button, away: the focus fell to the page's body, and a
 * screen reader user lost their place.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: { data: [] } }) }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: () => Promise.resolve(undefined), getText: () => Promise.resolve(""), post: () => Promise.resolve(undefined) } }));

import { ProblemBanner } from "@/components/detail/ProblemBanner";
import { currentRegistry } from "@/kinds/registry";
import type { Summary } from "@/kinds/types";

const crashing: Summary = { tone: "error", state: "Degraded", problem: "Unavailable", message: "1 of 2 pods unavailable" };
const fine: Summary = { tone: "ok", state: "Available" };

function page(summary: Summary) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <h1 tabIndex={-1}>web</h1>
        <ProblemBanner kindDef={currentRegistry().resolve("deployments")} namespace="shop" name="web" resource={{ kind: "Deployment", metadata: { name: "web", namespace: "shop" } }} summary={summary} compact />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("ProblemBanner", () => {
  it("gives the focus to the page's heading when it goes with the focus in it", () => {
    const view = render(page(crashing));
    const details = screen.getByRole("button", { name: /Details/ });
    details.focus();
    view.rerender(page(fine));
    expect(screen.queryByRole("button", { name: /Details/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "web" })).toHaveFocus();
  });

  it("leaves the focus alone when it was elsewhere", () => {
    const view = render(page(crashing));
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    view.rerender(page(fine));
    expect(outside).toHaveFocus();
    outside.remove();
  });
});
