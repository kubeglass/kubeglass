// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post } }));

import en from "@/i18n/locales/en.json";

import { searchWhy, useClusterSearch } from "../useClusterSearch";

describe("searchWhy", () => {
  it("translates each reason the server gives for a cluster it couldn't search", () => {
    const why = en.palette.allClusters.why;
    expect(searchWhy("not signed in yet")).toBe(why.signIn);
    expect(searchWhy("the token you signed in with is for another cluster")).toBe(why.tokenOtherCluster);
    // internal/api crosscluster_search.go: the identity may list nothing there.
    expect(searchWhy("you may not list these kinds here")).toBe(why.forbidden);
    // What the API server refused.
    expect(searchWhy("the cluster refused the credentials")).toBe("the cluster refused the credentials KubeGlass has for it");
    expect(searchWhy("KubeGlass's credentials for the cluster may not act for you")).toBe(why.actFor);
    expect(searchWhy("the cluster refused this user")).toBe("the cluster refused your user");
  });

  it("shows a reason it doesn't know as the server wrote it", () => {
    expect(searchWhy("something new")).toBe("something new");
  });
});

describe("useClusterSearch", () => {
  // On a cluster whose identity may list pods only in some namespaces, the search of
  // every cluster said "Not searched: you may not list these kinds here".
  it("searches each cluster in its namespaces, and says where it looked", async () => {
    post.mockImplementation((_path: string, body: { contexts: string[] }) => {
      const cluster = body.contexts[0]!;
      return Promise.resolve({ data: { results: [], clusterStatus: { [cluster]: "ok" }, totalResults: 0, ...(cluster === "test-view-only" ? { namespaces: { "test-view-only": ["kg-jobs"] } } : {}) } });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useClusterSearch("chatty", ["test-view-only", "colima"], true, { "test-view-only": ["kg-jobs", "kg-labs"] }), { wrapper });
    await waitFor(() => expect(result.current.searching).toBe(false));
    expect(post).toHaveBeenCalledWith("/api/v1/cross-cluster/search", { query: "chatty", contexts: ["test-view-only"], maxResults: 20, namespaces: ["kg-jobs", "kg-labs"] }, expect.anything());
    expect(post).toHaveBeenCalledWith("/api/v1/cross-cluster/search", { query: "chatty", contexts: ["colima"], maxResults: 20 }, expect.anything());
    expect(result.current.clusters).toEqual([
      { cluster: "test-view-only", pending: false, searchedIn: ["kg-jobs"] },
      { cluster: "colima", pending: false },
    ]);
    post.mockReset();
  });

  it("keeps why a cluster wasn't searched, as the server has it", async () => {
    const why = { reason: "clientCertificateExpired", date: "2025-01-01T00:00:00Z" };
    post.mockResolvedValueOnce({ data: { results: [], clusterStatus: { "prod-eu": "error: the client certificate expired on 2025-01-01T00:00:00Z" }, clusterWhy: { "prod-eu": why }, totalResults: 0 } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useClusterSearch("web", ["prod-eu"], true), { wrapper });
    await waitFor(() => expect(result.current.clusters[0]).toMatchObject({ cluster: "prod-eu", why }));
  });

  // useQueries pairs its queries with their observers by key, so an answer to "ap"
  // doesn't stand in for "api" as one useQuery's placeholder would: nothing of the
  // last query is left to filter while each cluster answers the next.
  it("keeps no cluster's answer to the last query while it answers the next", async () => {
    const answer = (name: string) => ({ data: { results: [{ type: "resource", score: 1, resource: { kind: "Pod", name, namespace: "shop" }, cluster: "prod-eu" }], clusterStatus: { "prod-eu": "ok" }, totalResults: 1 } });
    post.mockResolvedValueOnce(answer("apex-batch"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result, rerender } = renderHook(({ q }) => useClusterSearch(q, ["prod-eu"], true), { wrapper, initialProps: { q: "ap" } });
    await waitFor(() => expect(result.current.results).toMatchObject([{ name: "apex-batch" }]));
    post.mockReturnValue(new Promise(() => {}));
    rerender({ q: "api" });
    expect(result.current.results).toEqual([]);
    expect(result.current.clusters).toEqual([{ cluster: "prod-eu", pending: true }]);
  });
});
