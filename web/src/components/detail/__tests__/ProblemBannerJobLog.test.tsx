// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A failed Job's banner said "The last pod's logs usually say why" without
 * them, where a crash loop's shows its last lines: its row named no pod.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: { data: [{
  group: "batch", version: "v1", resource: "jobs", kind: "Job", namespace: "shop", name: "failing-job", uid: "j1",
  summary: { tone: "error", state: "Failed", problem: "JobFailed", message: "Job has reached the specified backoff limit" }, count: 1,
  lastRun: { pod: "failing-job-r5fc5", container: "work" },
}] } }) }));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), usePods: () => ({ data: [], isLoading: false }) }));
const getText = vi.hoisted(() => vi.fn((path: string) => Promise.resolve(path.includes("/pods/failing-job-r5fc5/log") && !path.includes("previous") ? "connecting to db\njob failed: exit 2\n" : "")));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: () => Promise.resolve(undefined), getText } }));

import { ProblemBanner } from "@/components/detail/ProblemBanner";
import { currentRegistry } from "@/kinds/registry";

describe("the banner of a failed Job", () => {
  it("shows the last lines of the failed pod its row names, read as it ended", async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <ProblemBanner kindDef={currentRegistry().resolve("jobs")} namespace="shop" name="failing-job" resource={{ kind: "Job", metadata: { name: "failing-job", namespace: "shop" }, status: { failed: 2 } }}
            summary={{ tone: "error", state: "Failed", problem: "JobFailed", message: "Job has reached the specified backoff limit" }} showLogTail />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/job failed: exit 2/)).toBeInTheDocument();
    expect(getText.mock.calls[0]![0]).toContain("container=work");
    expect(getText.mock.calls[0]![0]).not.toContain("previous");
  });
});
