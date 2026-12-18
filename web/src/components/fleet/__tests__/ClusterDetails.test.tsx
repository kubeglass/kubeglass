// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** An open row of a cluster KubeGlass couldn't check says so about that cluster. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ClusterDetails } from "../ClusterDetails";
import type { FleetRow } from "../fleetRows";

const row: FleetRow = {
  name: "prod-eu", current: false, pinned: false, state: "unknown", nodesHidden: false,
  errors: 0, warnings: 0, partial: false, unavailable: [], unanswered: [], problems: [], alerts: [],
};

describe("ClusterDetails", () => {
  it("says it couldn't check this cluster, not its clusters", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ClusterDetails row={row} actions={{ switchTo: vi.fn(), togglePin: vi.fn(), recheck: vi.fn(), switching: null }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("KubeGlass couldn't check prod-eu for problems. Check again, or open its Overview.")).toBeInTheDocument();
  });
});
