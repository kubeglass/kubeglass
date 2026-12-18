// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { get, batched } = vi.hoisted(() => ({ get: vi.fn(), batched: { on: false } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));
// Each namespace's request as it would go alone, unless a test sends them as one.
vi.mock("@/lib/per-namespace", async (orig) => {
  const real = await orig<PerNamespace>();
  return {
    getInNamespace: (pathFor: (ns: string) => string, ns: string, opts?: { signal?: AbortSignal; cluster?: string }) =>
      (batched.on ? real.getInNamespace(pathFor, ns, opts) : get(pathFor(ns), opts)),
  };
});

import type * as PerNamespaceModule from "@/lib/per-namespace";
import { useAppStore } from "@/stores/appStore";

type PerNamespace = typeof PerNamespaceModule;

import { type AlertRow, answeredDown, mergeProblems, type ProblemRow, recheckWhilePending, useOtherClustersProblems, useProblems, withAlerts } from "../useProblems";

const problem = (name: string, tone: "error" | "warn", minutesAgo: number, cluster?: string): ProblemRow => ({
  group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "shop", name, uid: name, count: 1, cluster,
  summary: { tone, state: "x", problem: "CrashLoop", since: new Date(Date.now() - minutesAgo * 60_000).toISOString() },
});

// The server answers a slow cluster's check at once and asks it again in
// the background: the page asks again soon to get that answer.
describe("recheckWhilePending", () => {
  // It asked every 5 s for as long as a cluster stayed slow, after the background check had said slow too.
  it("asks again in 5 s while the server asks a cluster again, and at the usual pace otherwise", () => {
    expect(recheckWhilePending([{ rechecking: true, why: { reason: "slow" } }, {}], 30_000)).toBe(5_000);
    expect(recheckWhilePending([{ rechecking: true }], 30_000)).toBe(5_000);
    expect(recheckWhilePending([{ why: { reason: "slow" } }, {}], 30_000)).toBe(30_000);
    expect(recheckWhilePending(undefined, 60_000)).toBe(60_000);
  });
});

// Multi-cluster lists and Needs attention counted a slow cluster as down.
describe("answeredDown", () => {
  it("counts a cluster that doesn't answer as down, not a slow one", () => {
    expect(answeredDown({ reachable: false, why: { reason: "noAnswer" } })).toBe(true);
    expect(answeredDown({ reachable: false })).toBe(true);
    expect(answeredDown({ reachable: false, why: { reason: "slow" } })).toBe(false);
    expect(answeredDown({ reachable: true })).toBe(false);
  });
});

describe("mergeProblems", () => {
  it("puts errors first and then the newest, whichever cluster they are from", () => {
    const merged = mergeProblems([
      [problem("a", "error", 5, "lab"), problem("b", "warn", 90, "lab")],
      [problem("c", "error", 60, "eu"), problem("d", "warn", 10, "eu")],
    ]);
    expect(merged.map((p) => `${p.cluster}/${p.name}`)).toEqual(["lab/a", "eu/c", "eu/d", "lab/b"]);
  });
});

describe("withAlerts", () => {
  const alert = (name: string, tone: "error" | "warn", minutesAgo?: number): AlertRow => ({
    name, tone, severity: tone === "error" ? "critical" : "warning", labels: { alertname: name },
    ...(minutesAgo !== undefined && { since: new Date(Date.now() - minutesAgo * 60_000).toISOString() }),
  });

  // A critical alert sat under every warning, and behind Show more past ten problems.
  it("sorts firing alerts with the problems: errors first, then the newest", () => {
    const rows = withAlerts(
      [problem("a", "error", 30), problem("b", "warn", 5 * 1440), problem("c", "warn", 10)],
      [alert("QuotaAlmostFull", "warn", 37 * 60), alert("APIServerDown", "error", 3), alert("NoTime", "warn")],
    );
    expect(rows.map((r) => r.problem?.name ?? r.alert?.name)).toEqual(["APIServerDown", "a", "c", "QuotaAlmostFull", "b", "NoTime"]);
  });
});

// The Overview said "12 problems in shop" over every namespace's rows while shop's loaded.
describe("useProblems", () => {
  it("shows another namespace's problems only once they come", async () => {
    get.mockImplementation((path: string) => (path.includes("namespace=shop") ? new Promise(() => {}) : Promise.resolve({ data: [problem("web", "error", 3)] })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result, rerender } = renderHook((ns: string) => useProblems(ns), { wrapper, initialProps: "all" });
    await waitFor(() => expect(result.current.data?.data).toHaveLength(1));
    rerender("shop");
    expect(result.current.data).toBeUndefined();
  });
});

describe("useOtherClustersProblems", () => {
  it("asks each cluster on its own and marks each row with its cluster", async () => {
    get.mockImplementation((_path: string, opts: { cluster?: string }) => Promise.resolve(opts.cluster === "eu"
      ? { data: [problem("web", "error", 3)] }
      : Promise.reject(new Error("no answer"))));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useOtherClustersProblems(CLUSTERS, "shop"), { wrapper });
    await waitFor(() => expect(result.current[0]?.data?.data[0]?.cluster).toBe("eu"));
    expect(get).toHaveBeenCalledWith("/api/v1/problems?namespace=shop", expect.objectContaining({ cluster: "eu" }));
    await waitFor(() => expect(result.current[1]?.error?.message).toBe("no answer"), { timeout: 4000 });
  });
});

const CLUSTERS = ["eu", "us"];

function Wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: useState(() => new QueryClient())[0] }, children);
}
const row = (name: string, namespace: string | undefined, resource = "pods"): ProblemRow => ({ ...problem(name, "error", 5), namespace, resource, kind: resource === "nodes" ? "Node" : "Pod" });

describe("useProblems for every namespace, with allowed namespaces", () => {
  afterEach(() => {
    get.mockReset();
    useAppStore.setState({ currentContext: "", allowedNamespacesByContext: {} });
  });

  it("reads each allowed namespace, as the lists do, and the cluster for what is in no namespace", async () => {
    useAppStore.setState({ currentContext: "colima", allowedNamespacesByContext: { colima: ["team-a", "team-b"] } });
    get.mockImplementation((path: string) => Promise.resolve(({
      // The user may list nodes, not pods everywhere.
      "/api/v1/problems": { data: [row("node-1", undefined, "nodes"), row("elsewhere", "other")], unavailable: ["pods", "deployments", "alerts"], alerts: [{ name: "Down", tone: "error", severity: "critical", labels: {} }, { name: "Other", tone: "warn", severity: "warning", namespace: "other", labels: {} }] },
      "/api/v1/problems?namespace=team-a": { data: [row("web", "team-a")], unavailable: [] },
      "/api/v1/problems?namespace=team-b": { data: [], unavailable: ["jobs"] },
    } as Record<string, unknown>)[path]));
    const { result } = renderHook(() => useProblems("all"), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(get).toHaveBeenCalledTimes(3);
    expect(result.current.data!.data.map((p) => p.name).sort()).toEqual(["node-1", "web"]);
    // Pods and deployments were read in each namespace; jobs not in team-b, alerts nowhere.
    expect(result.current.data!.unavailable?.sort()).toEqual(["alerts", "jobs"]);
    expect(result.current.data!.alerts?.map((a) => a.name)).toEqual(["Down"]);
    expect(result.current.data!.notChecked).toBeUndefined();
  });

  // Nothing said the rate limit was why the Overview counted "28 of 50" namespaces.
  it("says when the rate limit is why namespaces weren't checked", async () => {
    const { ApiError } = await import("@/lib/api");
    useAppStore.setState({ currentContext: "colima", allowedNamespacesByContext: { colima: ["team-a", "team-b"] } });
    get.mockImplementation((path: string) => (path.endsWith("team-b")
      ? Promise.reject(new ApiError(429, "Too Many Requests", { error: "rate_limited", message: "rate limit exceeded" }, { retryAfterMs: 1000 }))
      : Promise.resolve({ data: [], unavailable: [] })));
    const { result } = renderHook(() => useProblems("all"), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data!.notChecked).toEqual(["team-b"]);
    expect(result.current.data!.notCheckedRateLimited).toBe(true);
  });

  it("names the namespaces that didn't answer, and fails only when none did", async () => {
    useAppStore.setState({ currentContext: "colima", allowedNamespacesByContext: { colima: ["team-a", "team-b"] } });
    get.mockImplementation((path: string) => (path.endsWith("team-b") ? Promise.reject(new Error("timeout")) : Promise.resolve({ data: [], unavailable: [] })));
    const { result } = renderHook(() => useProblems("all"), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data!.notChecked).toEqual(["team-b"]);
    expect(result.current.data!.notCheckedRateLimited).toBeUndefined();

    get.mockImplementation((path: string) => (path.includes("namespace=") ? Promise.reject(new Error("timeout")) : Promise.resolve({ data: [] })));
    const none = renderHook(() => useProblems("all"), { wrapper: Wrapper });
    // It asks once more before it says so.
    await waitFor(() => expect(none.result.current.error?.message).toBe("timeout"), { timeout: 4000 });
  });

  // With 50 allowed namespaces the Overview asked 51 times every 15 s, and ran into the rate limit.
  it("asks for the allowed namespaces 25 to a request, beside the one for the cluster", async () => {
    batched.on = true;
    const allowed = Array.from({ length: 50 }, (_, i) => `team-${i}`);
    useAppStore.setState({ currentContext: "colima", allowedNamespacesByContext: { colima: allowed } });
    get.mockImplementation((path: string) => {
      if (!path.startsWith("/api/v1/per-namespace")) return Promise.resolve({ data: [], unavailable: ["pods"] });
      const asked = new URL(path, "http://x").searchParams.get("namespaces")!.split(",");
      return Promise.resolve({ data: asked.map((namespace) => namespace === "team-7"
        ? { namespace, status: 403, body: { error: "forbidden", message: "pods is forbidden" } }
        : { namespace, status: 200, body: { data: [row(`web-${namespace}`, namespace)], unavailable: [] } }) });
    });
    const { result } = renderHook(() => useProblems("all"), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    // 50 namespaces in two requests, not 50.
    expect(get).toHaveBeenCalledTimes(3);
    expect(result.current.data!.data).toHaveLength(49);
    expect(result.current.data!.notChecked).toEqual(["team-7"]);
    batched.on = false;
  });

  it("asks once for a namespace, or for the cluster when none are allowed", async () => {
    get.mockResolvedValue({ data: [] });
    useAppStore.setState({ currentContext: "colima", allowedNamespacesByContext: { colima: ["team-a"] } });
    const one = renderHook(() => useProblems("team-a"), { wrapper: Wrapper });
    await waitFor(() => expect(one.result.current.data).toBeDefined());
    expect(get.mock.calls.map((c) => c[0])).toEqual(["/api/v1/problems?namespace=team-a"]);
    get.mockClear();
    useAppStore.setState({ allowedNamespacesByContext: {} });
    const all = renderHook(() => useProblems("all"), { wrapper: Wrapper });
    await waitFor(() => expect(all.result.current.data).toBeDefined());
    expect(get.mock.calls.map((c) => c[0])).toEqual(["/api/v1/problems"]);
  });
});
