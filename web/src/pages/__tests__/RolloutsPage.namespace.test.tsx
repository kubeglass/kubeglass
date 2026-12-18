// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RolloutInfo } from "@/hooks/operations/useRollouts";
import { useAppStore } from "@/stores/appStore";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/hooks/security/usePermissions", () => ({ useReadOnly: () => true }));
vi.mock("@/hooks/security/useCanI", () => ({ useCanIResult: () => undefined }));

import RolloutsPage from "../extend/RolloutsPage";

const payments: RolloutInfo = {
  name: "payments", namespace: "shop", strategy: "canary", status: "Healthy", desiredReplicas: 2, readyReplicas: 2, updatedReplicas: 2,
  revision: 1, currentStepIndex: 0, createdAt: "2026-10-15T00:00:00Z", generation: 1,
};
const summary = { total: 1, byStatus: {}, byStrategy: {}, canary: 1, blueGreen: 0, progressing: 0, paused: 0 };
const none = { rollouts: [], summary: { ...summary, total: 0, canary: 0 } };

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/apps?tab=rollouts"]}><RolloutsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

function lastParams(): Record<string, string> {
  const call = api.get.mock.calls.at(-1) as [string, { params?: Record<string, string> }] | undefined;
  return call?.[1]?.params ?? {};
}

describe("RolloutsPage follows the namespace picker", () => {
  beforeEach(() => {
    api.get.mockReset();
    useAppStore.setState({ currentContext: "dev", currentNamespace: "all", allowedNamespacesByContext: {} });
  });

  it("lists the rollouts of the namespace picked, and says so", async () => {
    useAppStore.setState({ currentNamespace: "shop" });
    api.get.mockResolvedValue({ rollouts: [payments], summary });
    renderPage();
    await screen.findByText("payments");
    expect(lastParams()).toEqual({ namespace: "shop" });
    expect(screen.getByText("Rollouts in shop")).toBeInTheDocument();
  });

  it("says a namespace picked has none, not that Argo Rollouts isn't installed", async () => {
    useAppStore.setState({ currentNamespace: "shop" });
    api.get.mockResolvedValue(none);
    renderPage();
    expect(await screen.findByText("There are no rollouts in shop")).toBeInTheDocument();
    expect(screen.queryByText(/Install the Argo Rollouts controller/)).toBeNull();
  });

  it("says no rollout matches a filter, not that Argo Rollouts isn't installed", async () => {
    useAppStore.setState({ currentNamespace: "shop" });
    api.get.mockResolvedValue(none);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/apps?tab=rollouts&status=paused"]}><RolloutsPage /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("No rollouts match these filters")).toBeInTheDocument();
    expect(screen.queryByText(/Install the Argo Rollouts controller/)).toBeNull();
  });

  it("asks about the allowed namespaces on All namespaces, and names those it couldn't read", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop", "billing"] } });
    api.get.mockResolvedValue({ rollouts: [payments], summary, skippedNamespaces: ["billing"] });
    renderPage();
    await screen.findByText("payments");
    expect(lastParams()).toEqual({ namespaces: "shop,billing" });
    expect(screen.getByText("Rollouts in the 2 allowed namespaces: shop, billing")).toBeInTheDocument();
    expect(screen.getByText("You can't list Rollouts in billing, so it isn't included.")).toBeInTheDocument();
  });

  it("lists every namespace without allowed namespaces", async () => {
    api.get.mockResolvedValue({ rollouts: [payments], summary });
    renderPage();
    await screen.findByText("payments");
    await waitFor(() => expect(lastParams()).toEqual({}));
    expect(screen.getByText("Rollouts in all namespaces")).toBeInTheDocument();
  });
});
