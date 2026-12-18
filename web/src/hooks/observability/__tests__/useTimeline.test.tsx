// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import { useTimeline } from "../useTimeline";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, children);

describe("useTimeline", () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({ data: { entries: [], total: 0, window: { start: "", end: "" } } });
  });

  it("asks for the allowed namespaces on every namespace", async () => {
    renderHook(() => useTimeline({ namespaces: ["shop", "pay"], window: "6h" }), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(get).toHaveBeenCalledWith("/api/v1/timeline?namespaces=shop%2Cpay&window=6h", expect.anything());
  });

  it("asks for the namespace picked, not the allowed ones", async () => {
    renderHook(() => useTimeline({ namespace: "shop", namespaces: ["shop", "pay"] }), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(get).toHaveBeenCalledWith("/api/v1/timeline?namespace=shop", expect.anything());
  });

  // Picking a namespace showed the last one's entries under its name until the new ones came.
  it("shows another namespace's entries only once they come, and keeps them while the window changes", async () => {
    const entries = (ns: string) => ({ data: { entries: [{ id: ns }], total: 1, window: { start: "", end: "" } } });
    const held = new Promise(() => {});
    get.mockImplementation((url: string) => (url.includes("namespace=shop") ? Promise.resolve(entries("shop")) : held));
    const { result, rerender } = renderHook((opts: Parameters<typeof useTimeline>[0]) => useTimeline(opts), { wrapper, initialProps: { namespace: "shop", window: "1h" } });
    await waitFor(() => expect(result.current.data?.entries).toEqual([{ id: "shop" }]));
    rerender({ namespace: "shop", window: "6h" });
    expect(result.current.data?.entries).toEqual([{ id: "shop" }]);
    rerender({ namespace: "blog", window: "6h" });
    expect(result.current.data).toBeUndefined();
  });

  it("asks for every namespace when the cluster has no allowed namespaces", async () => {
    renderHook(() => useTimeline({ namespaces: [] }), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(get).toHaveBeenCalledWith("/api/v1/timeline", expect.anything());
  });
});
