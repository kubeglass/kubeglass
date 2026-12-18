// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { buildRegistry } from "@/kinds/registry";
import type { Vpa } from "@/lib/vpa";

import { VpaOverview } from "../VpaOverview";

const pods = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/hooks/kube-query", () => ({ usePods: () => ({ data: pods.list }), kubeRetry: () => false }));
vi.mock("@/kinds/useKindRegistry", () => ({ useKindRegistry: () => buildRegistry(undefined) }));

const target = {
  spec: {
    selector: { matchLabels: { app: "web" } },
    template: { spec: { containers: [{ name: "app", resources: { requests: { cpu: "100m", memory: "128Mi" } } }] } },
  },
};

function wrap(ui: React.ReactNode) {
  const client = new QueryClient();
  client.setQueryData(["vpa-target", "apps", "deployments", "shop", "web"], target);
  return <QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>;
}

const vpa: Vpa = {
  metadata: { name: "web", namespace: "shop" },
  spec: {
    targetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
    updatePolicy: { updateMode: "Off" },
    resourcePolicy: { containerPolicies: [{ containerName: "*", maxAllowed: { cpu: "2", memory: "2Gi" } }] },
  },
  status: {
    recommendation: { containerRecommendations: [{ containerName: "app", lowerBound: { cpu: "180m", memory: "90Mi" }, target: { cpu: "250m", memory: "96Mi" }, upperBound: { cpu: "600m", memory: "120Mi" } }] },
    conditions: [{ type: "RecommendationProvided", status: "True" }, { type: "LowConfidence", status: "True" }],
  },
};

describe("VpaOverview", () => {
  it("puts the pod template's requests against the recommendation when no pod runs", () => {
    pods.list = [];
    render(wrap(<VpaOverview data={vpa} namespace="shop" />));
    expect(screen.getByRole("link", { name: "Deployment/web" })).toBeTruthy();
    expect(screen.getByText("Off: recommends only and changes no pods")).toBeTruthy();
    expect(screen.getByText("No pod runs, so requests now are the Deployment's pod template's.")).toBeTruthy();
    expect(screen.getByText("max cpu 2 cores, memory 2Gi")).toBeTruthy();
    const cpu = screen.getByText("cpu", { selector: "span" }).closest("li")!;
    expect(within(cpu).getByText("100m")).toBeTruthy();
    expect(within(cpu).getByText("250m")).toBeTruthy();
    expect(within(cpu).getByText("lower 180m, upper 600m")).toBeTruthy();
    expect(within(cpu).getByText("Below the lower bound: the pods ask for less than they use.")).toBeTruthy();
    const mem = screen.getByText("memory", { selector: "span" }).closest("li")!;
    expect(within(mem).getByText("Above the upper bound: the pods ask for more than they use.")).toBeTruthy();
    expect(screen.getByText("Low confidence")).toBeTruthy();
    expect(screen.getByText(/It has little usage history yet/)).toBeTruthy();
  });

  it("takes the running pods' requests, which the VPA may have set", () => {
    pods.list = [{
      metadata: { namespace: "shop", labels: { app: "web" } },
      spec: { containers: [{ name: "app", resources: { requests: { cpu: "250m", memory: "96Mi" } } }] },
      status: { phase: "Running" },
    }];
    render(wrap(<VpaOverview data={vpa} namespace="shop" />));
    expect(screen.getByText("Requests now are the running pods'.")).toBeTruthy();
    expect(screen.getAllByText("Within the bounds.")).toHaveLength(2);
  });

  it("says when there is no recommendation yet", () => {
    pods.list = [];
    render(wrap(<VpaOverview data={{ ...vpa, status: { conditions: [{ type: "RecommendationProvided", status: "False" }] } }} namespace="shop" />));
    expect(screen.getByText("No recommendation yet.")).toBeTruthy();
    expect(screen.getByText("It needs some minutes of usage from the target's pods before it recommends anything.")).toBeTruthy();
  });
});
