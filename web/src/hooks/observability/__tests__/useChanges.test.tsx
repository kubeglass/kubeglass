// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChangesData, ChangesQuery } from "../useChanges";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import { useChanges } from "../useChanges";

const changesOf = (name: string): ChangesData => ({
  changes: [{ id: 1, time: "2026-10-12T09:00:00Z", action: "updated", resource: "deployments", kind: "Deployment", namespace: "shop", name }],
  total: 1,
  since: "2026-10-01T00:00:00Z",
});

describe("useChanges", () => {
  beforeEach(() => {
    get.mockReset();
  });

  it("shows no other object's changes while the next object's load, and keeps the same object's", async () => {
    let finish: (v: { data: ChangesData }) => void = () => {};
    get.mockImplementation((path: string) => {
      if (path.includes("name=web")) return new Promise((resolve) => { finish = resolve; });
      return Promise.resolve({ data: changesOf("api") });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result, rerender } = renderHook((q: ChangesQuery) => useChanges(q), {
      wrapper, initialProps: { resource: "deployments", namespace: "shop", name: "api", automatic: true },
    });
    await waitFor(() => expect(result.current.data?.changes[0]?.name).toBe("api"));

    // Another object: nothing until its own come, not api's under web's name.
    rerender({ resource: "deployments", namespace: "shop", name: "web", automatic: true });
    await waitFor(() => expect(get).toHaveBeenCalledWith(expect.stringContaining("name=web"), expect.anything()));
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
    finish({ data: changesOf("web") });
    await waitFor(() => expect(result.current.data?.changes[0]?.name).toBe("web"));

    // The same object, asked another way: what it showed stays while that loads.
    get.mockImplementation(() => new Promise(() => {}));
    rerender({ resource: "deployments", namespace: "shop", name: "web", automatic: false });
    expect(result.current.data?.changes[0]?.name).toBe("web");
    expect(result.current.isPlaceholderData).toBe(true);
  });
});
