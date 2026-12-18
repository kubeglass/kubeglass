// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { ApiError } from "@/lib/api";

import { PageSyncStatus } from "../PageSyncStatus";

let healthState: { data: { healthy: boolean; reason?: string } | undefined; isError: boolean } = { data: { healthy: true }, isError: false };

vi.mock("@/hooks/cluster/useHealthCheck", () => ({
  useHealthCheck: () => healthState,
}));

vi.mock("../DataFreshness", () => ({
  DataFreshness: ({ dataUpdatedAt }: { dataUpdatedAt: number }) => <span>fresh:{dataUpdatedAt}</span>,
}));

describe("PageSyncStatus", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: vi.fn(() => null),
    });
    healthState = { data: { healthy: true }, isError: false };
  });

  it("shows offline recovery messaging when disconnected", () => {
    healthState = { data: { healthy: false }, isError: true };
    render(<PageSyncStatus />);
    expect(screen.getByText("Offline")).toBeTruthy();
    expect(screen.getByText(/last data received/i)).toBeTruthy();
  });

  // With KubeGlass stopped the strip said the cluster would reconnect, while the banner above said KubeGlass was gone.
  it("says what it waits for: KubeGlass, or the cluster behind it", () => {
    healthState = { data: { healthy: false, reason: "network" }, isError: false };
    const { unmount } = render(<PageSyncStatus />);
    expect(screen.getByRole("status")).toHaveTextContent("Showing the last data received until KubeGlass answers again.");
    unmount();
    healthState = { data: { healthy: false, reason: "cluster" }, isError: false };
    render(<PageSyncStatus />);
    expect(screen.getByRole("status")).toHaveTextContent("Showing the last data received until the cluster reconnects.");
  });

  it("doesn't say offline before the first health check has answered", () => {
    healthState = { data: undefined, isError: false };
    const { container } = render(<PageSyncStatus dataUpdatedAt={77} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows pending label when a manual operation is running", () => {
    render(<PageSyncStatus pendingLabel="Scanning connected clusters…" dataUpdatedAt={42} />);
    expect(screen.getByText("Scanning connected clusters…")).toBeTruthy();
    expect(screen.getByText("fresh:42")).toBeTruthy();
  });

  it("stays out of the way while data is loaded, even during background refetches", () => {
    const { container } = render(<PageSyncStatus isRefreshing dataUpdatedAt={77} idleLabel="Pods are current" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows refresh messaging until the first data arrives", () => {
    render(<PageSyncStatus isRefreshing />);
    expect(screen.getByText("Refreshing data…")).toBeTruthy();
  });

  it("shows waiting state before first sync", () => {
    render(<PageSyncStatus idleLabel="Inventory is current" />);
    expect(screen.getByText("Inventory is current")).toBeTruthy();
    expect(screen.getByText(/waiting for the first data/i)).toBeTruthy();
  });

  it("says there is no access instead of current when the list is forbidden", () => {
    render(<PageSyncStatus idleLabel="Pods are current" error={new ApiError(403, "Forbidden", null)} />);
    expect(screen.getByText("No access")).toBeTruthy();
    expect(screen.queryByText("Pods are current")).toBeNull();
    expect(screen.queryByText(/waiting for the first data/i)).toBeNull();
  });

  it("keeps the data age when a refresh fails", () => {
    render(<PageSyncStatus idleLabel="Pods are current" dataUpdatedAt={99} error={new Error("boom")} />);
    expect(screen.getByText("Couldn't refresh")).toBeTruthy();
    expect(screen.getByText("fresh:99")).toBeTruthy();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<PageSyncStatus idleLabel="Fleet health is current" />);
    expect(await axe(container)).toHaveNoViolations();
  });
});