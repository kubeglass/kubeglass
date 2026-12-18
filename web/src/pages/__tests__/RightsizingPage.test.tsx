// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const mockUseRightsizing = vi.fn();

vi.mock("@/hooks/operations/useRightsizing", () => ({
  useRightsizing: () => mockUseRightsizing(),
}));

vi.mock("@/stores/appStore", () => ({
  useAppStore: (selector: (state: { currentNamespace: string }) => string) =>
    selector({ currentNamespace: "all" }),
}));

vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useAllowedNamespaces: () => [],
}));

vi.mock("@/components/shared/PageScaffold", () => ({
  PageScaffold: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/shared/EmptyState", () => ({
  PageSkeleton: () => <div data-testid="page-skeleton" />,
}));

vi.mock("@/components/shared/QueryError", () => ({
  QueryError: () => <div>query error</div>,
}));

vi.mock("@/components/ui", () => ({
  Select: ({ value, onChange, options, ...props }: {
    value: string;
    onChange: (value: string) => void;
    options: Array<{ value: string; label: string }>;
  }) => (
    <select value={value} onChange={(event) => onChange(event.target.value)} {...props}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

import RightsizingPage from "@/pages/RightsizingPage";

describe("RightsizingPage", () => {
  it("shows a missing-metrics empty state instead of a healthy one", () => {
    mockUseRightsizing.mockReturnValue({
      data: {
        recommendations: [],
        summary: {
          totalPods: 6,
          podsAnalyzed: 0,
          overProvisioned: 0,
          underProvisioned: 0,
          noRequests: 0,
          noLimits: 0,
          totalCpuSavingsMillis: 0,
          totalMemorySavingsBytes: 0,
        },
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    });

    render(<RightsizingPage />);

    expect(screen.getByText("No usage data")).toBeInTheDocument();
    expect(screen.getByText(/can.t compare it with requests yet/i)).toBeInTheDocument();
    expect(screen.getByText(/couldn.t read live CPU or memory usage/i)).toBeInTheDocument();
    expect(screen.queryByText(/All analyzed pods look well-configured/i)).not.toBeInTheDocument();
  });

  it("does not crash when recommendations are missing from the payload", () => {
    mockUseRightsizing.mockReturnValue({
      data: {
        summary: {
          totalPods: 4,
          podsAnalyzed: 0,
          overProvisioned: 0,
          underProvisioned: 0,
          noRequests: 0,
          noLimits: 0,
          totalCpuSavingsMillis: 0,
          totalMemorySavingsBytes: 0,
        },
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    });

    render(<RightsizingPage />);

    expect(screen.getByText("No usage data")).toBeInTheDocument();
    expect(screen.getByText("0 recommendations")).toBeInTheDocument();
  });

  // A 2000Mi request read 2Gi here and 2000Mi on the node's page; 1065Mi used read 1Gi.
  it("writes a request as the spec does and usage in whole Mi", () => {
    const MI = 1024 * 1024;
    mockUseRightsizing.mockReturnValue({
      data: {
        recommendations: [{
          namespace: "shop", podName: "web-1", containerName: "app", severity: "info", message: "", category: "over-provisioned",
          cpuRequestMillis: 500, cpuLimitMillis: 1000, memoryRequestBytes: 2000 * MI, memoryLimitBytes: 4000 * MI,
          cpuUsageCores: 0.05, memoryUsageBytes: 1065 * MI, suggestedCpuMillis: 70, cpuSavingsMillis: 430, suggestedMemoryBytes: 1200 * MI, memorySavingsBytes: 800 * MI,
        }],
        summary: { totalPods: 1, podsAnalyzed: 1, overProvisioned: 1, underProvisioned: 0, noRequests: 0, noLimits: 0, totalCpuSavingsMillis: 430, totalMemorySavingsBytes: 2000 * MI, minCpuSavingsMillis: 100, minMemorySavingsBytes: 128 * MI, smallSavings: 0 },
      },
      isLoading: false, isError: false, error: null, refetch: vi.fn(),
    });
    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);
    const memory = within(screen.getAllByRole("row")[1]!).getAllByRole("cell")[3]!;
    expect(memory).toHaveTextContent(/^2000Mi→suggested/);
    expect(memory).toHaveTextContent("uses 1065Mi (53%) · frees 800Mi");
    // The total is a sum of requests freed, written as they are.
    expect(screen.getByText("Memory to free").parentElement).toHaveTextContent("2000Mi");
  });

  it("lists one row per container, CPU and memory side by side, and labels limits and requests", () => {
    const MI = 1024 * 1024;
    const rec = (over: Record<string, unknown>) => ({
      namespace: "shop", podName: "web-1", containerName: "app", severity: "info", message: "",
      cpuRequestMillis: 500, cpuLimitMillis: 1000, memoryRequestBytes: 512 * MI, memoryLimitBytes: 1024 * MI,
      cpuUsageCores: 0.05, memoryUsageBytes: 100 * MI, ...over,
    });
    mockUseRightsizing.mockReturnValue({
      data: {
        recommendations: [
          rec({ category: "over-provisioned", suggestedCpuMillis: 70, cpuSavingsMillis: 430, suggestedMemoryBytes: 131 * MI, memorySavingsBytes: 381 * MI }),
          rec({ podName: "db-0", severity: "critical", category: "under-provisioned", cpuUsageCores: 0.95, suggestedCpuMillis: 1600 }),
        ],
        summary: {
          totalPods: 2, podsAnalyzed: 2, overProvisioned: 1, underProvisioned: 1, noRequests: 0, noLimits: 0,
          totalCpuSavingsMillis: 430, totalMemorySavingsBytes: 381 * MI, minCpuSavingsMillis: 100, minMemorySavingsBytes: 128 * MI, smallSavings: 3,
        },
        skippedNamespaces: ["payments"],
        namespacesLeftOut: 40,
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);

    const rows = screen.getAllByRole("row").slice(1);
    // Near its limit first, then the savings.
    expect(rows.map((r) => within(r).getAllByRole("cell")[0]!.textContent)).toEqual([expect.stringContaining("db-0"), expect.stringContaining("web-1")]);
    const [cpu, memory] = within(rows[1]!).getAllByRole("cell").slice(2);
    expect(cpu).toHaveTextContent("500m→suggested70m");
    expect(cpu).toHaveTextContent("uses 50m (10%) · frees 430m");
    expect(memory).toHaveTextContent("512Mi→suggested131Mi");
    expect(memory).toHaveTextContent("uses 100Mi (20%) · frees 381Mi");
    // The row near its limit shows the limit the use is near, and why.
    expect(within(rows[0]!).getAllByRole("cell")[2]).toHaveTextContent("Limit 1 core→suggested1.6 cores");
    expect(within(rows[0]!).getAllByRole("cell")[2]).toHaveTextContent("(95% of the limit)");
    expect(rows[0]).toHaveTextContent("may be throttled");
    // What is listed, and what is left out.
    expect(screen.getByText(/at least 100m of CPU or 128Mi of memory/)).toHaveTextContent("3 more workload containers request a little more than they use.");
    expect(screen.getByText(/one reading of current usage/)).toBeInTheDocument();
    expect(screen.getByText("You can't list pods in payments, so it isn't included.")).toBeInTheDocument();
    expect(screen.getByText("40 more namespaces you can see weren't read. To choose the namespaces read, add them under Settings › Clusters › Allowed namespaces.")).toBeInTheDocument();
  });

  // A Deployment's replicas are one recommendation, which names and links
  // the workload, not one of its pods, and says how many pods it covers.
  it("names a workload's recommendation by the workload, with how many pods it covers", () => {
    const MI = 1024 * 1024;
    const rec = (over: Record<string, unknown>) => ({
      namespace: "shop", containerName: "app", severity: "info", category: "over-provisioned", message: "",
      cpuRequestMillis: 1000, cpuLimitMillis: 0, memoryRequestBytes: 1024 * MI, memoryLimitBytes: 0,
      cpuUsageCores: 0.35, memoryUsageBytes: 405 * MI, suggestedCpuMillis: 460, cpuSavingsMillis: 1620, ...over,
    });
    mockUseRightsizing.mockReturnValue({
      data: {
        recommendations: [
          rec({ podName: "web-7f9c-a", owner: { apiVersion: "apps/v1", kind: "Deployment", name: "web" }, pods: 3 }),
          rec({ podName: "debug", pods: 1, cpuSavingsMillis: 540 }),
          rec({ podName: "api-5d4c-a", owner: { apiVersion: "apps/v1", kind: "Deployment", name: "api" }, pods: 3, podsWithUsage: 1, cpuSavingsMillis: 300 }),
        ],
        summary: {
          totalPods: 4, podsAnalyzed: 4, overProvisioned: 2, underProvisioned: 0, noRequests: 0, noLimits: 0,
          totalCpuSavingsMillis: 2460, totalMemorySavingsBytes: 0, minCpuSavingsMillis: 100, minMemorySavingsBytes: 128 * MI, smallSavings: 0,
        },
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);

    const [workload, pod, partly] = screen.getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]!);
    expect(within(workload!).getByRole("link", { name: "web" })).toHaveAttribute("href", "/resources/deployments/shop/web");
    expect(workload).toHaveTextContent("web / app");
    expect(workload).toHaveTextContent("shop · Deployment · 3 pods");
    expect(within(workload!).queryByRole("link", { name: "web-7f9c-a" })).toBeNull();
    // A pod without a workload is its own, as before.
    expect(within(pod!).getByRole("link", { name: "debug" })).toHaveAttribute("href", "/resources/pods/shop/debug");
    expect(pod).not.toHaveTextContent("pods");
    // A row sized on some of its pods says so: a replica without usage yet.
    expect(partly).toHaveTextContent("shop · Deployment · Usage from 1 of 3 pods");
    // The phone list names them the same way.
    const items = within(screen.getByRole("list", { name: "Workload containers whose requests or limits don't fit their use" })).getAllByRole("listitem");
    expect(within(items[0]!).getByRole("link", { name: "web" })).toHaveAttribute("href", "/resources/deployments/shop/web");
    expect(items[0]).toHaveTextContent("shop · Deployment · 3 pods");
  });

  it("sorts by a column's saving, and back by saving", () => {
    const rec = (podName: string, cpu: number, mem: number) => ({
      namespace: "shop", podName, containerName: "app", severity: "info", category: "over-provisioned", message: "",
      cpuRequestMillis: 1000, cpuLimitMillis: 0, memoryRequestBytes: 1 << 30, memoryLimitBytes: 0, cpuUsageCores: 0.1, memoryUsageBytes: 1 << 20,
      ...(cpu && { suggestedCpuMillis: 1000 - cpu, cpuSavingsMillis: cpu }), ...(mem && { suggestedMemoryBytes: (1 << 30) - mem, memorySavingsBytes: mem }),
    });
    mockUseRightsizing.mockReturnValue({
      data: {
        recommendations: [rec("a", 900, 0), rec("b", 100, 900 << 20)],
        summary: { totalPods: 2, podsAnalyzed: 2, overProvisioned: 2, underProvisioned: 0, noRequests: 0, noLimits: 0, totalCpuSavingsMillis: 1000, totalMemorySavingsBytes: 900 << 20 },
      },
      isLoading: false, isError: false, error: null, refetch: vi.fn(),
    });
    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);
    const order = () => screen.getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]!.textContent?.slice(0, 1));
    // b frees 0.1 of the CPU and all the memory; a 0.9 of the CPU.
    expect(order()).toEqual(["b", "a"]);
    fireEvent.click(screen.getByRole("button", { name: /^CPU/ }));
    expect(order()).toEqual(["a", "b"]);
    expect(screen.getByRole("columnheader", { name: /^CPU/ })).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(screen.getByRole("button", { name: "Sort by saving" }));
    expect(order()).toEqual(["b", "a"]);
  });

  it("shows the use of a container with no requests, and a use of 0m", () => {
    const MI = 1024 * 1024;
    mockUseRightsizing.mockReturnValue({
      data: {
        recommendations: [
          {
            namespace: "shop", podName: "web-1", containerName: "app", severity: "warning", category: "no-requests", message: "",
            cpuRequestMillis: 0, cpuLimitMillis: 0, memoryRequestBytes: 0, memoryLimitBytes: 0,
            cpuUsageCores: 0, memoryUsageBytes: 4 * MI, suggestedCpuMillis: 10, suggestedMemoryBytes: 64 * MI,
          },
          {
            namespace: "shop", podName: "idle-0", containerName: "app", severity: "info", category: "over-provisioned", message: "",
            cpuRequestMillis: 200, cpuLimitMillis: 0, memoryRequestBytes: 0, memoryLimitBytes: 0,
            cpuUsageCores: 0, memoryUsageBytes: MI, suggestedCpuMillis: 10, cpuSavingsMillis: 190,
          },
        ],
        summary: {
          totalPods: 2, podsAnalyzed: 2, overProvisioned: 1, underProvisioned: 0, noRequests: 1, noLimits: 0,
          totalCpuSavingsMillis: 190, totalMemorySavingsBytes: 0,
        },
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);

    const [bare, idle] = screen.getAllByRole("row").slice(1);
    expect(within(bare!).getAllByRole("cell")[3]).toHaveTextContent("no request→suggested64Mi");
    expect(within(bare!).getAllByRole("cell")[3]).toHaveTextContent("uses 4Mi");
    expect(within(idle!).getAllByRole("cell")[2]).toHaveTextContent("uses 0m (0%) · frees 190m");
  });
});

describe("RightsizingPage usage basis", () => {
  const summary = {
    totalPods: 1, podsAnalyzed: 1, overProvisioned: 1, underProvisioned: 0, noRequests: 0, noLimits: 0,
    totalCpuSavingsMillis: 935, totalMemorySavingsBytes: 0,
  };
  const rec = {
    namespace: "shop", podName: "web-1", containerName: "app", severity: "warning", category: "over-provisioned",
    message: "", cpuRequestMillis: 1000, cpuLimitMillis: 2000, memoryRequestBytes: 0, memoryLimitBytes: 0,
    cpuUsageCores: 0.0326, memoryUsageBytes: 0, suggestedCpuMillis: 65, cpuSavingsMillis: 935,
  };
  const result = (data: unknown) => ({ data, isLoading: false, isError: false, error: null, refetch: vi.fn(), dataUpdatedAt: 0 });

  it("says the suggestions come from the 95th percentile of history and how many hours", () => {
    mockUseRightsizing.mockReturnValue(result({ recommendations: [{ ...rec, usageHours: 6.5 }, { ...rec, podName: "web-2", usageHours: 24 }], summary: { ...summary, historyHours: 24 } }));
    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);
    expect(screen.getByText(/95th percentile of each container's usage over the last 24 hours/)).toBeInTheDocument();
    // Only the row with less history than the rest says how much.
    const table = within(screen.getByRole("table"));
    expect(table.getAllByText(/Based on/)).toHaveLength(1);
    expect(table.getByText(/Based on 6.5 hours of usage/)).toBeInTheDocument();
    // A percentile is shown in whole millicores.
    expect(table.getAllByText(/uses 33m \(3%\)/)).toHaveLength(2);
    // Phones get the same rows as a list.
    expect(within(screen.getByRole("list", { name: /requests or limits/ })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("says they come from one reading when there is no history", () => {
    mockUseRightsizing.mockReturnValue(result({ recommendations: [rec], summary }));
    render(<MemoryRouter><RightsizingPage /></MemoryRouter>);
    expect(screen.getByText(/one reading of current usage/)).toBeInTheDocument();
    expect(screen.queryAllByText(/Based on/)).toHaveLength(0);
  });
});
