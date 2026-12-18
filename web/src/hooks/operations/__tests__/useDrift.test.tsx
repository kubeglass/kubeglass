// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post } }));

import { useAdHocDriftScan, useRunDriftPolicy } from "../useDrift";

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient() }, children);
}

describe("drift scans", () => {
  // The server scans for up to 55 seconds and names the targets it had no
  // time for; the page waits as long, not the usual 30.
  it("wait as long as the server's route may run", async () => {
    post.mockResolvedValue({ data: {} });
    const run = renderHook(() => useRunDriftPolicy(), { wrapper });
    await act(() => run.result.current.mutateAsync("p1"));
    expect(post).toHaveBeenLastCalledWith("/api/v1/drift/policies/p1/run", undefined, { timeoutMs: 60_000 });
    const scan = renderHook(() => useAdHocDriftScan(), { wrapper });
    await act(() => scan.result.current.mutateAsync({ referenceCluster: "ref", targetClusters: ["a"] }));
    expect(post).toHaveBeenLastCalledWith("/api/v1/drift/scan", { referenceCluster: "ref", targetClusters: ["a"] }, { timeoutMs: 60_000 });
  });
});
