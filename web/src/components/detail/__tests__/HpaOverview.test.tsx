// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { Hpa } from "@/lib/hpa";

import { HpaOverview } from "../HpaOverview";

const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

const hpa = (over: { spec?: Partial<NonNullable<Hpa["spec"]>>; status?: Partial<NonNullable<Hpa["status"]>> } = {}): Hpa => ({
  metadata: { name: "web", namespace: "shop" },
  spec: {
    scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
    minReplicas: 2,
    maxReplicas: 8,
    metrics: [{ type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: 70 } } }],
    ...over.spec,
  },
  status: {
    currentReplicas: 3,
    desiredReplicas: 3,
    lastScaleTime: new Date(Date.now() - 42 * 60_000).toISOString(),
    currentMetrics: [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: 58 } } }],
    conditions: [
      { type: "ScalingLimited", status: "False", reason: "DesiredWithinRange", message: "the desired count is within the acceptable range" },
      { type: "AbleToScale", status: "True", reason: "ReadyForNewScale" },
      { type: "ScalingActive", status: "True", reason: "ValidMetricFound" },
    ],
    ...over.status,
  },
});

describe("HpaOverview", () => {
  it("shows the target, where the count sits between min and max, and each metric against its target", () => {
    render(wrap(<HpaOverview data={hpa()} namespace="shop" />));
    expect(screen.getByRole("link", { name: "Deployment/web" }).getAttribute("href")).toBe("/resources/deployments/shop/web");
    expect(screen.getByText("Steady at 3 replicas")).toBeTruthy();
    expect(screen.getByText("42m ago")).toBeTruthy();
    const counts = Object.fromEntries(["Min", "Current", "Desired", "Max"].map((term) => [term, screen.getByText(term, { selector: "dt" }).nextElementSibling?.textContent]));
    expect(counts).toEqual({ Min: "2", Current: "3", Desired: "3", Max: "8" });
    expect(screen.getByText("58%")).toBeTruthy();
    expect(screen.getByText("target 70%")).toBeTruthy();
    // 58/70 is outside the 10% tolerance: ⌈3 × 58 ÷ 70⌉.
    expect(screen.getByText("Asks for 3 replicas")).toBeTruthy();
  });

  it("says when it is scaling and when its metrics want more than the maximum", () => {
    const { unmount } = render(wrap(<HpaOverview data={hpa({ status: { desiredReplicas: 5 } })} namespace="shop" />));
    expect(screen.getByText("Scaling up to 5")).toBeTruthy();
    unmount();
    render(wrap(<HpaOverview
      data={hpa({
        spec: { maxReplicas: 4 },
        status: {
          currentReplicas: 4, desiredReplicas: 4,
          currentMetrics: [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: 140 } } }],
          conditions: [{ type: "ScalingLimited", status: "True", reason: "TooManyReplicas", message: "the desired replica count is more than the maximum replica count" }],
        },
      })}
      namespace="shop"
    />));
    expect(screen.getByText("At its maximum of 4")).toBeTruthy();
    expect(screen.getByText("Asks for 8 replicas, more than the maximum of 4")).toBeTruthy();
    const conditions = screen.getByRole("region", { name: "Conditions" });
    expect(within(conditions).getByText("Held at a bound")).toBeTruthy();
    expect(within(conditions).getByText("Its metrics ask for more than the maximum of 4, so it stays at 4. Raise maxReplicas if the target needs more.")).toBeTruthy();
  });

  it("says when a stabilization window holds the count", () => {
    render(wrap(<HpaOverview
      data={hpa({
        spec: { maxReplicas: 3 },
        status: {
          currentReplicas: 3, desiredReplicas: 3,
          currentMetrics: [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: 23 } } }],
          conditions: [{ type: "AbleToScale", status: "True", reason: "ScaleDownStabilized" }, { type: "ScalingLimited", status: "False", reason: "DesiredWithinRange" }],
        },
      })}
      namespace="shop"
    />));
    expect(screen.getByText("Holding at 3 for the scale-down window")).toBeTruthy();
    expect(screen.getByText("It would scale down, but waits: the scale-down window keeps the highest count asked for recently.")).toBeTruthy();
    expect(screen.getByText("Asks for 1 replica")).toBeTruthy();
  });

  it("explains a metric it can't read", () => {
    render(wrap(<HpaOverview
      data={hpa({
        status: {
          currentMetrics: [],
          conditions: [{ type: "ScalingActive", status: "False", reason: "FailedGetResourceMetric", message: "unable to get metrics for resource cpu" }],
        },
      })}
      namespace="shop"
    />));
    expect(screen.getByText("No reading")).toBeTruthy();
    expect(screen.queryByText(/^Asks for/)).toBeNull();
    expect(screen.getByText("Can't work out a count")).toBeTruthy();
    expect(screen.getByText(/It can't read CPU or memory use/)).toBeTruthy();
    expect(screen.getByText("unable to get metrics for resource cpu")).toBeTruthy();
  });

  it("shows the behavior, with Kubernetes' defaults where the spec has none", () => {
    render(wrap(<HpaOverview data={hpa({ spec: { behavior: { scaleDown: { stabilizationWindowSeconds: 600, policies: [{ type: "Pods", value: 1, periodSeconds: 120 }] } } } })} namespace="shop" />));
    const up = screen.getByRole("group", { name: /Scale up/ });
    expect(within(up).getByText("Kubernetes defaults")).toBeTruthy();
    expect(within(up).getByText("Scales up as soon as a reading asks for more.")).toBeTruthy();
    expect(within(up).getByText("4 pods every 15s")).toBeTruthy();
    expect(within(up).getByText("100% every 15s")).toBeTruthy();
    const down = screen.getByRole("group", { name: "Scale down" });
    expect(within(down).getByText("Scales down only as far as the highest count asked for over the last 10m.")).toBeTruthy();
    expect(within(down).getByText("1 pod every 2m")).toBeTruthy();
  });
});
