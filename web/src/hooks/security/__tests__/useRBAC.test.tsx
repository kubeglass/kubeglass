// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { retryUpTo } from "@/hooks/kube-query/polling";
import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get } }));

import { useAccessMatrix, useOwnAccess } from "../useRBAC";

// The app's own defaults (main.tsx), which the hooks change where they need to.
function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: retryUpTo(2) } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const refusal = () => new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow listing the bindings that say who has access here" });

// The test config's mockReset (vite.config.ts) clears get's answers before each test.
describe("useAccessMatrix", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes a refusal as the answer: it asks once, and doesn't refresh while it fails", async () => {
    vi.useFakeTimers();
    get.mockRejectedValue(refusal());
    const { result } = renderHook(() => useAccessMatrix({ kind: "User", name: "jane" }, "demo"), { wrapper });
    // Long enough for the retries the app's default would make.
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.error).toBeInstanceOf(ApiError);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]?.[0]).toBe("/api/v1/rbac/matrix/jane?kind=User&namespace=demo");
    await act(() => vi.advanceTimersByTimeAsync(65_000));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("goes on refreshing after a refresh fails, so the rows catch up once the API server answers again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: retryUpTo(2), retryDelay: 0 } } });
    const ownWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    get.mockResolvedValueOnce({ data: { subject: { kind: "User", name: "jane" }, groups: [], rules: [] } });
    const { result } = renderHook(() => useAccessMatrix({ kind: "User", name: "jane" }), { wrapper: ownWrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    // The API server restarts: a refresh fails, and the rows on screen stay.
    get.mockRejectedValue(new ApiError(503, "Service Unavailable", { error: "api_unavailable", message: "Kubernetes API server is temporarily unavailable" }));
    void result.current.refetch();
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.data).toBeDefined();
    // It is asked again in 30 seconds, as before the failure.
    const query = client.getQueryCache().find({ queryKey: ["rbac", "matrix"], exact: false })!;
    const interval = query.observers[0]!.options.refetchInterval as (q: typeof query) => number | false;
    expect(interval(query)).toBe(30_000);
  });

  it("goes on asking after a failure that isn't a refusal, with nothing yet to show", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const ownWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    get.mockRejectedValue(new ApiError(503, "Service Unavailable", { error: "api_unavailable", message: "Kubernetes API server is temporarily unavailable" }));
    const { result } = renderHook(() => useAccessMatrix({ kind: "User", name: "jane" }), { wrapper: ownWrapper });
    await waitFor(() => expect(result.current.status).toBe("error"));
    const query = client.getQueryCache().find({ queryKey: ["rbac", "matrix"], exact: false })!;
    const interval = query.observers[0]!.options.refetchInterval as (q: typeof query) => number | false;
    expect(interval(query)).toBe(30_000);
  });

  it("refreshes an answer every 30 seconds", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue({ data: { subject: { kind: "User", name: "jane" }, groups: [], rules: [] } });
    const { result } = renderHook(() => useAccessMatrix({ kind: "User", name: "jane" }), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(result.current.data).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("useOwnAccess", () => {
  it("asks the API server's rules review about the namespace", async () => {
    get.mockResolvedValue({ data: { namespace: "shop", rules: [], incomplete: false } });
    const { result } = renderHook(() => useOwnAccess("shop", true), { wrapper });
    await waitFor(() => expect(result.current.data?.namespace).toBe("shop"));
    expect(get.mock.calls[0]?.[0]).toBe("/api/v1/authz/rules?namespace=shop");
  });

  it("asks nothing without a namespace, which the review needs, or until it is wanted", () => {
    renderHook(() => useOwnAccess(undefined, true), { wrapper });
    renderHook(() => useOwnAccess("shop", false), { wrapper });
    expect(get).not.toHaveBeenCalled();
  });
});
