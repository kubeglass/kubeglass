// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  list: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get: mocks.get, post: mocks.post } }));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind: { resource: string } | undefined) => mocks.list(kind),
}));

import { useProjects } from "../useProjects";

const namespace = (name: string, labels: Record<string, string> = {}) => ({ apiVersion: "v1", kind: "Namespace", metadata: { name, uid: name, labels, creationTimestamp: "2026-09-01T00:00:00Z" } });
const listed = (rows: ReturnType<typeof namespace>[], error: Error | null = null) => ({ data: error ? undefined : { rows: rows.map((obj) => ({ obj })) }, isLoading: false, error, live: false, updatedAt: 0, refetch: () => {} });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
/** One client across rerenders, for a hook whose queries ask again. */
const wrapIn = (client: QueryClient) => function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};
/** How TanStack hands back a query that never had data while it asks again: pending, with no error. */
const askingAgain = { data: undefined, isLoading: true, error: null, live: false, updatedAt: 0, refetch: () => {} };

/** What GET /api/v1/namespaces/{name} answers, by name: a namespace, or an error. */
let byName: Record<string, ReturnType<typeof namespace> | Error> = {};

beforeEach(() => {
  mocks.get.mockReset();
  mocks.post.mockReset();
  mocks.list.mockReset();
  byName = {};
  useAppStore.setState({ currentContext: "dev", contextConfirmed: true, allowedNamespacesByContext: {}, clusterMarks: {}, impersonation: null });
  mocks.get.mockImplementation(async (path: string) => {
    const m = /^\/api\/v1\/namespaces\/([^/?]+)$/.exec(path);
    if (!m) return undefined;
    const answer = byName[decodeURIComponent(m[1]!)];
    if (!answer) throw new ApiError(404, "Not Found", null);
    if (answer instanceof Error) throw answer;
    return { data: answer };
  });
});

describe("useProjects", () => {
  it("finds the projects in the namespace list when the user may list namespaces", () => {
    mocks.list.mockReturnValue(listed([namespace("shop-web", { "kubeglass.io/project": "shop" }), namespace("blog")]));
    const { result } = renderHook(() => useProjects(), { wrapper });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ resource: "namespaces" }));
    expect(result.current.projects.map((p) => p.name)).toEqual(["shop"]);
    expect(result.current.scope).toBeUndefined();
    expect(mocks.get).not.toHaveBeenCalledWith(expect.stringMatching(/^\/api\/v1\/namespaces\//), expect.anything());
  });

  it("uses the namespace list whenever the API server allows it, allowed namespaces set or not", () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web"] } });
    mocks.list.mockReturnValue(listed([namespace("shop-web", { "kubeglass.io/project": "shop" }), namespace("shop-db", { "kubeglass.io/project": "shop" })]));
    const { result } = renderHook(() => useProjects(), { wrapper });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ resource: "namespaces" }));
    // Every namespace of the project, not just the allowed one: a rename or a removal changes them all.
    expect(result.current.projects).toEqual([expect.objectContaining({ name: "shop", namespaces: ["shop-db", "shop-web"] })]);
    expect(result.current.scope).toBeUndefined();
    expect(mocks.get).not.toHaveBeenCalledWith(expect.stringMatching(/^\/api\/v1\/namespaces\//), expect.anything());
  });

  it("reads the allowed namespaces one at a time when the list is refused, and builds the projects from those it may read", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web", "shop-api", "secret", "gone", "far"] } });
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    byName = {
      "shop-web": namespace("shop-web", { "kubeglass.io/project": "shop" }),
      "shop-api": namespace("shop-api", { "headlamp.dev/project-id": "shop" }),
      secret: new ApiError(403, "Forbidden", null),
      far: new TypeError("Failed to fetch"),
    };
    const { result } = renderHook(() => useProjects(), { wrapper });
    // Until every one was read or failed.
    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(mocks.get).toHaveBeenCalledWith("/api/v1/namespaces/shop-web", expect.anything());
    expect(result.current.projects).toEqual([{ name: "shop", namespaces: ["shop-api", "shop-web"], fromHeadlamp: ["shop-api"], created: "2026-09-01T00:00:00Z" }]);
    expect(result.current.namespaces.map((ns) => ns.metadata.name)).toEqual(["shop-web", "shop-api"]);
    expect(result.current.scope).toEqual({
      named: ["shop-web", "shop-api", "secret", "gone", "far"],
      read: ["shop-web", "shop-api"],
      refused: ["secret"],
      missing: ["gone"],
      failed: ["far"],
    });
    // Some were read: the others are said, not an error.
    expect(result.current.error).toBeNull();
  });

  it("is an error only when every named namespace failed for another reason than the user's access", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["a", "b"] } });
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    byName = { a: new TypeError("Failed to fetch"), b: new TypeError("Failed to fetch") };
    const { result } = renderHook(() => useProjects(), { wrapper });
    await waitFor(() => expect(result.current.error).toBeInstanceOf(TypeError));
    expect(result.current.scope?.failed).toEqual(["a", "b"]);
  });

  it("says nothing is named, instead of an error, when the user may not list namespaces and names none", () => {
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    const { result } = renderHook(() => useProjects(), { wrapper });
    expect(result.current.error).toBeNull();
    expect(result.current.scope).toEqual({ named: [], read: [], refused: [], missing: [], failed: [] });
    expect(result.current.projects).toEqual([]);
  });

  it("keeps a list that failed otherwise an error", () => {
    const error = new ApiError(500, "Internal Server Error", null);
    mocks.list.mockReturnValue(listed([], error));
    const { result } = renderHook(() => useProjects(), { wrapper });
    expect(result.current.error).toBe(error);
    expect(result.current.scope).toBeUndefined();
  });

  it("stays refused, its projects and scope shown, while the refused list asks again", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web"] } });
    byName = { "shop-web": namespace("shop-web", { "kubeglass.io/project": "shop" }) };
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    const { result, rerender } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    const asked = mocks.get.mock.calls.length;
    mocks.list.mockReturnValue(askingAgain);
    rerender();
    expect(result.current).toMatchObject({ isLoading: false, error: null, scope: { read: ["shop-web"] } });
    expect(result.current.projects).toHaveLength(1);
    // Not read again: its queries stayed.
    expect(mocks.get.mock.calls.length).toBe(asked);
    // A list that comes ends it.
    mocks.list.mockReturnValue(listed([namespace("shop-web", { "kubeglass.io/project": "shop" }), namespace("shop-db", { "kubeglass.io/project": "shop" })]));
    rerender();
    expect(result.current.scope).toBeUndefined();
    expect(result.current.projects[0]?.namespaces).toEqual(["shop-db", "shop-web"]);
  });

  it("keeps a failed list's error while it asks again, rather than loading", () => {
    const error = new ApiError(500, "Internal Server Error", null);
    mocks.list.mockReturnValue(listed([], error));
    const { result, rerender } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    mocks.list.mockReturnValue(askingAgain);
    rerender();
    expect(result.current).toMatchObject({ isLoading: false, error });
  });

  it("forgets the last answer on another cluster", () => {
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    const { result, rerender } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    expect(result.current.scope).toBeDefined();
    mocks.list.mockReturnValue(askingAgain);
    act(() => { useAppStore.setState({ currentContext: "prod" }); });
    rerender();
    expect(result.current).toMatchObject({ scope: undefined, isLoading: true });
  });

  it("keeps each namespace's last answer while it is asked again: a refusal stays one, not on its way again", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["secret", "gone"] } });
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    byName = { secret: new ApiError(403, "Forbidden", null) };
    const { result } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    await waitFor(() => expect(result.current.scope).toMatchObject({ refused: ["secret"], missing: ["gone"] }));
    const asked = mocks.get.mock.calls.length;
    // The next answers take a while.
    mocks.get.mockImplementation(() => new Promise(() => {}));
    act(() => result.current.refetch());
    await waitFor(() => expect(mocks.get.mock.calls.length).toBe(asked + 2));
    expect(result.current).toMatchObject({ isLoading: false, scope: { refused: ["secret"], missing: ["gone"] } });
  });

  it("takes a namespace out once the cluster says it is gone or no longer readable, and keeps one whose request didn't get through", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["revoked", "deleted", "offline"] } });
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    byName = { revoked: namespace("revoked", { "kubeglass.io/project": "shop" }), deleted: namespace("deleted", { "kubeglass.io/project": "shop" }), offline: namespace("offline", { "kubeglass.io/project": "shop" }) };
    const { result } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    await waitFor(() => expect(result.current.projects[0]?.namespaces).toEqual(["deleted", "offline", "revoked"]));
    byName = { revoked: new ApiError(403, "Forbidden", null), offline: new TypeError("Failed to fetch") };
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.scope).toMatchObject({ refused: ["revoked"], missing: ["deleted"] }));
    expect(result.current.projects[0]?.namespaces).toEqual(["offline"]);
    expect(result.current.scope?.failed).toEqual([]);
  });

  it("never shows one identity's projects to another after Act As, not for one render", () => {
    const asAlice = listed([namespace("alice-ns", { "kubeglass.io/project": "alices" })]);
    mocks.list.mockReturnValue(asAlice);
    const seen: string[][] = [];
    const { result, rerender } = renderHook(() => {
      const r = useProjects();
      seen.push(r.projects.map((p) => p.name));
      return r;
    }, { wrapper: wrapIn(new QueryClient()) });
    expect(result.current.projects.map((p) => p.name)).toEqual(["alices"]);
    seen.length = 0;
    // Acting as bob, the list still holds alice's answer until the app resets it, then asks again, and bob may not list.
    act(() => { useAppStore.setState({ impersonation: { user: "bob", groups: [] } }); });
    rerender();
    mocks.list.mockReturnValue(askingAgain);
    rerender();
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    rerender();
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.filter((names) => names.length > 0)).toEqual([]);
    expect(result.current.scope).toBeDefined();
  });

  // A project's page opened at its address read the list before the server
  // confirmed the cluster, and waited for it to answer again: the demo's
  // never does, so the page stayed loading.
  it("takes the list read before the server confirmed the cluster as that cluster's", () => {
    useAppStore.setState({ currentContext: "", contextConfirmed: false });
    mocks.list.mockReturnValue(listed([namespace("shop-web", { "kubeglass.io/project": "shop" })]));
    const seen: boolean[] = [];
    const { result, rerender } = renderHook(() => {
      const r = useProjects();
      seen.push(r.isLoading);
      return r;
    }, { wrapper: wrapIn(new QueryClient()) });
    expect(result.current.projects.map((p) => p.name)).toEqual(["shop"]);
    act(() => { useAppStore.setState({ currentContext: "dev", contextConfirmed: true }); });
    rerender();
    expect(result.current).toMatchObject({ isLoading: false, projects: [expect.objectContaining({ name: "shop" })] });
    expect(seen).not.toContain(true);
  });

  it("still holds back another identity's list when the server confirms the cluster after it", () => {
    const asAlice = listed([namespace("alice-ns", { "kubeglass.io/project": "alices" })]);
    mocks.list.mockReturnValue(asAlice);
    const { result, rerender } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    expect(result.current.projects.map((p) => p.name)).toEqual(["alices"]);
    // Another identity, then the cluster unconfirmed and confirmed again, with the list not yet asked again.
    act(() => { useAppStore.setState({ impersonation: { user: "bob", groups: [] }, contextConfirmed: false }); });
    rerender();
    act(() => { useAppStore.setState({ contextConfirmed: true }); });
    rerender();
    expect(result.current).toMatchObject({ projects: [], isLoading: true });
    mocks.list.mockReturnValue({ ...listed([namespace("bob-ns", { "kubeglass.io/project": "bobs" })]), updatedAt: 1 });
    rerender();
    expect(result.current.projects.map((p) => p.name)).toEqual(["bobs"]);
  });

  it("takes the list again in the new scope once it answers anew, though it lists the same", () => {
    const list = listed([namespace("shop-web", { "kubeglass.io/project": "shop" })]);
    mocks.list.mockReturnValue(list);
    const { result, rerender } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    act(() => { useAppStore.setState({ impersonation: { user: "bob", groups: [] } }); });
    rerender();
    expect(result.current).toMatchObject({ projects: [], isLoading: true });
    // The same rows, kept as they were by TanStack, but listed again.
    mocks.list.mockReturnValue({ ...list, updatedAt: 1 });
    rerender();
    expect(result.current.projects.map((p) => p.name)).toEqual(["shop"]);
  });

  it("stays refused through a failure of the list, until a list comes", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web"] } });
    byName = { "shop-web": namespace("shop-web", { "kubeglass.io/project": "shop" }) };
    mocks.list.mockReturnValue(listed([], new ApiError(403, "Forbidden", null)));
    const { result, rerender } = renderHook(() => useProjects(), { wrapper: wrapIn(new QueryClient()) });
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    // One poll the API server answers 500, or doesn't answer in time.
    mocks.list.mockReturnValue(listed([], new ApiError(500, "Internal Server Error", null)));
    rerender();
    expect(result.current).toMatchObject({ error: null, isLoading: false, scope: { read: ["shop-web"] } });
    expect(result.current.projects).toHaveLength(1);
    mocks.list.mockReturnValue(listed([namespace("shop-web", { "kubeglass.io/project": "shop" })]));
    rerender();
    expect(result.current.scope).toBeUndefined();
  });
});
