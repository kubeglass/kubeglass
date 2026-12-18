// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { Pdb } from "@/lib/pdb";

import { PdbOverview } from "../PdbOverview";

const pod = (name: string, node: string, labels = { app: "db" }) => ({
  metadata: { name, namespace: "shop", labels },
  spec: { nodeName: node },
  status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
});

const pods = [pod("db-0", "node-c"), pod("web-1", "node-a", { app: "web" }), pod("web-2", "node-b", { app: "web" })];
const shown = { pods };

const nodes = vi.hoisted(() => ({ data: undefined as unknown[] | undefined }));
vi.mock("@/hooks/kube-query", () => ({
  usePods: () => ({ data: shown.pods, isLoading: false }),
  usePodDisruptionBudgets: () => ({ data: [] }),
  useNodes: () => ({ data: nodes.data }),
}));

const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

const pdb = (spec: Pdb["spec"], status: Pdb["status"]): Pdb => ({ metadata: { name: "x", namespace: "shop" }, spec, status });

describe("PdbOverview", () => {
  it("shows a budget that wants every pod, and the node a drain would stop on", () => {
    render(wrap(<PdbOverview
      data={pdb(
        { minAvailable: 1, selector: { matchLabels: { app: "db" } } },
        {
          currentHealthy: 1, desiredHealthy: 1, expectedPods: 1, disruptionsAllowed: 0,
          conditions: [{ type: "DisruptionAllowed", status: "False", reason: "InsufficientPods", message: "" }],
        },
      )}
      namespace="shop"
    />));
    expect(screen.getByText("Allows no disruption now")).toBeTruthy();
    expect(screen.getByText(/It wants its only pod healthy, so it never allows a disruption/)).toBeTruthy();
    expect(screen.getByText("At least 1 available")).toBeTruthy();
    const drain = screen.getByRole("region", { name: "Drain check" });
    expect(within(drain).getByRole("link", { name: "node-c" }).getAttribute("href")).toBe("/resources/nodes/node-c");
    expect(within(drain).getByText("Stops a drain")).toBeTruthy();
    expect(within(drain).getByText("db-0")).toBeTruthy();
    expect(within(drain).queryByText("node-a")).toBeNull();
    expect(screen.getByText("Allows no disruption")).toBeTruthy();
    expect(screen.getByText("No more pods may go without falling below the budget.")).toBeTruthy();
  });

  it("lets drains pass where the budget allows", () => {
    render(wrap(<PdbOverview
      data={pdb({ maxUnavailable: 1, selector: { matchLabels: { app: "web" } } }, { currentHealthy: 2, desiredHealthy: 1, expectedPods: 2, disruptionsAllowed: 1 })}
      namespace="shop"
    />));
    expect(screen.getByText("Allows 1 disruption now")).toBeTruthy();
    expect(screen.queryByText(/never allows a disruption/)).toBeNull();
    const drain = screen.getByRole("region", { name: "Drain check" });
    expect(within(drain).getAllByText("Drain passes")).toHaveLength(2);
    expect(within(drain).getAllByText("A drain can evict its pod here now.")).toHaveLength(2);
    expect(screen.getByText("At most 1 unavailable")).toBeTruthy();
  });

  it("says what an empty selector covers", () => {
    render(wrap(<PdbOverview data={pdb({ maxUnavailable: "10%", selector: {} }, { expectedPods: 0 })} namespace="shop" />));
    expect(screen.getByText("Covers no pods")).toBeTruthy();
    expect(screen.getByText("Every pod in the namespace")).toBeTruthy();
  });

  it("says a drain of the only node blocks: the evicted pods have nowhere to start again", () => {
    nodes.data = [{ metadata: { name: "node-a" }, spec: {}, status: { conditions: [{ type: "Ready", status: "True" }] } }];
    shown.pods = [pod("web-1", "node-a", { app: "web" }), pod("web-2", "node-a", { app: "web" })];
    try {
      render(wrap(<PdbOverview
        data={pdb({ minAvailable: 1, selector: { matchLabels: { app: "web" } } }, { currentHealthy: 2, desiredHealthy: 1, expectedPods: 2, disruptionsAllowed: 1 })}
        namespace="shop"
      />));
      const check = screen.getByRole("region", { name: "Drain check" });
      expect(within(check).getAllByText("Stops a drain").length).toBeGreaterThan(0);
      expect(check).toHaveTextContent("no other node");
    } finally {
      nodes.data = undefined;
      shown.pods = pods;
    }
  });
});
