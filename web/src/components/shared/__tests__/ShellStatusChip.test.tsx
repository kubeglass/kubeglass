// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { ShellStatusChip } from "../ShellStatusChip";

let healthState = { data: { healthy: true }, isError: false };
let latestDataUpdatedAt: number | undefined;
let activeFetches = 0;

vi.mock("@tanstack/react-query", () => ({
  useIsFetching: () => activeFetches,
}));

vi.mock("@/hooks/cluster/useHealthCheck", () => ({
  useHealthCheck: () => healthState,
}));

vi.mock("@/hooks/useLatestDataUpdatedAt", () => ({
  useLatestDataUpdatedAt: () => latestDataUpdatedAt,
}));

vi.mock("../DataFreshness", () => ({
  DataFreshness: ({ dataUpdatedAt }: { dataUpdatedAt: number }) => <span>fresh:{dataUpdatedAt}</span>,
}));

describe("ShellStatusChip", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: vi.fn(() => null),
    });
    healthState = { data: { healthy: true }, isError: false };
    latestDataUpdatedAt = undefined;
    activeFetches = 0;
  });

  it("shows offline state when the backend is disconnected", () => {
    healthState = { data: { healthy: false }, isError: true };
    render(<ShellStatusChip />);
    expect(screen.getByText("Offline")).toBeTruthy();
  });

  it("says why the cluster can't be used, and that a slow one isn't offline", () => {
    healthState = { data: { healthy: false, reason: "cluster", why: { reason: "pluginMissing", program: "aws" } }, isError: false } as unknown as typeof healthState;
    const { unmount } = render(<ShellStatusChip />);
    expect(screen.getByRole("status", { name: "Cluster: Plugin not installed. KubeGlass checks again in the background." })).toBeTruthy();
    unmount();
    healthState = { data: { healthy: false, reason: "cluster", why: { reason: "slow" } }, isError: false } as unknown as typeof healthState;
    render(<ShellStatusChip />);
    expect(screen.getByText("Slow")).toBeTruthy();
    expect(screen.queryByText("Offline")).toBeNull();
  });

  it("shows freshness when recent data exists", () => {
    latestDataUpdatedAt = 1234;
    render(<ShellStatusChip />);
    expect(screen.getByText("Live")).toBeTruthy();
    expect(screen.getByText("fresh:1234")).toBeTruthy();
  });

  it("shows connecting state before the first query has completed", () => {
    render(<ShellStatusChip />);
    expect(screen.getByText("Connecting")).toBeTruthy();
    expect(screen.getByText("Waiting for data")).toBeTruthy();
  });

  it("shows syncing state while refreshing with known data", () => {
    latestDataUpdatedAt = 42;
    activeFetches = 2;
    render(<ShellStatusChip />);
    expect(screen.getByText("Syncing")).toBeTruthy();
  });

  it("has no accessibility violations", async () => {
    latestDataUpdatedAt = 42;
    const { container } = render(<ShellStatusChip />);
    expect(await axe(container)).toHaveNoViolations();
  });
});