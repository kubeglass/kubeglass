// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A failed Job whose pods are gone kept the banner's Logs button and its
 * "The last pod's logs usually say why", which led to a Logs tab with
 * nothing in it. Its JobFailed row names no pod once they are gone
 * (internal/problems), so the banner asks for the Job's pods.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: { data: [{
  group: "batch", version: "v1", resource: "jobs", kind: "Job", namespace: "shop", name: "failing-job", uid: "j1",
  summary: { tone: "error", state: "Failed", problem: "JobFailed", message: "Job has reached the specified backoff limit" }, count: 1,
}] } }) }));
const pods = vi.hoisted(() => ({ data: undefined as unknown[] | undefined }));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), usePods: () => ({ data: pods.data, isLoading: !pods.data }) }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: () => Promise.resolve(undefined), getText: () => Promise.resolve("") } }));

import { ProblemBanner } from "@/components/detail/ProblemBanner";
import { currentRegistry } from "@/kinds/registry";

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter>
      <ProblemBanner kindDef={currentRegistry().resolve("jobs")} namespace="shop" name="failing-job" resource={{ kind: "Job", metadata: { name: "failing-job", namespace: "shop" }, status: { failed: 2 } }}
        summary={{ tone: "error", state: "Failed", problem: "JobFailed", message: "Job has reached the specified backoff limit" }} />
    </MemoryRouter>
  </QueryClientProvider>,
);
const ran = { metadata: { name: "failing-job-x7k2p", ownerReferences: [{ kind: "Job", name: "failing-job", controller: true }] }, status: { phase: "Failed", containerStatuses: [{ state: { terminated: { exitCode: 1 } } }] } };

describe("the banner of a failed Job", () => {
  beforeEach(() => { pods.data = undefined; });

  it("leaves out Logs, and the logs, when its pods are gone", () => {
    pods.data = [];
    show();
    expect(screen.queryByRole("link", { name: "Logs" })).toBeNull();
    expect(screen.queryByText(/The last pod's logs usually say why/)).toBeNull();
    expect(screen.getByText(/Its pods are gone, and their logs with them\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Events" })).toBeInTheDocument();
  });

  // A pod that failed in its init container is there, though it never started its main one.
  it("doesn't say the pods are gone while one is there", () => {
    pods.data = [{ metadata: { name: "failing-job-init", ownerReferences: [{ kind: "Job", name: "failing-job", controller: true }] }, status: { phase: "Failed", initContainerStatuses: [{ state: { terminated: { exitCode: 1 } } }], containerStatuses: [{ state: { waiting: { reason: "PodInitializing" } } }] } }];
    show();
    expect(screen.queryByText(/Its pods are gone/)).toBeNull();
  });

  it("offers Logs while a pod that ran is there, or while the pods load", () => {
    show();
    expect(screen.getByRole("link", { name: "Logs" })).toBeInTheDocument();
    pods.data = [ran];
    show();
    expect(screen.getAllByRole("link", { name: "Logs" })).toHaveLength(2);
    expect(screen.getAllByText(/The last pod's logs usually say why/)).toHaveLength(2);
  });
});
