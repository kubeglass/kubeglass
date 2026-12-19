// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));
// Each namespace's request as it would go alone: lib/per-namespace's tests cover sending them as one.
vi.mock("@/lib/per-namespace", () => ({
  getInNamespace: (pathFor: (ns: string) => string, ns: string, opts?: unknown) => get(pathFor(ns), opts),
}));

import { mergeHistory, mergeRecording, useNamespacesChanges, useNamespacesProblems } from "../useNamespacesData";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, children);

describe("useNamespacesProblems", () => {
  it("names the namespaces whose problems didn't come, and asks them again", async () => {
    get.mockImplementation((path: string) => (path.includes("shop-web")
      ? Promise.reject(new ApiError(403, "Forbidden", { error: "forbidden", message: "forbidden" }))
      : Promise.resolve({ data: [] })));
    const { result } = renderHook(() => useNamespacesProblems(["shop-api", "shop-web"]), { wrapper });
    await waitFor(() => expect(result.current.failed).toEqual(["shop-web"]));
    expect(result.current.error).toBeNull();
    expect(result.current.failedError).toBeInstanceOf(ApiError);
    get.mockClear();
    result.current.refetch?.();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledWith("/api/v1/problems?namespace=shop-web", expect.anything());
  });

  it("is an error when no namespace answered", async () => {
    get.mockRejectedValue(new ApiError(403, "Forbidden", { error: "forbidden", message: "forbidden" }));
    const { result } = renderHook(() => useNamespacesProblems(["a", "b"]), { wrapper });
    await waitFor(() => expect(result.current.error).toBeInstanceOf(ApiError));
    expect(result.current.failed).toEqual([]);
  });

  const problem = (namespace: string) => ({ group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace, name: "web", uid: `u-${namespace}`, count: 1, summary: { tone: "error", state: "Degraded" } });

  // Another project's namespaces: their problems aren't these.
  it("shows no other namespace's problems while those newly asked load", async () => {
    let answerPay: (v: unknown) => void = () => {};
    get.mockImplementation((path: string) => (path.includes("namespace=pay")
      ? new Promise((resolve) => { answerPay = resolve; })
      : Promise.resolve({ data: [problem("shop")] })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(({ namespaces }) => useNamespacesProblems(namespaces), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
      initialProps: { namespaces: ["shop"] },
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    rerender({ namespaces: ["pay"] });
    expect(result.current.rows).toEqual([]);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.loading).toEqual(["pay"]);
    answerPay({ data: [], unavailable: ["pods", "alerts"] });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.loading).toEqual([]);
    expect(result.current.unavailableIn).toEqual({ pay: ["pods", "alerts"] });
  });

  // The server's order (problems.sortRows), which the Overview shows: a
  // project's list had the oldest first.
  it("lists the namespaces' problems errors first, then the newest, as the server orders each", async () => {
    const row = (namespace: string, name: string, tone: string, since?: string) => ({ ...problem(namespace), name, uid: `u-${namespace}-${name}`, summary: { tone, state: "Degraded", ...(since ? { since } : {}) } });
    get.mockImplementation((path: string) => Promise.resolve({ data: path.includes("namespace=shop")
      ? [row("shop", "new-error", "error", "2026-12-18T10:00:00Z"), row("shop", "old-error", "error", "2026-12-18T08:00:00Z"), row("shop", "warning", "warn", "2026-12-18T11:00:00Z")]
      : [row("pay", "mid-error", "error", "2026-12-18T09:00:00Z"), row("pay", "no-time", "error"), row("pay", "old-warning", "warn", "2026-12-17T00:00:00Z")] }));
    const { result } = renderHook(() => useNamespacesProblems(["shop", "pay"]), { wrapper });
    await waitFor(() => expect(result.current.rows).toHaveLength(6));
    expect(result.current.rows.map((r) => r.name)).toEqual(["new-error", "mid-error", "old-error", "no-time", "warning", "old-warning"]);
  });

  it("is loading while any namespace's problems are on their way, and names those", async () => {
    get.mockImplementation((path: string) => (path.includes("namespace=pay")
      ? new Promise(() => {})
      : Promise.resolve({ data: [problem("shop")], unavailable: ["secrets"] })));
    const { result } = renderHook(() => useNamespacesProblems(["shop", "pay"]), { wrapper });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.isLoading).toBe(true);
    expect(result.current.loading).toEqual(["pay"]);
    expect(result.current.unavailableIn).toEqual({ shop: ["secrets"] });
  });
});

describe("useNamespacesChanges", () => {
  // KubeGlass may read the cluster's records in some namespaces and not in others.
  it("says which of the cluster's records were read in some of the namespaces only, and which in none", async () => {
    get.mockImplementation((path: string) => Promise.resolve({
      data: {
        changes: [], total: 0, since: "",
        history: path.includes("shop-web")
          ? { state: "done", unread: ["helmreleases", "replicasets"], partlyRead: [{ resource: "replicasets", namespaces: [] }] }
          : { state: "done", unread: ["helmreleases"], partlyRead: [{ resource: "replicasets", namespaces: ["shop-api"] }] },
      },
    }));
    const { result } = renderHook(() => useNamespacesChanges(["shop-api", "shop-web"]), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.history).toEqual({ state: "done", unread: ["helmreleases"], partlyRead: [{ resource: "replicasets", namespaces: ["shop-api"] }] });
  });
});

describe("mergeHistory", () => {
  it("is reading while any namespace is, and says of one namespace what its answer says", () => {
    expect(mergeHistory([{ state: "done" }, { state: "reading" }])).toEqual({ state: "reading" });
    expect(mergeHistory([{ state: "done", unread: ["replicasets"], partlyRead: [{ resource: "replicasets", namespaces: [] }] }])).toEqual({ state: "done", unread: ["replicasets"] });
    expect(mergeHistory([])).toBeUndefined();
  });

  // The server names only the namespaces the user may list the records in.
  it("names no namespace an answer didn't name", () => {
    expect(mergeHistory([{ state: "done" }, { state: "done", unread: ["helmreleases"] }])).toEqual({ state: "done", partlyRead: [{ resource: "helmreleases", namespaces: [] }] });
  });
});

// Credentials limited to some namespaces: KubeGlass records a kind in those
// it may list it in, up to a limit, and each namespace's answer says so.
describe("mergeRecording", () => {
  const EVERY_KIND = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];

  it("counts a kind recorded in one namespace and not in another as partly recorded, and one recorded in none as unrecorded", () => {
    const shop = { unrecorded: ["secrets"], partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }, { resource: "configmaps", namespaces: ["shop"] }] };
    const pay = { unrecorded: ["secrets", "deployments", "configmaps"], partlyRecorded: [{ resource: "deployments", namespaces: [] }, { resource: "configmaps", namespaces: [] }] };
    expect(mergeRecording([shop, pay])).toEqual({
      unrecorded: ["secrets"],
      partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }, { resource: "configmaps", namespaces: ["shop"] }],
    });
  });

  it("leaves out the kinds every namespace records, even those recorded in some namespaces of the cluster only", () => {
    const shop = { partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }] };
    const pay = { partlyRecorded: [{ resource: "deployments", namespaces: ["pay"] }] };
    expect(mergeRecording([shop, pay])).toEqual({ unrecorded: [], partlyRecorded: [] });
  });

  it("keeps the namespaces left out, and how many of them, for kinds recorded in some or none of them", () => {
    const a = { partlyRecorded: [{ resource: "deployments", namespaces: ["a"], leftOutCount: 40 }, { resource: "secrets", namespaces: [], leftOut: [], leftOutCount: 40 }], unrecorded: ["secrets"] };
    const b = { unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "deployments", namespaces: [], leftOut: ["b"], leftOutCount: 40 }, { resource: "secrets", namespaces: [], leftOut: ["b"], leftOutCount: 40 }] };
    const c = { unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "deployments", namespaces: [], leftOut: ["c"], leftOutCount: 40 }, { resource: "secrets", namespaces: [], leftOutCount: 40 }] };
    expect(mergeRecording([a, b, c])).toEqual({
      unrecorded: ["secrets"],
      partlyRecorded: [
        { resource: "deployments", namespaces: ["a"], leftOut: ["b", "c"], leftOutCount: 2 },
        { resource: "secrets", namespaces: [], leftOut: ["b"], leftOutCount: 1 },
      ],
    });
  });

  // The server names only the namespaces the user may list the kind in.
  it("names no namespace an answer didn't name", () => {
    const shop = { unrecorded: [], partlyRecorded: [{ resource: "secrets", namespaces: [] }] };
    const pay = { unrecorded: ["secrets"], partlyRecorded: [{ resource: "secrets", namespaces: null }] };
    expect(mergeRecording([shop, pay]).partlyRecorded).toEqual([{ resource: "secrets", namespaces: [] }]);
  });

  it("says of one namespace what its answer says, in the order KubeGlass records the kinds", () => {
    expect(mergeRecording([{ unrecorded: ["secrets", "deployments"] }])).toEqual({ unrecorded: ["deployments", "secrets"], partlyRecorded: [] });
    expect(mergeRecording([{ unrecorded: EVERY_KIND }, { unrecorded: [...EVERY_KIND].reverse() }]).unrecorded).toEqual(EVERY_KIND);
    expect(mergeRecording([])).toEqual({ unrecorded: [], partlyRecorded: [] });
  });
});

describe("useNamespacesChanges, what KubeGlass records", () => {
  const answer = (unrecorded: string[], partlyRecorded: unknown[] = []) => ({ data: { changes: [], total: 0, since: "", unrecorded, partlyRecorded } });

  it("says nothing of it until every namespace answered", async () => {
    let answerPay: (v: unknown) => void = () => {};
    get.mockImplementation((path: string) => (path.includes("namespace=pay")
      ? new Promise((resolve) => { answerPay = resolve; })
      : Promise.resolve(answer(["secrets"], [{ resource: "deployments", namespaces: ["shop"] }]))));
    const { result } = renderHook(() => useNamespacesChanges(["shop", "pay"]), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    // Shop alone would make it look recorded in both.
    expect(result.current.isLoading).toBe(true);
    expect(result.current.recording).toBeUndefined();
    answerPay(answer(["secrets", "deployments"], [{ resource: "deployments", namespaces: [] }]));
    await waitFor(() => expect(result.current.recording).toBeDefined());
    expect(result.current.recording).toEqual({ unrecorded: ["secrets"], partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }], namespaces: ["shop", "pay"] });
  });

  it("doesn't count a namespace whose request failed as recording nothing", async () => {
    get.mockImplementation((path: string) => (path.includes("namespace=pay")
      ? Promise.reject(new TypeError("Failed to fetch"))
      : Promise.resolve(answer(["secrets"], [{ resource: "deployments", namespaces: ["shop"] }]))));
    const { result } = renderHook(() => useNamespacesChanges(["shop", "pay"]), { wrapper });
    await waitFor(() => expect(result.current.failed).toEqual(["pay"]));
    expect(result.current.error).toBeNull();
    expect(result.current.failedError).toBeInstanceOf(TypeError);
    expect(result.current.recording).toEqual({ unrecorded: ["secrets"], partlyRecorded: [], namespaces: ["shop"] });
    get.mockClear();
    result.current.refetch();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledWith("/api/v1/changes?namespace=pay&limit=100", expect.anything());
  });

  it("is an error when no namespace answered", async () => {
    get.mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = renderHook(() => useNamespacesChanges(["shop", "pay"]), { wrapper });
    await waitFor(() => expect(result.current.error).toBeInstanceOf(TypeError));
    expect(result.current.failed).toEqual([]);
    expect(result.current.recording).toEqual({ unrecorded: [], partlyRecorded: [], namespaces: [] });
  });
});
