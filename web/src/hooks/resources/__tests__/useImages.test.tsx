// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { retryUpTo } from "@/hooks/kube-query/polling";
import { ApiError } from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import { useImages } from "../useImages";

/** The query after it failed with error: how often it asked, and its refresh interval now. */
async function failWith(error: Error) {
  get.mockReset().mockRejectedValue(error);
  // As main.tsx sets it, without the wait between tries.
  const client = new QueryClient({ defaultOptions: { queries: { retry: retryUpTo(2), retryDelay: 0 } } });
  renderHook(() => useImages("all", []), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  const query = () => client.getQueryCache().getAll()[0]!;
  await waitFor(() => expect(query().state.status).toBe("error"));
  const interval = query().observers[0]!.options.refetchInterval;
  return { asked: get.mock.calls.length, interval: typeof interval === "function" ? interval(query()) : interval };
}

// The server answers a refusal with 403 now; the page asked three times,
// then again every two minutes, for an answer that won't change.
describe("useImages", () => {
  it("asks once when refused, and stops refreshing", async () => {
    const { asked, interval } = await failWith(new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow listing pods here" }));
    expect(asked).toBe(1);
    expect(interval).toBe(false);
  });

  it("tries again once when the server fails, and keeps refreshing", async () => {
    const { asked, interval } = await failWith(new ApiError(502, "Bad Gateway", { error: "api_unavailable", message: "The Kubernetes API server didn't answer." }));
    expect(asked).toBe(2);
    expect(interval).toBe(120_000);
  });
});
