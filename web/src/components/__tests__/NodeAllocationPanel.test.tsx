// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The CPU allocated card and its bar colored the same share two ways,
 * and a failed request showed only its message, which also replaced the
 * numbers when one of the panel's background refreshes failed.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const q = vi.hoisted((): { value: Record<string, unknown> } => ({ value: {} }));
vi.mock("@/hooks/observability/useNodeAllocation", () => ({ useNodeAllocation: () => q.value }));

import { NodeAllocationPanel } from "@/components/NodeAllocationPanel";
import { ApiError } from "@/lib/api";

const data = (pct: number) => ({
  nodeName: "n1", podCount: 1, allocatableCpuMillis: 1000, allocatableMemoryBytes: 1000,
  totalCpuRequestsMillis: pct * 10, totalCpuLimitsMillis: 0, totalMemoryRequestsBytes: 0, totalMemoryLimitsBytes: 0,
  cpuRequestPercent: pct, memoryRequestPercent: 0, pods: [],
});

/** The tone of the CPU card's number and of the CPU bar's requests. */
function tones(pct: number) {
  q.value = { data: data(pct), isLoading: false, error: null, refetch: vi.fn() };
  const { container, unmount } = render(<NodeAllocationPanel nodeName="n1" />);
  const card = screen.getByText(`${pct.toFixed(1)}%`).className.match(/text-status-(\w+)/)?.[1] ?? "plain";
  const fill = container.querySelector<HTMLElement>(".relative.h-3 > div:nth-child(2)")!.className.match(/bg-status-(\w+)/)?.[1] ?? "plain";
  unmount();
  return { card, fill };
}

describe("NodeAllocationPanel", () => {
  it("colors a request share the same on its card and its bar", () => {
    expect(tones(50)).toEqual({ card: "plain", fill: "plain" });
    expect(tones(75)).toEqual({ card: "warning", fill: "warning" });
    expect(tones(92)).toEqual({ card: "error", fill: "error" });
  });

  // One pod's 2000Mi request read 2000Mi in its row and 2Gi in the bar above it.
  it("writes the requests and limits as the pods' own rows do, and allocatable in Gi", () => {
    const MI = 2 ** 20;
    q.value = {
      data: {
        ...data(10), allocatableMemoryBytes: 16290816 * 1024, totalMemoryRequestsBytes: 2000 * MI, totalMemoryLimitsBytes: 4000 * MI,
        pods: [{ name: "web-1", namespace: "shop", status: "Running", containerCount: 1, cpuRequestsMillis: 100, cpuLimitsMillis: 0, memoryRequestsBytes: 2000 * MI, memoryLimitsBytes: 4000 * MI }],
      },
      isLoading: false, error: null, refetch: vi.fn(),
    };
    render(<NodeAllocationPanel nodeName="n1" />);
    expect(screen.getByText(/^2000Mi \/ 15\.5Gi/)).toBeInTheDocument();
    expect(screen.getByText(/Requests:? 2000Mi|2000Mi requested/i)).toBeInTheDocument();
    expect(screen.getByText(/Limits:? 4000Mi|4000Mi limit/i)).toBeInTheDocument();
    expect(screen.getByText(/15\.5Gi allocatable|Allocatable:? 15\.5Gi/i)).toBeInTheDocument();
  });

  // chatty's helper has no limits: its row read "0m" and "0", a limit of zero.
  it("says no limit for a pod a container of which has none, and counts those pods beside the limits", () => {
    const MI = 2 ** 20;
    q.value = {
      data: {
        ...data(10), totalCpuLimitsMillis: 500, totalMemoryLimitsBytes: 256 * MI, unlimitedCpuPods: 1, unlimitedMemoryPods: 1,
        pods: [{ name: "chatty", namespace: "shop", status: "Running", containerCount: 2, cpuRequestsMillis: 0, cpuLimitsMillis: 500, memoryRequestsBytes: 0, memoryLimitsBytes: 256 * MI, cpuUnlimited: true, memoryUnlimited: true }],
      },
      isLoading: false, error: null, refetch: vi.fn(),
    };
    render(<NodeAllocationPanel nodeName="n1" />);
    const row = screen.getByText("chatty").closest("tr")!;
    expect(row.querySelectorAll("td")[3]).toHaveTextContent("no limit");
    expect(row.querySelectorAll("td")[5]).toHaveTextContent("no limit");
    expect(screen.getByText("Limits: 500m, and 1 pod with no limit")).toBeInTheDocument();
    expect(screen.getByText("Limits: 256Mi, and 1 pod with no limit")).toBeInTheDocument();
  });

  it("offers Retry when the allocation couldn't load", () => {
    const refetch = vi.fn();
    q.value = { data: undefined, isLoading: false, error: new ApiError(503, "Service Unavailable", { error: "unavailable", message: "no answer" }), refetch };
    render(<NodeAllocationPanel nodeName="n1" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load node allocation");
    fireEvent.click(screen.getByRole("button", { name: /Retry now|Try again/ }));
    expect(refetch).toHaveBeenCalled();
  });

  it("keeps the numbers on screen when a refresh fails, and says so", () => {
    q.value = { data: data(40), isLoading: false, error: new ApiError(503, "Service Unavailable", { error: "unavailable", message: "no answer" }), refetch: vi.fn() };
    render(<NodeAllocationPanel nodeName="n1" />);
    expect(screen.getByText("40.0%")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Couldn't load node allocation");
  });
});
