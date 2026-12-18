// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get }, isDemoMode: () => false }));

import { checkConnectionSoon, coversPage, downInterval, useClusterAnswered, useClusterDataShown, useConnectionMonitor, useHealthCheck, usePageShowsData, useServerReach } from "@/hooks/cluster/useHealthCheck";
import { ApiError } from "@/lib/api";
import { useClusterSetup } from "@/lib/cluster-setup";
import { useAppStore } from "@/stores/appStore";

/** The cluster answers or not; the server always does. */
let clusterUp = true;

function wrapperWith(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  clusterUp = true;
  get.mockReset();
  get.mockImplementation((url: string) => {
    if (url === "/healthz") return Promise.resolve({ status: "ok" });
    // The server answers 200 either way.
    return Promise.resolve({ data: { reachable: clusterUp } });
  });
  useClusterSetup.setState({ checked: true, serverAnswered: false, clusterAnswered: undefined });
  useAppStore.setState({ currentContext: "colima", backendHealthy: true });
});

describe("a page's data and the first check", () => {
  it("lets a page whose data arrived show while the cluster's first check is slow", async () => {
    get.mockImplementation((url: string) => {
      if (url === "/healthz") return Promise.resolve({ status: "ok" });
      return new Promise(() => {});
    });
    useClusterSetup.setState({ dataShown: undefined });
    // A page open for less than CONNECT_WAIT_MS: the test worker's own clock had
    // passed it on a loaded machine, and the page said the server didn't answer.
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    onTestFinished(() => now.mockRestore());
    const { result, rerender } = renderHook(({ loaded }) => {
      const { reach } = useServerReach();
      usePageShowsData(loaded);
      return { reach, covered: coversPage(reach, useClusterAnswered(), useClusterDataShown()) };
    }, { wrapper: wrapperWith(new QueryClient()), initialProps: { loaded: false } });
    expect(result.current).toEqual({ reach: "connecting", covered: true });
    rerender({ loaded: true });
    expect(result.current).toEqual({ reach: "connecting", covered: false });
    // The cluster switches while the page still shows the last one's: that isn't the new one's.
    act(() => { useAppStore.setState({ currentContext: "prod" }); });
    expect(result.current.covered).toBe(true);
    rerender({ loaded: false });
    rerender({ loaded: true });
    expect(result.current.covered).toBe(false);
  });
});

describe("useHealthCheck", () => {
  it("checks a failure again before calling a connection that answered down", async () => {
    const client = new QueryClient();
    const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(client) });
    await waitFor(() => expect(result.current.data).toEqual({ healthy: true }));

    clusterUp = false;
    // One failure: still healthy, checked again soon.
    expect((await act(() => result.current.refetch())).data).toEqual({ healthy: true, rechecking: true });
    expect((await act(() => result.current.refetch())).data).toMatchObject({ healthy: false, reason: "cluster" });
  });

  it("says at once when a cluster that never answered doesn't", async () => {
    clusterUp = false;
    const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
    await waitFor(() => expect(result.current.data).toMatchObject({ healthy: false, reason: "cluster" }));
  });

  it("asks whether the cluster answers, which a user limited to a namespace may, not for a list", async () => {
    const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
    await waitFor(() => expect(result.current.data).toEqual({ healthy: true }));
    expect(get.mock.calls.map((c) => c[0])).toEqual(["/healthz", "/api/v1/cluster/reach"]);
  });

  // A cluster refusing its credentials answers, so it is connected, with why.
  it("keeps why a cluster that answered refused, staying connected", async () => {
    const why = { reason: "clientCertificateExpired", date: "2025-01-01T00:00:00Z" };
    get.mockImplementation((url: string) => Promise.resolve(url === "/healthz" ? { status: "ok" } : { data: { reachable: true, why } }));
    const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
    await waitFor(() => expect(result.current.data).toEqual({ healthy: true, why }));
  });

  // Safari 16.4 to 17.3 and Chrome 111 to 115 have no AbortSignal.any:
  // the probe threw there, and the app said "Lost connection" to a server that answered.
  describe("in a browser without AbortSignal.any", () => {
    const any = AbortSignal.any;
    beforeEach(() => {
      (AbortSignal as { any?: unknown }).any = undefined;
      return () => {
        (AbortSignal as { any?: unknown }).any = any;
        vi.restoreAllMocks();
      };
    });

    it("asks the server and the cluster", async () => {
      const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
      await waitFor(() => expect(result.current.data).toEqual({ healthy: true }));
      expect(get.mock.calls.map((c) => c[0])).toEqual(["/healthz", "/api/v1/cluster/reach"]);
    });

    it("says the cluster doesn't answer when its probe times out", async () => {
      const timeout = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
      get.mockImplementation((url: string, { signal }: { signal: AbortSignal }) => {
        if (url === "/healthz") return Promise.resolve({ status: "ok" });
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
      });
      const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      act(() => timeout.abort(new DOMException("timed out", "TimeoutError")));
      await waitFor(() => expect(result.current.data).toMatchObject({ healthy: false, reason: "cluster" }));
    });
  });

  it("still reads an older server's 502 as the cluster not answering", async () => {
    get.mockImplementation((url: string) => (url === "/healthz"
      ? Promise.resolve({ status: "ok" })
      : Promise.reject(new ApiError(502, "Bad Gateway", { error: "api_unreachable", message: "Kubernetes API server is unreachable" }))));
    const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
    await waitFor(() => expect(result.current.data).toMatchObject({ healthy: false, reason: "cluster", statusCode: 502 }));
  });

  it("checks a cluster that keeps not answering less and less often", async () => {
    clusterUp = false;
    const { result } = renderHook(() => useHealthCheck(), { wrapper: wrapperWith(new QueryClient()) });
    await waitFor(() => expect(result.current.data).toMatchObject({ failures: 1 }));
    expect((await act(() => result.current.refetch())).data).toMatchObject({ failures: 2 });
    expect((await act(() => result.current.refetch())).data).toMatchObject({ failures: 3 });
    expect([1, 2, 3, 6, 9].map((failures) => downInterval({ reason: "cluster", failures }))).toEqual([3_000, 6_000, 12_000, 60_000, 60_000]);
    // The KubeGlass server itself is checked every few seconds.
    expect(downInterval({ reason: "network", failures: 5 })).toBe(3_000);
  });
});

describe("useConnectionMonitor", () => {
  // Five components read the check; before, each refreshed every query and
  // toasted on its own when the connection came back.
  it("refreshes the data once when the connection comes back, however many read the check", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    clusterUp = false;
    const { result } = renderHook(() => {
      useConnectionMonitor();
      useHealthCheck();
      useHealthCheck();
      return useHealthCheck();
    }, { wrapper: wrapperWith(client) });
    await waitFor(() => expect(useAppStore.getState().backendHealthy).toBe(false));
    expect(useClusterSetup.getState().clusterAnswered).toBeUndefined();

    clusterUp = true;
    await act(() => result.current.refetch());
    await waitFor(() => expect(useAppStore.getState().backendHealthy).toBe(true));
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(useClusterSetup.getState().clusterAnswered).toBe("colima");
  });

  it("checks at once when a socket asks", async () => {
    const client = new QueryClient();
    renderHook(() => useConnectionMonitor(), { wrapper: wrapperWith(client) });
    await waitFor(() => expect(get).toHaveBeenCalledWith("/healthz", expect.anything()));
    const before = get.mock.calls.filter(([url]) => url === "/healthz").length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2100));
      checkConnectionSoon();
    });
    await waitFor(() => expect(get.mock.calls.filter(([url]) => url === "/healthz").length).toBe(before + 1));
  });
});
