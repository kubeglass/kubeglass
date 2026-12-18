// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

vi.mock("@/hooks/kube-query", async (orig) => ({
  ...(await orig<object>()),
  usePods: () => ({ data: [] }),
  useProbeFailureEvents: () => ({ data: [] }),
  useNodes: () => ({ data: [{ metadata: { name: "node-1" } }, { metadata: { name: "node-2" } }] }),
}));
vi.mock("@/hooks/observability/useMetrics", async (orig) => ({
  ...(await orig<object>()),
  useNodeMetrics: () => ({ data: new Map([["node-1", { cpuPercent: 40, memoryPercent: 91 }], ["node-2", { cpuPercent: 20, memoryPercent: 30 }]]) }),
}));
vi.mock("@/hooks/operations/useUpgradeReadiness", () => ({
  useUpgradeReadiness: () => ({ data: { targetVersion: "1.36", deprecatedApis: [
    { group: "flowcontrol.apiserver.k8s.io", version: "v1beta3", resource: "flowschemas", removedByTarget: true, requested: true },
    { group: "x", version: "v1beta1", resource: "y", removedByTarget: true, requested: false },
  ] } }),
}));
vi.mock("@/hooks/cluster/useProblemInbox", () => ({
  useProblemInbox: () => ({ rows: [{ kind: "Deployment", namespace: "shop", name: "api", summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" } }] }),
}));

// Deployments for RollingOut: one rolling out, one deleted in the foreground (Terminating has the progress tone).
vi.mock("@/kinds/useObjects", () => ({
  useObjects: (kind: { resource?: string } | undefined) => ({
    data: { rows: kind?.resource !== "deployments" ? [] : [
      { obj: { metadata: { name: "web", namespace: "shop", uid: "d1" } }, summary: { tone: "progress", state: "Progressing", ready: "1/3" } },
      { obj: { metadata: { name: "slowstop", namespace: "shop", uid: "d2", deletionTimestamp: "2026-10-23T19:14:06Z" } }, summary: { tone: "progress", state: "Terminating", ready: "0/1" } },
    ] },
  }),
}));

import { PinnedNamespaces, RecentlyOpened, RollingOut, WorthALook } from "@/components/dashboard/OverviewExtras";

const wrap = (ui: ReactNode) => <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>;

describe("WorthALook", () => {
  it("names a busy node and the APIs the next Kubernetes removes that are still asked for", () => {
    render(wrap(<WorthALook namespace="" clusterWide />));
    expect(screen.getByRole("link", { name: "node-1 uses 91% of its memory" })).toHaveAttribute("href", "/resources/nodes/node-1");
    expect(screen.queryByText(/node-2/)).toBeNull();
    expect(screen.getByRole("link", { name: "1 API that Kubernetes 1.36 removes is still in use" })).toHaveAttribute("href", "/clusters?tab=upgrade");
  });
});

describe("PinnedNamespaces", () => {
  beforeEach(() => useAppStore.setState({ pinnedNamespaces: ["shop", "dev"], currentNamespace: "all" }));
  it("shows each pinned namespace with what needs attention there, and switches to it", () => {
    render(wrap(<PinnedNamespaces />));
    expect(screen.getByRole("button", { name: /shop.*1 problem/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^dev/ }));
    expect(useAppStore.getState().currentNamespace).toBe("dev");
  });
});

describe("RecentlyOpened", () => {
  beforeEach(() => useAppStore.setState({ recentResources: [], currentContext: "prod" }));

  it("shows a namespace only for namespaced objects", () => {
    const add = useAppStore.getState().addRecentResource;
    add({ cluster: "prod", kind: "node", namespace: "_", name: "colima", path: "/resources/nodes/colima", visitedAt: 2 });
    add({ cluster: "prod", kind: "pod", namespace: "shop", name: "web-1", path: "/resources/pods/shop/web-1", visitedAt: 1 });
    render(wrap(<RecentlyOpened />));
    const node = screen.getByRole("link", { name: /colima/ });
    expect(node.textContent).toContain("Node");
    expect(node.textContent).not.toContain("_");
    expect(screen.getByRole("link", { name: /web-1/ }).textContent).toContain("Pod · shop");
  });

  it("lists only what was opened in the current cluster, and names a custom resource's kind", () => {
    const add = useAppStore.getState().addRecentResource;
    add({ cluster: "staging", kind: "pod", namespace: "shop", name: "web-staging", path: "/resources/pods/shop/web-staging", visitedAt: 3 });
    add({ cluster: "prod", kind: "Addon", namespace: "kube-system", name: "metrics", path: "/resources/addons.k3s.cattle.io/kube-system/metrics", visitedAt: 2 });
    render(wrap(<RecentlyOpened />));
    expect(screen.queryByText("web-staging")).toBeNull();
    expect(screen.getByRole("link", { name: /metrics/ }).textContent).toContain("Addon · kube-system");
  });

  it("shows nothing for a cluster where nothing was opened yet", () => {
    useAppStore.getState().addRecentResource({ cluster: "staging", kind: "pod", namespace: "shop", name: "web", path: "/resources/pods/shop/web", visitedAt: 1 });
    const { container } = render(wrap(<RecentlyOpened />));
    expect(container).toBeEmptyDOMElement();
  });
});

// A Deployment deleted in the foreground, its pod in a long grace period, was "slowstop 0/1 ready" under Rolling out.
describe("RollingOut", () => {
  it("leaves out workloads being deleted", () => {
    render(wrap(<RollingOut namespace="shop" />));
    expect(screen.getByRole("link", { name: "web" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "slowstop" })).toBeNull();
  });
});
