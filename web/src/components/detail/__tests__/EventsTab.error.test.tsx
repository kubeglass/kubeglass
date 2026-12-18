// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

interface EventsQuery { data: unknown; isLoading: boolean; isFetching: boolean; error: unknown; errorUpdatedAt: number; refetch: () => void }
const { query } = vi.hoisted(() => {
  const query: EventsQuery = { data: undefined, isLoading: false, isFetching: false, error: null, errorUpdatedAt: 0, refetch: vi.fn() };
  return { query };
});
vi.mock("@/hooks/kube-query", () => ({ useResourceEvents: () => query }));
vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: { data: [] } }) }));

import { EventsTab } from "../EventsTab";

describe("EventsTab when the events can't be read", () => {
  // kubectl describe leaves Events out when it can't read them; the tab said there were none.
  it("says the user may not list events, not that there are none", () => {
    query.error = new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow listing events here" });
    query.errorUpdatedAt = 1;
    render(<MemoryRouter><EventsTab namespace="shop" kind="Pod" name="web-1" /></MemoryRouter>);
    expect(screen.getByText(/do not allow listing events here/)).toBeInTheDocument();
    expect(screen.queryByText("No events for this resource")).toBeNull();
  });

  it("says a load failed, not that there are none", () => {
    query.error = new ApiError(500, "Internal Server Error", { error: "internal_error", message: "boom" });
    query.errorUpdatedAt = 1;
    render(<MemoryRouter><EventsTab namespace="shop" kind="Deployment" name="web" /></MemoryRouter>);
    expect(screen.getByText("Couldn't load the events")).toBeInTheDocument();
    expect(screen.queryByText(/No events for it or anything it owns/)).toBeNull();
  });
});
