// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { PodsCard } from "@/components/detail/PodsCard";

const pod = (name: string, labels: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  metadata: { name, namespace: "shop", labels, creationTimestamp: new Date().toISOString() },
  spec: { nodeName: "node-a", containers: [{ name: "app" }] },
  status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] },
  ...extra,
});

const pods = [
  pod("web-b", { app: "web" }),
  pod("web-a", { app: "web" }, {
    status: { phase: "Running", containerStatuses: [{ name: "app", ready: false, restartCount: 9, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1 } } }] },
  }),
  pod("api-1", { app: "api" }),
];

vi.mock("@/hooks/kube-query", () => ({ usePods: () => ({ data: pods, isLoading: false }) }));
vi.mock("@/hooks/observability/useMetrics", () => ({
  useNamespacePodMetrics: () => ({ data: new Map([["shop/web-b", { cpuCores: 0.25, memoryBytes: 1065 * 2 ** 20 }]]) }),
}));

const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

describe("PodsCard", () => {
  it("lists the selected pods with problems first", () => {
    render(wrap(<PodsCard namespace="shop" selector={{ matchLabels: { app: "web" } }} />));
    expect(screen.getByText("Pods (2)")).toBeTruthy();
    expect(screen.getByText("1 with a problem")).toBeTruthy();
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]!).getByText("web-a")).toBeTruthy();
    expect(within(rows[0]!).getByText("Crash-looping")).toBeTruthy();
    expect(within(rows[1]!).getByText("web-b")).toBeTruthy();
    expect(within(rows[1]!).getByText("250m")).toBeTruthy();
    // In whole Mi, as the Pods list and kubectl top read it.
    expect(within(rows[1]!).getByText("1065Mi")).toBeTruthy();
    expect(screen.queryByText("api-1")).toBeNull();
  });

  it("shows each pod's containers beside its ready count", () => {
    render(wrap(<PodsCard namespace="shop" selector={{ matchLabels: { app: "web" } }} />));
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]!).getByRole("img", { name: "0 of 1 ready; app: CrashLoopBackOff, 9 restarts" })).toHaveTextContent("0/1");
    expect(within(rows[1]!).getByRole("img", { name: "1 of 1 ready" })).toHaveTextContent("1/1");
  });

  // A NetworkPolicy's empty podSelector selects every pod in its namespace, where a Service's selects none.
  it("lists every pod in the namespace for a selector that selects them all", () => {
    render(wrap(<PodsCard namespace="shop" every />));
    expect(screen.getByText("Pods (3)")).toBeTruthy();
  });

  it("lists a node's pods with their namespace", () => {
    render(wrap(<PodsCard namespace="" nodeName="node-a" />));
    expect(screen.getByText("Pods (3)")).toBeTruthy();
    expect(screen.getAllByText("shop").length).toBe(3);
  });

  it("fits narrow cards by dropping columns, never Name or Status", () => {
    render(wrap(<PodsCard namespace="" nodeName="node-a" />));
    const headers = screen.getAllByRole("columnheader");
    const droppable = headers.filter((h) => h.className.split(" ").includes("hidden")).map((h) => h.textContent);
    expect(droppable).toEqual(["Ready", "Restarts", "Age", "Namespace", "CPU", "Memory"]);
    // Least useful first: the narrower the card a column needs, the longer it stays.
    const minWidth = (name: string) => Number(/@min-\[(\d+)rem\]/.exec(headers.find((h) => h.textContent === name)!.className)?.[1]);
    const byWidth = [...droppable].sort((a, b) => minWidth(b) - minWidth(a));
    expect(byWidth).toEqual(["Age", "Namespace", "CPU", "Memory", "Ready", "Restarts"]);
    // Name takes what is left and truncates.
    expect(headers[0]!.className).toContain("max-w-0");
  });
});
