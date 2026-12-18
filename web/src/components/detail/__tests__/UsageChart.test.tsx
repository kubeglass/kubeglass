// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { UsageChart } from "@/components/detail/UsageChart";
import type * as UsageHistoryModule from "@/hooks/observability/useUsageHistory";
import type { UsageHistory, UsageRange } from "@/hooks/observability/useUsageHistory";
import { useAppStore } from "@/stores/appStore";

const MI = 1024 ** 2;
let history: Partial<UsageHistory> | undefined;
let error: Error | null = null;
let livePod: { containers: { name: string; cpuCores: number; memoryBytes: number }[] } | null = null;
vi.mock("@/hooks/observability/useMetrics", () => ({ usePodMetrics: (ns: string) => ({ data: ns ? livePod : undefined }) }));
const calls: UsageRange[] = [];

vi.mock("@/hooks/observability/useUsageHistory", async (importOriginal) => ({
  ...(await importOriginal<typeof UsageHistoryModule>()),
  useUsageHistory: (_kind: string, _ns: string, _name: string, range: UsageRange) => {
    calls.push(range);
    return { data: history, error, isPending: !history && !error, isError: !!error, isPlaceholderData: false, refetch: vi.fn(), dataUpdatedAt: new Date(2026, 9, 6, 10, 2).getTime() };
  },
}));

// 10:00, 10:01, 10:02 local time.
const t0 = new Date(2026, 9, 6, 10, 0, 0).getTime() / 1000;
const ok: UsageHistory = {
  kind: "pod",
  namespace: "shop",
  name: "web-1",
  range: "1h",
  stepSeconds: 60,
  times: [t0, t0 + 60, t0 + 120],
  source: "metrics-server",
  state: "ok",
  total: { cpu: [0.05, null, 0.07], memory: [120 * MI, null, 130 * MI] },
  containers: [
    { name: "app", cpu: [0.04, null, 0.06], memory: [100 * MI, null, 110 * MI], requests: { cpuCores: 0.1 }, limits: { cpuCores: 0.5 } },
    { name: "proxy", cpu: [0.01, null, 0.01], memory: [20 * MI, null, 20 * MI], requests: { cpuCores: 0.05 }, limits: {} },
  ],
  requests: { cpuCores: 0.15, memoryBytes: 128 * MI },
  limits: {},
};

describe("UsageChart", () => {
  beforeEach(() => {
    history = undefined;
    error = null;
    calls.length = 0;
  });

  it("says it is collecting before the first points", () => {
    history = { ...ok, state: "collecting", total: { cpu: [null, null, null], memory: [null, null, null] } };
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    expect(screen.getByRole("status")).toHaveTextContent("Collecting… first points in a minute.");
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  });

  it("gives the command to install metrics-server when there is none", () => {
    history = { ...ok, state: "not-installed" };
    render(<UsageChart kind="node" name="n1" />);
    expect(screen.getByText(/metrics-server isn't installed/)).toBeInTheDocument();
    expect(screen.getByText(/kubectl apply -f https:\/\/github.com\/kubernetes-sigs\/metrics-server/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /How to install metrics-server/ })).toHaveAttribute("target", "_blank");
    expect(screen.queryByText(/From metrics-server/)).not.toBeInTheDocument();
  });

  // KubeGlass's cluster needn't be kubectl's current context, so the command names it.
  it("gives the install command for the page's cluster", () => {
    const before = useAppStore.getState().currentContext;
    useAppStore.setState({ currentContext: "kind-dev" });
    history = { ...ok, state: "not-installed" };
    render(<UsageChart kind="node" name="n1" />);
    expect(screen.getByText(/^kubectl --context 'kind-dev' apply -f https:/)).toBeInTheDocument();
    useAppStore.setState({ currentContext: before });
  });

  it("says why there is no usage for a pod that isn't running", () => {
    history = { ...ok, state: "not-running" };
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    expect(screen.getByText("No usage: the pod isn't running.")).toBeInTheDocument();
  });

  it("charts CPU and memory with the newest value, the peak and the requests", () => {
    history = ok;
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    const [cpu, memory] = screen.getAllByRole("slider");
    expect(cpu).toHaveAccessibleName("CPU over the last hour");
    expect(memory).toHaveAccessibleName("Memory over the last hour");
    expect(cpu).toHaveAttribute("aria-valuetext", "10:02: 70m, requests 150m");
    expect(screen.getByText("peak 70m · requests 150m")).toBeInTheDocument();
    expect(screen.getByText(/From metrics-server, kept by KubeGlass for 24 hours/)).toBeInTheDocument();
  });

  it("moves through the times with the arrow keys", async () => {
    history = ok;
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    const cpu = screen.getAllByRole("slider")[0]!;
    cpu.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(cpu).toHaveAttribute("aria-valuetext", "10:01: no data, requests 150m");
    await userEvent.keyboard("{Home}");
    expect(cpu).toHaveAttribute("aria-valuetext", "10:00: 50m, requests 150m");
    // The other chart follows the same time.
    expect(screen.getAllByRole("slider")[1]).toHaveAttribute("aria-valuetext", "10:00: 120Mi, requests 128Mi");
  });

  it("takes Escape to hide the reading, so the page stays; Escape again is the page's", async () => {
    history = ok;
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    const cpu = screen.getAllByRole("slider")[0]!;
    cpu.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(fireEvent.keyDown(cpu, { key: "Escape" })).toBe(false);
    expect(fireEvent.keyDown(cpu, { key: "Escape" })).toBe(true);
  });

  it("shows one container against its own request and limit", async () => {
    history = ok;
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Container" }), "app");
    expect(screen.getAllByRole("slider")[0]).toHaveAttribute("aria-valuetext", "10:02: 60m, request 100m, limit 500m");
  });

  it("asks for another range and lists the values as a table", async () => {
    history = ok;
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    await userEvent.click(screen.getByRole("button", { name: "24h" }));
    expect(calls.at(-1)).toBe("24h");
    await userEvent.click(screen.getByRole("button", { name: "Table" }));
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(rows[1]).toHaveTextContent("10:0270m130Mi");
  });

  it("keeps the chart when a refresh fails, and says it couldn't refresh", () => {
    history = ok;
    error = new TypeError("Failed to fetch");
    render(<MemoryRouter><UsageChart kind="pod" namespace="shop" name="web-1" /></MemoryRouter>);
    expect(screen.getByText("Couldn't refresh the usage:")).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load the usage.")).toBeNull();
    // Both charts are still there.
    expect(screen.getAllByRole("slider")).toHaveLength(2);
  });

  it("tells a user without access to the namespace's metrics", async () => {
    const { ApiError } = await import("@/lib/api");
    error = Object.assign(Object.create(ApiError.prototype) as InstanceType<typeof ApiError>, { status: 403, message: "forbidden" });
    render(<UsageChart kind="pod" namespace="bank" name="api-1" />);
    expect(screen.getByText("You can't read the metrics in this namespace.")).toBeInTheDocument();
  });

  // A viewer's pod said KubeGlass may not read the cluster's metrics while its Containers card showed them.
  it("says it is collecting, not that it may not read metrics, when the pod's usage can be read now", () => {
    history = { ...ok, state: "forbidden", total: { cpu: [null, null, null], memory: [null, null, null] } };
    livePod = { containers: [{ name: "app", cpuCores: 0.01, memoryBytes: 10 * MI }] };
    render(<UsageChart kind="pod" namespace="shop" name="web-1" />);
    expect(screen.getByText("Collecting… first points in a minute.")).toBeInTheDocument();
    expect(screen.queryByText(/may not read this cluster's metrics/)).toBeNull();
    livePod = null;
  });

  it("says KubeGlass may not read the namespace's metrics when nothing can be read there", () => {
    history = { ...ok, namespace: "shop", state: "forbidden", total: { cpu: [null, null, null], memory: [null, null, null] } };
    livePod = null;
    render(<UsageChart kind="deployment" namespace="shop" name="web" />);
    expect(screen.getByText("KubeGlass may not read the pod metrics in shop, so it keeps no usage history here.")).toBeInTheDocument();
  });

  it("says KubeGlass may not read the cluster's metrics for a node", () => {
    history = { ...ok, kind: "node", namespace: undefined, state: "forbidden", total: { cpu: [null, null, null], memory: [null, null, null] } };
    livePod = null;
    render(<UsageChart kind="node" name="n1" />);
    expect(screen.getByText(/may not read this cluster's metrics/)).toBeInTheDocument();
  });
});
