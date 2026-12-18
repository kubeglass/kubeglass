// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import type { GroupBy } from "@/lib/map/types";

import { useGraph } from "../useGraph";

// Picking a namespace showed the last one's map under its name until the new one came.
describe("useGraph", () => {
  it("shows another namespace's map only once it comes, and keeps the map while its grouping changes", async () => {
    get.mockImplementation((path: string) => (path.includes("namespace=shop") && path.includes("groupBy=app") ? Promise.resolve({ nodes: [{ id: "shop" }], edges: [] }) : new Promise(() => {})));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result, rerender } = renderHook(({ ns, groupBy }: { ns: string; groupBy: GroupBy }) => useGraph(ns, groupBy, false), { wrapper, initialProps: { ns: "shop", groupBy: "app" } });
    await waitFor(() => expect(result.current.data?.nodes).toEqual([{ id: "shop" }]));
    rerender({ ns: "shop", groupBy: "namespace" });
    expect(result.current.data?.nodes).toEqual([{ id: "shop" }]);
    expect(result.current.isPlaceholderData).toBe(true);
    rerender({ ns: "blog", groupBy: "namespace" });
    expect(result.current.data).toBeUndefined();
  });
});
