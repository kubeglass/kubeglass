// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import { refreshEverything } from "@/lib/refresh";

import { forgetRefusedMetrics, useNamespacePodMetrics, useUsageAgainWhereListed } from "../useMetrics";

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client }, children);
}

const usage = (namespace: string, podName: string) => ({ namespace, podName, cpuCores: 0.004, memoryBytes: 680 * 1024 });

// A user who may read pods in two namespaces got "–" for every pod's CPU and
// memory on All namespaces: the page asked /top/pods across the cluster (403).
describe("useNamespacePodMetrics", () => {
  // Namespaces where the user may read usage.
  let readable: Set<string>;
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    readable = new Set(["kg-jobs", "kg-labs"]);
    forgetRefusedMetrics();
    useAppStore.setState({ currentContext: "test-view-only", prometheusUnavailable: false, impersonation: null, allowedNamespacesByContext: { "test-view-only": ["kg-jobs", "kg-labs", "kube-system"] } });
    // The server reads each namespace as the user and names those that refused.
    get.mockImplementation((path: string) => {
      const asked = new URL(path, "http://x").searchParams.get("namespaces")?.split(",") ?? [];
      const refused = asked.filter((ns) => !readable.has(ns));
      return Promise.resolve({
        data: asked.filter((ns) => readable.has(ns)).map((ns) => usage(ns, `chatty-${ns}`)),
        meta: refused.length > 0 ? { refused } : {},
      });
    });
  });
  afterEach(() => {
    get.mockReset();
    useAppStore.setState({ allowedNamespacesByContext: {} });
  });

  // Each allowed namespace was a request of its own, every 10 s, kube-system's 403 each time too.
  it("asks for the allowed namespaces in one request on All namespaces, and not again for those that refused", async () => {
    const { result } = renderHook(() => useNamespacePodMetrics("all"), { wrapper });
    await waitFor(() => expect(result.current.data?.size).toBe(2));
    expect([...result.current.data!.keys()]).toEqual(["kg-jobs/chatty-kg-jobs", "kg-labs/chatty-kg-labs"]);
    expect(get.mock.calls.map((c) => c[0] as string)).toEqual(["/api/v1/top/pods?limit=5000&namespaces=kg-jobs%2Ckg-labs%2Ckube-system"]);
    await act(() => result.current.refetch());
    expect(get.mock.calls.map((c) => c[0] as string)).toEqual([
      "/api/v1/top/pods?limit=5000&namespaces=kg-jobs%2Ckg-labs%2Ckube-system",
      "/api/v1/top/pods?limit=5000&namespaces=kg-jobs%2Ckg-labs",
    ]);
    expect(result.current.data?.size).toBe(2);
  });

  it("asks nothing when every allowed namespace refused lately", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { "test-view-only": ["kube-system"] } });
    const { result } = renderHook(() => useNamespacePodMetrics("all"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(() => result.current.refetch());
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current.data?.size).toBe(0);
  });

  it("asks across the cluster without allowed namespaces", async () => {
    useAppStore.setState({ allowedNamespacesByContext: {} });
    get.mockResolvedValue({ data: [usage("shop", "web")] });
    const { result } = renderHook(() => useNamespacePodMetrics("all"), { wrapper });
    await waitFor(() => expect(result.current.data?.size).toBe(1));
    expect(get).toHaveBeenCalledWith("/api/v1/top/pods?limit=5000", expect.anything());
  });

  const asked = () => get.mock.calls.map((c) => new URL(c[0] as string, "http://x").searchParams.get("namespaces"));

  // After a RoleBinding in kube-system its pods were listed within 10 s, and
  // their CPU and memory read "–" for five minutes more: only a reload asked again.
  it("asks a namespace again once the list can read it", async () => {
    const { result, rerender } = renderHook(
      ({ refused }: { refused: readonly string[] | undefined }) => {
        useUsageAgainWhereListed("all", refused);
        return useNamespacePodMetrics("all");
      },
      { wrapper, initialProps: { refused: ["kube-system"] } },
    );
    await waitFor(() => expect(result.current.data?.size).toBe(2));
    // Still refused: not asked again.
    rerender({ refused: ["kube-system"] });
    await act(() => result.current.refetch());
    expect(asked()).toEqual(["kg-jobs,kg-labs,kube-system", "kg-jobs,kg-labs"]);
    readable.add("kube-system");
    rerender({ refused: [] });
    await waitFor(() => expect(result.current.data?.size).toBe(3));
    expect(asked().at(-1)).toBe("kg-jobs,kg-labs,kube-system");
  });

  it("asks again after another cluster, after Act As, and after a refresh", async () => {
    const { result } = renderHook(() => useNamespacePodMetrics("all"), { wrapper });
    await waitFor(() => expect(result.current.data?.size).toBe(2));
    const lastAsked = async () => {
      await act(() => result.current.refetch());
      return asked().at(-1);
    };
    expect(await lastAsked()).toBe("kg-jobs,kg-labs");

    act(() => { useAppStore.setState({ currentContext: "other" }); });
    act(() => { useAppStore.setState({ currentContext: "test-view-only" }); });
    expect(await lastAsked()).toBe("kg-jobs,kg-labs,kube-system");

    act(() => { useAppStore.setState({ impersonation: { user: "jane", groups: [] } }); });
    act(() => { useAppStore.setState({ impersonation: null }); });
    expect(await lastAsked()).toBe("kg-jobs,kg-labs,kube-system");

    expect(await lastAsked()).toBe("kg-jobs,kg-labs");
    await act(() => refreshEverything(client));
    expect(asked().at(-1)).toBe("kg-jobs,kg-labs,kube-system");
  });

  // With metrics-server down, the viewer's usage request answered 200 with
  // no usage and the namespaces that failed, and the page said nothing.
  it("names the namespaces whose usage couldn't be read", async () => {
    get.mockResolvedValue({ data: [usage("kg-jobs", "web")], meta: { failed: ["kg-labs"] } });
    const { result } = renderHook(() => useNamespacePodMetrics("all"), { wrapper });
    await waitFor(() => expect(result.current.data?.size).toBe(1));
    expect(result.current.data?.failed).toEqual(["kg-labs"]);
  });
});
