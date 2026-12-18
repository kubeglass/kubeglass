// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KindDef, KubeObject } from "@/kinds/types";
import { useAppStore } from "@/stores/appStore";

const { api, checkConnectionSoon } = vi.hoisted(() => ({ api: { get: vi.fn() }, checkConnectionSoon: vi.fn() }));
vi.mock("@/hooks/cluster/useHealthCheck", async (orig) => ({ ...(await orig<object>()), checkConnectionSoon }));
vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  apiClient: { get: api.get },
  isDemoMode: () => false,
}));

import { applyEvents, applySnapshot, type ObjectList, useObjects } from "../useObjects";
import { useObjectsIn } from "../useObjectsIn";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onclose: ((e?: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  receive(type: string, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, payload }) });
  }
}

const configMaps = { id: "configmaps", kind: "ConfigMap", group: "", version: "v1", resource: "configmaps", namespaced: true, listable: true, columns: [] } as unknown as KindDef;
const cm = (name: string, rv: string): KubeObject => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name, namespace: "shop", uid: `uid-${name}`, resourceVersion: rv } });

function wrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
}

describe("list versions", () => {
  const list: ObjectList = { rows: [{ obj: cm("a", "1") }], version: "abc:10" };

  it("a watch event leaves the list no longer as listed", () => {
    const next = applyEvents(list, [{ eventType: "MODIFIED", object: cm("a", "2") }]);
    expect(next.version).toBeUndefined();
    expect(next.rows[0]!.obj.metadata.resourceVersion).toBe("2");
    // No events, no change.
    expect(applyEvents(list, [])).toBe(list);
  });

  it("a snapshot too", () => {
    expect(applySnapshot(list, [cm("a", "1")]).version).toBeUndefined();
  });
});

describe("useObjects", () => {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    MockWebSocket.instances = [];
    useAppStore.setState({ backendHealthy: true, currentContext: "colima", contextConfirmed: true, impersonation: null, allowedNamespacesByContext: {} });
    api.get.mockResolvedValue({ data: [cm("a", "1"), cm("b", "2")], summaries: {}, listVersion: "fp1:100" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    api.get.mockReset();
  });

  // Every Projects page asked the namespaces again, and a user who may not list them got 403 each time.
  it("asks a refused list kept for its scope once, not again as each page mounts it", async () => {
    const { ApiError } = await import("@/lib/api");
    api.get.mockRejectedValue(new ApiError(403, "Forbidden", { error: "forbidden", message: "namespaces is forbidden" }));
    const namespaces = { ...configMaps, id: "namespaces", kind: "Namespace", resource: "namespaces", namespaced: false } as KindDef;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = renderHook(() => useObjects(namespaces, { keepRefusal: true }), { wrapper: wrapper(qc) });
    await waitFor(() => expect(first.result.current.error).toBeTruthy());
    first.unmount();
    const second = renderHook(() => useObjects(namespaces, { keepRefusal: true }), { wrapper: wrapper(qc) });
    await new Promise((r) => setTimeout(r, 20));
    expect(second.result.current.error).toBeTruthy();
    expect(api.get).toHaveBeenCalledTimes(1);
    second.unmount();
    // A list that doesn't keep it asks again.
    renderHook(() => useObjects(namespaces), { wrapper: wrapper(qc) });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
  });

  it("opens the watch after the list, with its version, and needs no snapshot", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0]!;
    const q = new URL(ws.url).searchParams;
    expect(q.get("listVersion")).toBe("fp1:100");
    expect(q.get("resource")).toBe("configmaps");
    expect(q.get("namespace")).toBe("shop");
    expect(q.get("ctx")).toBe("colima");
    expect(q.get("sid")).toBeTruthy();
    expect(result.current.live).toBe(false);

    act(() => ws.receive("resource_watch_resumed", { resource: "configmaps" }));
    expect(result.current.live).toBe(true);
    expect(result.current.data?.rows.map((r) => r.obj.metadata.name)).toEqual(["a", "b"]);

    // Changes still apply, and the list is then no longer as listed.
    act(() => ws.receive("resource_watch", { eventType: "DELETED", object: cm("b", "3") }));
    await waitFor(() => expect(result.current.data?.rows.map((r) => r.obj.metadata.name)).toEqual(["a"]));
    expect(result.current.data?.version).toBeUndefined();
  });

  it("opens a new watch on the new cluster after a switch", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));

    act(() => { useAppStore.setState({ currentContext: "mk" }); });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(MockWebSocket.instances[0]!.close).toHaveBeenCalled();
    expect(new URL(MockWebSocket.instances[1]!.url).searchParams.get("ctx")).toBe("mk");
  });

  // A socket that names no cluster is the session's, which the switch is
  // moving: opened meanwhile, it stayed on the cluster left when the
  // switch read nothing again (a link's, as the app opens).
  it("opens the watch once a switch has ended, on the cluster switched to", async () => {
    useAppStore.setState({ currentContext: "mk", contextConfirmed: false, isSwitchingContext: true, switchingContextName: "mk" });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
    await new Promise((r) => setTimeout(r, 150));
    act(() => { useAppStore.setState({ contextConfirmed: true, isSwitchingContext: false, switchingContextName: "" }); });
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 100));
    const open = MockWebSocket.instances.filter((ws) => ws.close.mock.calls.length === 0);
    expect(open.map((ws) => new URL(ws.url).searchParams.get("ctx"))).toEqual(["mk"]);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  // A forbidden List closes the socket with 4403: asking again every 30 s
  // can't change that, and the list polls meanwhile.
  it("doesn't open the watch again after the server refused it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { result } = renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
      await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
      act(() => MockWebSocket.instances[0]!.onclose?.({ code: 4403, reason: "forbidden: configmaps is forbidden" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(result.current.live).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // The cluster's kubeconfig entry changed and the server closed the watch
  // with 1012 to open it again on the new clients: the list checked whether
  // the server was down and waited its backoff, though nothing was.
  it("opens the watch again soon, without a connection check, after the server closed it for new clients", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      checkConnectionSoon.mockClear();
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
      await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
      act(() => MockWebSocket.instances[0]!.onopen?.());
      act(() => MockWebSocket.instances[0]!.onclose?.({ code: 1012, reason: 'kubeconfig_changed: the kubeconfig entry of "colima" changed' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(checkConnectionSoon).not.toHaveBeenCalled();

      // Any other close is checked, and waits its backoff.
      act(() => MockWebSocket.instances[1]!.onclose?.({ code: 1006, reason: "" }));
      expect(checkConnectionSoon).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(MockWebSocket.instances).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // On All namespaces with allowed namespaces set, kube-system's 403 dropped it from
  // the list without a word, and the count read as complete.
  it("names the allowed namespaces it may not list, and lists the others", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { colima: ["shop", "kube-system", "gone"] } });
    // The allowed namespaces go in one request (lib/per-namespace), which
    // the server answers for each as its own request would have been.
    api.get.mockImplementation((path: string) => {
      const url = new URL(path, "http://x");
      if (url.pathname !== "/api/v1/per-namespace") return Promise.reject(new Error(`unexpected ${path}`));
      const answer = (namespace: string) => {
        if (namespace === "kube-system") return { namespace, status: 403, body: { error: "forbidden", message: "configmaps is forbidden" } };
        if (namespace === "gone") return { namespace, status: 500, body: { error: "internal", message: "boom" } };
        return { namespace, status: 200, body: { data: [cm("a", "1")], summaries: {} } };
      };
      return Promise.resolve({ data: url.searchParams.get("namespaces")!.split(",").map(answer) });
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(configMaps), { wrapper: wrapper(queryClient) });
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(1));
    expect(result.current.data?.refused).toEqual(["kube-system"]);
    expect(result.current.data?.failed).toEqual(["gone"]);
    expect(api.get).toHaveBeenCalledTimes(1);
    useAppStore.setState({ allowedNamespacesByContext: {} });
  });

  it("refreshes at the user's refresh speed while there is no watch", async () => {
    useAppStore.setState({ pollSpeedMultiplier: 2 });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    const query = queryClient.getQueryCache().findAll({ queryKey: ["objects"] })[0]!;
    const interval = (query.observers[0]!.options as { refetchInterval?: unknown }).refetchInterval;
    expect(interval).toBe(60_000);
    useAppStore.setState({ pollSpeedMultiplier: 1 });
  });
});

describe("a custom resource's list in table mode", () => {
  // The API server's printer columns: every custom resource is listed in Table form.
  const crd = { id: "helmchartconfigs.helm.cattle.io", kind: "HelmChartConfig", group: "helm.cattle.io", version: "v1", resource: "helmchartconfigs", namespaced: true, listable: true } as unknown as KindDef;
  const cr = (name: string, rv: string): KubeObject => ({ apiVersion: "helm.cattle.io/v1", kind: "HelmChartConfig", metadata: { name, namespace: "shop", uid: `uid-${name}`, resourceVersion: rv } });
  const table = (objs: KubeObject[], cell: string) => ({
    data: objs, summaries: {}, columns: [{ name: "Name", type: "string" }, { name: "Values", type: "string" }],
    cells: Object.fromEntries(objs.map((o) => [o.metadata.uid, [o.metadata.name, cell]])), listVersion: "fp:1",
  });
  const paths = () => api.get.mock.calls.map((c) => String(c[0]));
  const lists = () => paths().filter((path) => !path.includes("fieldSelector"));
  const rowReads = () => paths().filter((path) => path.includes("fieldSelector"));

  beforeEach(() => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    MockWebSocket.instances = [];
    useAppStore.setState({ backendHealthy: true, currentContext: "colima", contextConfirmed: true, impersonation: null, allowedNamespacesByContext: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    api.get.mockReset();
  });

  // 500 HelmChartConfigs, 20 label patches a second: the whole list was read again every 2 s, 30 times a minute.
  it("reads the rows of the few objects that changed, and the whole list again at most every so often", async () => {
    const all = Array.from({ length: 50 }, (_, i) => cr(`c-${i}`, "1"));
    api.get.mockImplementation(async (path: string) => {
      const one = /fieldSelector=metadata\.name%3D([\w-]+)/.exec(path)?.[1];
      return one ? table([cr(one, "2")], "new") : table(all, "old");
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(crd, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.receive("resource_watch_resumed", { resource: "helmchartconfigs" }));
    expect(lists()).toHaveLength(1);

    // One object changes: its row is read, not the list.
    act(() => ws.receive("resource_watch", { eventType: "MODIFIED", object: cr("c-7", "2") }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(rowReads()).toEqual(["/api/v1/objects/helm.cattle.io/v1/helmchartconfigs?namespace=shop&table=1&fieldSelector=metadata.name%3Dc-7"]);
    expect(lists()).toHaveLength(1);
    await waitFor(() => expect(result.current.data?.rows.find((r) => r.obj.metadata.name === "c-7")?.cells).toEqual(["c-7", "new"]));

    // A row read the rate limit refuses waits as asked and reads the row again, not the list.
    const { ApiError } = await import("@/lib/api");
    let refused = 0;
    api.get.mockImplementation(async (path: string) => {
      const one = /fieldSelector=metadata\.name%3D([\w-]+)/.exec(path)?.[1];
      if (one === "c-8" && refused++ === 0) throw new ApiError(429, "Too Many Requests", { error: "rate_limited", message: "slow down" }, { retryAfterMs: 3000 });
      return one ? table([cr(one, "3")], "newer") : table(all, "old");
    });
    act(() => ws.receive("resource_watch", { eventType: "MODIFIED", object: cr("c-8", "3") }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(lists()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
    expect(rowReads().filter((p) => p.endsWith("c-8"))).toHaveLength(2);
    expect(lists()).toHaveLength(1);
    await waitFor(() => expect(result.current.data?.rows.find((r) => r.obj.metadata.name === "c-8")?.cells).toEqual(["c-8", "newer"]));
    api.get.mockImplementation(async (path: string) => {
      const one = /fieldSelector=metadata\.name%3D([\w-]+)/.exec(path)?.[1];
      return one ? table([cr(one, "2")], "new") : table(all, "old");
    });

    // 20 changes a second for a minute: a few reads of the list, not 30.
    for (let s = 0; s < 60; s++) {
      act(() => ws.receive("resource_watch_batch", Array.from({ length: 20 }, (_, i) => ({ eventType: "MODIFIED", object: cr(`c-${(s * 20 + i) % 50}`, `${s + 3}`) }))));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    }
    expect(lists().length).toBeLessThanOrEqual(6);
  });

  // Past its tries, a row's cells waited for the next read of the list, which a quiet watch never makes: old until a reload.
  it("reads the whole list once, after its wait, when a row's reads keep failing", async () => {
    const all = Array.from({ length: 5 }, (_, i) => cr(`c-${i}`, "1"));
    const { ApiError } = await import("@/lib/api");
    let listed = 0;
    api.get.mockImplementation(async (path: string) => {
      if (/fieldSelector=/.test(path)) throw new ApiError(500, "Internal Server Error", { error: "internal_error", message: "boom" });
      return table(all, listed++ === 0 ? "old" : "listed");
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(crd, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.receive("resource_watch_resumed", { resource: "helmchartconfigs" }));
    act(() => ws.receive("resource_watch", { eventType: "MODIFIED", object: cr("c-3", "2") }));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(rowReads()).toHaveLength(1 + 3);
    expect(lists()).toHaveLength(2);
    await waitFor(() => expect(result.current.data?.rows.find((r) => r.obj.metadata.name === "c-3")?.cells).toEqual(["c-3", "listed"]));
    // Once: the watch is quiet again.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(lists()).toHaveLength(2);
  });
});

describe("useObjects with other clusters", () => {
  const OTHERS = ["mk"];
  beforeEach(() => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    MockWebSocket.instances = [];
    useAppStore.setState({ backendHealthy: true, currentContext: "colima", contextConfirmed: true, impersonation: null, allowedNamespacesByContext: {} });
    api.get.mockImplementation((_path: string, opts?: { cluster?: string }) => Promise.resolve(opts?.cluster === "mk"
      ? { data: [cm("b", "5")], summaries: {}, listVersion: "mk:5" }
      : { data: [cm("a", "1")], summaries: {}, listVersion: "colima:1" }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    api.get.mockReset();
  });

  const names = (rows: { obj: KubeObject; cluster?: string }[] | undefined) => rows?.map((r) => `${r.cluster}/${r.obj.metadata.name}`);

  it("lists and watches each cluster on its own, and every row says its cluster", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(configMaps, { namespace: "shop", clusters: OTHERS }), { wrapper: wrapper(queryClient) });

    await waitFor(() => expect(names(result.current.data?.rows)).toEqual(["colima/a", "mk/b"]));
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining("/configmaps"), expect.objectContaining({ cluster: "mk" }));
    expect(result.current.clusters?.map((c) => [c.cluster, c.count])).toEqual([["colima", 1], ["mk", 1]]);

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const params = (ws: MockWebSocket) => new URL(ws.url).searchParams;
    const mk = MockWebSocket.instances.find((ws) => params(ws).get("cluster") === "mk")!;
    const own = MockWebSocket.instances.find((ws) => !params(ws).get("cluster"))!;
    // Both name the tab's cluster; mk's names its own too, and its list's version.
    expect(params(mk).get("ctx")).toBe("colima");
    expect(params(mk).get("listVersion")).toBe("mk:5");
    expect(params(own).get("listVersion")).toBe("colima:1");

    // Live only once every cluster's watch is.
    act(() => own.receive("resource_watch_resumed", {}));
    expect(result.current.live).toBe(false);
    act(() => mk.receive("resource_watch_resumed", {}));
    expect(result.current.live).toBe(true);

    // An event on mk's watch changes mk's rows only.
    act(() => mk.receive("resource_watch", { eventType: "ADDED", object: cm("c", "6") }));
    await waitFor(() => expect(names(result.current.data?.rows)).toEqual(["colima/a", "mk/b", "mk/c"]));
  });

  it("keeps the other clusters' rows when one fails, and says which", async () => {
    api.get.mockImplementation((_path: string, opts?: { cluster?: string }) => (opts?.cluster === "mk"
      ? Promise.reject(new Error("the cluster didn't answer"))
      : Promise.resolve({ data: [cm("a", "1")], summaries: {}, listVersion: "colima:1" })));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(configMaps, { namespace: "shop", clusters: OTHERS }), { wrapper: wrapper(queryClient) });
    // One more try first, as for any list.
    await waitFor(() => expect(result.current.clusters?.[1]?.error?.message).toBe("the cluster didn't answer"), { timeout: 4000 });
    expect(names(result.current.data?.rows)).toEqual(["colima/a"]);
    expect(result.current.error).toBeNull();
  });

  it("leaves a list of the current cluster as it was: no cluster on its rows", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useObjects(configMaps, { namespace: "shop" }), { wrapper: wrapper(queryClient) });
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(1));
    expect(result.current.data?.rows[0]!.cluster).toBeUndefined();
    expect(result.current.clusters).toBeUndefined();
    expect(api.get).toHaveBeenCalledTimes(1);
  });
});

describe("useObjects while another list loads", () => {
  // Each namespace's ConfigMaps, by label selector; blog's never come.
  const inNs = (namespace: string, name: string): KubeObject => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name, namespace, uid: `${namespace}/${name}`, resourceVersion: "1" } });
  beforeEach(() => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    MockWebSocket.instances = [];
    useAppStore.setState({ backendHealthy: true, currentContext: "colima", contextConfirmed: true, impersonation: null, allowedNamespacesByContext: {} });
    api.get.mockImplementation((path: string) => {
      const q = new URLSearchParams(path.split("?")[1]);
      const ns = q.get("namespace") ?? "";
      if (ns.startsWith("blog")) return new Promise(() => {});
      return Promise.resolve({ data: [inNs(ns, q.get("labelSelector") ? "web" : "settings")], summaries: {} });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    api.get.mockReset();
  });
  const names = (rows: { obj: KubeObject }[] | undefined) => rows?.map((r) => `${r.obj.metadata.namespace}/${r.obj.metadata.name}`);

  it("starts another namespace's list empty and loading, never with the last one's rows", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(({ namespace }) => useObjects(configMaps, { namespace }), { wrapper: wrapper(queryClient), initialProps: { namespace: "shop" } });
    await waitFor(() => expect(names(result.current.data?.rows)).toEqual(["shop/settings"]));

    rerender({ namespace: "blog" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
  });

  it("keeps the rows while the same namespace's list refetches for another label selector", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let answer: (v: unknown) => void = () => {};
    const { result, rerender } = renderHook(({ labelSelector }) => useObjects(configMaps, { namespace: "shop", labelSelector }), { wrapper: wrapper(queryClient), initialProps: { labelSelector: "" } });
    await waitFor(() => expect(names(result.current.data?.rows)).toEqual(["shop/settings"]));

    api.get.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    rerender({ labelSelector: "app=web" });
    expect(names(result.current.data?.rows)).toEqual(["shop/settings"]);
    act(() => answer({ data: [inNs("shop", "web")], summaries: {} }));
    await waitFor(() => expect(names(result.current.data?.rows)).toEqual(["shop/web"]));
  });

  it("starts a project's lists empty when it is switched to one in other namespaces", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, rerender } = renderHook(({ namespaces }) => useObjectsIn(configMaps, namespaces), { wrapper: wrapper(queryClient), initialProps: { namespaces: ["shop", "shop-db"] } });
    await waitFor(() => expect(names(result.current.data?.rows)).toEqual(["shop/settings", "shop-db/settings"]));
    expect(result.current.loading).toEqual([]);

    rerender({ namespaces: ["blog", "blog-db"] });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
    expect(result.current.loading).toEqual(["blog", "blog-db"]);
  });
});
