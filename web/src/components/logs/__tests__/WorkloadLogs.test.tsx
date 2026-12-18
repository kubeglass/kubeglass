// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

const pods = vi.hoisted(() => ({ result: {} as { data?: unknown[]; isLoading: boolean; error: Error | null; refetch: () => void } }));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), usePods: () => pods.result }));
vi.mock("../LogViewer", () => ({ LogViewer: () => <div data-testid="viewer" /> }));

import { WorkloadLogs } from "../WorkloadLogs";

const show = () => render(
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><WorkloadLogs kind="deployment" namespace="shop" name="web" /></MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  pods.result = { data: undefined, isLoading: false, error: null, refetch: vi.fn() };
});

// While its pods loaded the tab was an empty box, and when they couldn't be listed it said no pod had logs yet.
describe("WorkloadLogs", () => {
  it("says it is loading the pods while they load", () => {
    pods.result.isLoading = true;
    show();
    expect(screen.getByRole("status", { name: "Loading the pods" })).toBeInTheDocument();
  });

  it("says the pods couldn't be listed, and why, instead of that none has logs", () => {
    pods.result.error = new ApiError(403, "Forbidden", { error: "forbidden", message: 'pods is forbidden: User "bob" cannot list resource "pods" in the namespace "shop"' });
    show();
    expect(screen.getByText("Couldn't list the pods in shop")).toBeInTheDocument();
    expect(screen.queryByText(/No pod has logs yet/)).toBeNull();
  });

  it("offers to try again after a server error", () => {
    pods.result.error = new ApiError(500, "Internal Server Error", { error: "internal", message: "etcd timed out" });
    show();
    expect(screen.getByText("Couldn't list the pods in shop")).toBeInTheDocument();
    screen.getByRole("button", { name: /Try again/ }).click();
    expect(pods.result.refetch).toHaveBeenCalled();
  });

  // A Job whose pods were removed said none of its pods had started a container: two had run and failed.
  describe("without a pod that has logs", () => {
    const owned = (kind: string, name: string, status = {}) => ({ metadata: { name: `${name}-x`, ownerReferences: [{ kind, name, controller: true }] }, status });
    const showKind = (kind: string, name: string, finishedPods?: number) => render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><WorkloadLogs kind={kind} namespace="shop" name={name} finishedPods={finishedPods} /></MemoryRouter>
      </QueryClientProvider>,
    );

    it("says a Job's pods are gone, and their logs with them", () => {
      pods.result.data = [owned("Job", "other")];
      showKind("job", "failing-job", 2);
      expect(screen.getByText("No pods left")).toBeInTheDocument();
      expect(screen.getByText("The 2 pods this Job ran are gone, and their logs with them.")).toBeInTheDocument();
      expect(screen.queryByText(/has started a container/)).toBeNull();
    });

    it("says a workload runs no pods when it owns none", () => {
      pods.result.data = [];
      showKind("deployment", "web");
      expect(screen.getByText("No pods")).toBeInTheDocument();
      expect(screen.getByText("The Deployment runs no pods now.")).toBeInTheDocument();
    });

    it("says none has started a container when its pods haven't", () => {
      pods.result.data = [owned("Job", "failing-job", { phase: "Pending", containerStatuses: [{ state: { waiting: { reason: "ContainerCreating" } } }] })];
      showKind("job", "failing-job", 0);
      expect(screen.getByText("None of this Job's pods has started a container.")).toBeInTheDocument();
    });
  });
});
