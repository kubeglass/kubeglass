// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

const { source } = vi.hoisted(() => ({ source: { data: undefined as { metricsServer: boolean } | undefined } }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useDashboardSummary: () => ({ data: { nodes: { ready: 1, total: 1 }, pods: { total: 1, running: 1, pending: 0, failed: 0 } }, error: null }),
  useAllowedNamespaces: () => [],
  useNodes: () => ({ data: undefined }),
  usePods: () => ({ data: undefined }),
}));
// metrics-server's absence reads as no figures, not as an error.
vi.mock("@/hooks/observability/useMetrics", async (orig) => ({ ...(await orig<object>()), useClusterMetrics: () => ({ isPending: false, data: { cpu: null, memory: null } }) }));
vi.mock("@/hooks/observability/useUsageHistory", async (orig) => ({ ...(await orig<object>()), useMetricsSource: () => source }));

import { ClusterFacts, noMetricsNote } from "@/components/dashboard/OverviewPanels";

const INSTALL = "kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml";

function show() {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ClusterFacts clusterWide /></MemoryRouter></QueryClientProvider>);
  return screen.getAllByText("No metrics");
}

const tipOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "");

describe("ClusterFacts' No metrics", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "kind-dev", currentNamespace: "all" } as never);
    source.data = undefined;
  });

  // "No metrics" said nothing of why, or what to do.
  it("says metrics-server isn't installed, with the command that installs it on this cluster", () => {
    source.data = { metricsServer: false };
    const [cpu, memory] = show();
    for (const el of [cpu!, memory!]) {
      // A button, so a keyboard reaches it.
      expect(el.tagName).toBe("BUTTON");
      expect(el).toHaveAttribute("type", "button");
      expect(tipOf(el)?.textContent).toBe(`metrics-server isn't installed, so there is no usage to show. Install it with:kubectl --context 'kind-dev' apply -f ${INSTALL.slice("kubectl apply -f ".length)}`);
    }
  });

  it("says metrics-server isn't answering when it is installed, without an install command", () => {
    source.data = { metricsServer: true };
    const [cpu] = show();
    expect(tipOf(cpu!)?.textContent).toBe("metrics-server isn't answering. Usage shows again when it does.");
    expect(tipOf(cpu!)?.querySelector("code")).toBeNull();
  });

  it("has no tooltip until the source is known", () => {
    const [cpu] = show();
    expect(cpu).not.toHaveAttribute("aria-describedby");
    expect(screen.queryAllByRole("tooltip", { hidden: true })).toHaveLength(0);
  });
});

describe("noMetricsNote", () => {
  it("names the cluster in the install command, and leaves the command alone without one", () => {
    expect(noMetricsNote({ metricsServer: false }, "prod")?.install).toBe(`kubectl --context 'prod' apply -f ${INSTALL.slice("kubectl apply -f ".length)}`);
    expect(noMetricsNote({ metricsServer: false }, "")?.install).toBe(INSTALL);
    expect(noMetricsNote({ metricsServer: true }, "prod")?.install).toBeUndefined();
    expect(noMetricsNote(undefined, "prod")).toBeUndefined();
  });
});
