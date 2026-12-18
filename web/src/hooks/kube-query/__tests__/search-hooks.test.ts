// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("@/lib/api", () => ({ apiClient: { post } }));
// The UI's language's words for a state, in English: set per test.
const stateWords = vi.hoisted(() => ({ english: undefined as string | undefined }));
vi.mock("@/lib/state-words", () => ({ englishStateWords: () => stateWords.english }));

import { useSearch } from "../search-hooks";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

describe("useSearch", () => {
  it("flattens resource results from the API and drops other types", async () => {
    // The shape POST /api/v1/search returns.
    post.mockResolvedValue({
      data: [
        { type: "resource", score: 1, resource: { kind: "Deployment", name: "redis-cache", namespace: "demo", status: "1/1 ready" } },
        { type: "navigation", score: 0.5, navigation: { path: "/timeline" } },
      ],
    });

    const { result } = renderHook(() => useSearch("redis"), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.results).toEqual([
      { kind: "Deployment", name: "redis-cache", namespace: "demo", status: "1/1 ready", score: 1 },
    ]);
  });

  it("sends the namespaces to look in, and reads where the search looked", async () => {
    post.mockResolvedValue({ data: [], meta: { total: 0, namespaces: ["team-a"], unsearched: ["Node"] } });
    const { result } = renderHook(() => useSearch("web", ["team-a", "team-b"]), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(post).toHaveBeenCalledWith("/api/v1/search", { query: "web", namespaces: ["team-a", "team-b"] }, expect.anything());
    expect(result.current.data).toEqual({ results: [], total: 0, kinds: {}, namespaces: ["team-a"], unsearched: ["Node"] });
  });

  // The server sends the first 50 of what matched; the palette says when there are more.
  it("reads how many matched, in all and of each kind", async () => {
    const row = { type: "resource", score: 0.9, resource: { kind: "Deployment", name: "billing-api", namespace: "billing" } };
    post.mockResolvedValue({ data: Array.from({ length: 50 }, () => row), meta: { total: 140, kinds: { Deployment: 60, ConfigMap: 80 } } });
    const { result } = renderHook(() => useSearch("billing"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.results).toHaveLength(50);
    expect(result.current.data?.total).toBe(140);
    expect(result.current.data?.kinds).toEqual({ Deployment: 60, ConfigMap: 80 });
  });

  it("counts what came when the server says no total", async () => {
    post.mockResolvedValue({ data: [{ type: "resource", score: 1, resource: { kind: "Pod", name: "web", namespace: "shop" } }] });
    const { result } = renderHook(() => useSearch("web"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.total).toBe(1);
  });

  // The palette lists them: another word's results standing in for this one's moved the rows under the pointer.
  it("keeps the last results while the next search loads only when it adds to the last one", async () => {
    const found = (name: string) => ({ data: [{ type: "resource", score: 1, resource: { kind: "Deployment", name, namespace: "demo" } }] });
    post.mockResolvedValueOnce(found("deploy-web"));
    const { result, rerender } = renderHook(({ q }) => useSearch(q), { wrapper, initialProps: { q: "de" } });
    await waitFor(() => expect(result.current.data?.results[0]?.name).toBe("deploy-web"));

    post.mockReturnValue(new Promise(() => {}));
    rerender({ q: "dep" });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.results[0]?.name).toBe("deploy-web");
    rerender({ q: "pods" });
    expect(result.current.data).toBeUndefined();
  });

  // In German a crash-looping pod's row says "Absturzschleife", which the server's search doesn't know.
  it("also searches a state typed in the UI's language by its English words, and merges what both find", async () => {
    stateWords.english = "crash-looping";
    const item = (name: string, score: number) => ({ type: "resource", score, resource: { kind: "Pod", name, namespace: "shop" } });
    post.mockImplementation((_path: string, body: { query: string }) => Promise.resolve(body.query === "crash-looping"
      ? { data: [item("web-1", 0.3), item("absturzschleife-test", 0.2)], meta: { total: 2, kinds: { Pod: 2 } } }
      : { data: [item("absturzschleife-test", 0.9)], meta: { total: 1, kinds: { Pod: 1 } } }));
    const { result } = renderHook(() => useSearch("Absturzschleife"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(post).toHaveBeenCalledWith("/api/v1/search", { query: "Absturzschleife" }, expect.anything());
    expect(post).toHaveBeenCalledWith("/api/v1/search", { query: "crash-looping" }, expect.anything());
    expect(result.current.data?.results.map((r) => [r.name, r.score])).toEqual([["absturzschleife-test", 0.9], ["web-1", 0.3]]);
    expect(result.current.data?.total).toBe(2);
    stateWords.english = undefined;
    post.mockReset();
  });

  it("sends labels as the list filter takes them, app=web,tier=front, as a word each", async () => {
    post.mockResolvedValue({ data: [] });
    renderHook(() => useSearch("app=web,tier=front"), { wrapper });
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/search", { query: "app=web tier=front" }, expect.anything()));
  });
});
