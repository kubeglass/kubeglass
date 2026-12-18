// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiClient: { get } }));

import { useHelmReleaseHistory, useHelmReleases, useHelmReleaseValues } from "../helm-hooks";

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, children);
}

describe("useHelmReleases", () => {
  // A user who may read Helm's records only in their namespace got "forbidden" for all of them.
  it("asks for the picked namespace's releases by name, and every namespace's without one", async () => {
    get.mockResolvedValue({ data: [{ name: "pi", namespace: "kg-files", revision: "3", updated: "", status: "deployed", chart: "podinfo-6.7.0", app_version: "6.7.0" }] });
    const { result } = renderHook(() => useHelmReleases({ namespace: "kg-files" }), { wrapper });
    await waitFor(() => expect(result.current.data?.[0]?.revision).toBe(3));
    expect(get).toHaveBeenLastCalledWith("/api/v1/helm/releases?namespace=kg-files", expect.anything());
    renderHook(() => useHelmReleases(), { wrapper });
    await waitFor(() => expect(get).toHaveBeenLastCalledWith("/api/v1/helm/releases", expect.anything()));
  });

  it("shows no releases of the namespace before while the next one's load", async () => {
    get.mockReset();
    get.mockImplementation(() => new Promise(() => {}));
    get.mockResolvedValueOnce({ data: [{ name: "api", namespace: "shop", revision: "3", updated: "", status: "deployed", chart: "api-1.0.0" }] });
    const { result, rerender } = renderHook(({ namespace }) => useHelmReleases({ namespace }), { wrapper, initialProps: { namespace: "shop" } });
    await waitFor(() => expect(result.current.data?.[0]?.name).toBe("api"));
    rerender({ namespace: "lab" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
  });
});

describe("the Helm drawer's queries", () => {
  // The first request answers, the next ones wait: the drawer moves from shop/api to shop/web.
  const firstAnswers = (data: unknown) => {
    get.mockReset();
    get.mockImplementation(() => new Promise(() => {}));
    get.mockResolvedValueOnce({ data });
  };

  it("shows no history of the release before while the next one's loads", async () => {
    firstAnswers([{ name: "api", namespace: "shop", revision: "3", updated: "", status: "deployed", chart: "api-1.0.0" }]);
    const { result, rerender } = renderHook(({ name }) => useHelmReleaseHistory("shop", name), { wrapper, initialProps: { name: "api" } });
    await waitFor(() => expect(result.current.data?.[0]?.revision).toBe(3));
    rerender({ name: "web" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.isLoading).toBe(true);
  });

  it("keeps a release's values while its other values load, and never another release's", async () => {
    firstAnswers({ replicas: 2 });
    const { result, rerender } = renderHook(({ name, all }) => useHelmReleaseValues("shop", name, { all }), { wrapper, initialProps: { name: "api", all: false } });
    await waitFor(() => expect(result.current.data).toEqual({ replicas: 2 }));
    // The same release's computed values: its own are kept, marked as such.
    rerender({ name: "api", all: true });
    expect(result.current.data).toEqual({ replicas: 2 });
    expect(result.current.isPlaceholderData).toBe(true);
    rerender({ name: "web", all: true });
    expect(result.current.data).toBeUndefined();
  });
});
