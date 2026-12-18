// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useLatestDataUpdatedAt } from "../useLatestDataUpdatedAt";

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
});

afterEach(() => {
  queryClient.clear();
});

describe("useLatestDataUpdatedAt", () => {
  it("returns undefined when no queries exist", () => {
    const { result } = renderHook(() => useLatestDataUpdatedAt(), { wrapper });
    expect(result.current).toBeUndefined();
  });

  it("returns the latest dataUpdatedAt timestamp", () => {
    // Seed the cache with two queries that have different dataUpdatedAt timestamps.
    const cache = queryClient.getQueryCache();
    cache.build(queryClient, { queryKey: ["a"] }).setState({
      data: "a-data",
      dataUpdatedAt: 1000,
      status: "success",
    });
    cache.build(queryClient, { queryKey: ["b"] }).setState({
      data: "b-data",
      dataUpdatedAt: 2000,
      status: "success",
    });

    const { result } = renderHook(() => useLatestDataUpdatedAt(), { wrapper });
    expect(result.current).toBe(2000);
  });

  it("updates when a new query with a later timestamp is added", () => {
    const cache = queryClient.getQueryCache();

    const { result } = renderHook(() => useLatestDataUpdatedAt(), { wrapper });
    expect(result.current).toBeUndefined();

    // Add a query — useSyncExternalStore should pick up the change via cache subscription.
    act(() => {
      cache.build(queryClient, { queryKey: ["early"] }).setState({
        data: "d",
        dataUpdatedAt: 500,
        status: "success",
      });
    });
    expect(result.current).toBe(500);

    // Add a newer query.
    act(() => {
      cache.build(queryClient, { queryKey: ["late"] }).setState({
        data: "d2",
        dataUpdatedAt: 3000,
        status: "success",
      });
    });

    expect(result.current).toBe(3000);
  });

  it("does not trigger setState during render (no console warnings)", () => {
    // This test verifies the core fix: useSyncExternalStore reads cache
    // synchronously without calling setState, avoiding the
    // "Cannot update a component while rendering a different component" warning.
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(String(args[0]));
    };

    try {
      const { result } = renderHook(() => useLatestDataUpdatedAt(), { wrapper });

      act(() => {
        queryClient.getQueryCache().build(queryClient, { queryKey: ["x"] }).setState({
          data: "x",
          dataUpdatedAt: 999,
          status: "success",
        });
      });

      expect(result.current).toBe(999);

      const reactWarnings = errors.filter((e) =>
        e.includes("Cannot update a component") || e.includes("while rendering"),
      );
      expect(reactWarnings).toHaveLength(0);
    } finally {
      console.error = origError;
    }
  });
});
