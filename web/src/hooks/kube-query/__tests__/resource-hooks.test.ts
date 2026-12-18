// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mocks

const mockGet = vi.fn();

const { FakeApiError } = vi.hoisted(() => ({
  FakeApiError: class FakeApiError extends Error {
    constructor(public status: number) {
      super(`HTTP ${status}`);
    }
  },
}));

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  apiClient: { get: (...args: unknown[]) => mockGet(...args) },
  ApiError: FakeApiError,
  P: (s: string | undefined | null) => encodeURIComponent(s ?? ""),
}));

// Each namespace's request as it would go alone: lib/per-namespace's tests cover sending them as one.
vi.mock("@/lib/per-namespace", () => ({
  getInNamespace: (pathFor: (ns: string) => string, ns: string, opts?: unknown) => mockGet(pathFor(ns), opts),
}));

vi.mock("@/lib/kube-objects", () => ({
  slimKubeList: <T,>(list: T[]): T[] => list,
}));

const storeState = {
  currentContext: "dev",
  allowedNamespacesByContext: {} as Record<string, string[]>,
};

vi.mock("@/stores/appStore", () => ({
  useAppStore: (selector: (s: typeof storeState) => unknown) => selector(storeState),
}));

vi.mock("../polling", async (orig) => ({
  ...(await orig<object>()),
  kubeRetry: () => false,
  useWatchAwareInterval: (_k: string, _ns: string, base: number) => base,
}));

import {
  useAPIGroups,
  useClusterInfo,
  useContexts,
  useDeployments,
  useEvents,
  useNamespaces,
  useNodes,
  usePods,
  usePodsReader,
  useResourceEvents,
  useServices,
  useStatefulSets,
} from "../resource-hooks";

// Helpers

function createWrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGet.mockResolvedValue({ data: [] });
  storeState.allowedNamespacesByContext = {};
});

// The Checks card listed the namespace's pods again, beside the Pods card's list of them.
describe("usePodsReader", () => {
  it("reads the namespace's pods from usePods' list while it is fresh, and asks once otherwise", async () => {
    mockGet.mockResolvedValue({ data: [{ metadata: { name: "web-1" } }] });
    const wrapper = createWrapper();
    const { result } = renderHook(() => ({ list: usePods("shop"), read: usePodsReader("shop") }), { wrapper });
    await waitFor(() => expect(result.current.list.data).toHaveLength(1));
    expect(mockGet).toHaveBeenCalledTimes(1);
    await expect(result.current.read()).resolves.toEqual([{ metadata: { name: "web-1" } }]);
    expect(mockGet).toHaveBeenCalledTimes(1);
    const other = renderHook(() => usePodsReader("ci"), { wrapper: createWrapper() });
    await other.result.current();
    expect(mockGet).toHaveBeenLastCalledWith("/api/v1/namespaces/ci/pods", expect.anything());
  });
});

// The Checks card's pods step waited for the connection to come back, and Run the checks again with it.
describe("usePodsReader while KubeGlass doesn't answer", () => {
  afterEach(() => onlineManager.setOnline(true));

  it("asks at once, failing as the request does, instead of waiting", async () => {
    onlineManager.setOnline(false);
    mockGet.mockRejectedValue(new FakeApiError(503));
    const { result } = renderHook(() => usePodsReader("shop"), { wrapper: createWrapper() });
    await expect(result.current()).rejects.toThrow("HTTP 503");
    expect(mockGet).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods", expect.anything());
  });

  // The page's Pods card lists the same pods; its fetch waits for the connection, and joining it waited too.
  const settled = (p: Promise<unknown>) =>
    Promise.race([p.then(() => "resolved", (e: Error) => e.message), new Promise((r) => setTimeout(() => r("still waiting"), 500))]);

  it("asks by itself when the Pods card's list, asked offline, waits for the connection", async () => {
    onlineManager.setOnline(false);
    mockGet.mockRejectedValue(new FakeApiError(503));
    const { result } = renderHook(() => ({ list: usePods("shop"), read: usePodsReader("shop") }), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.list.fetchStatus).toBe("paused"));
    await expect(settled(result.current.read())).resolves.toBe("HTTP 503");
  });

  it("asks by itself when the Pods card's list went stale and its next poll waits for the connection", async () => {
    mockGet.mockResolvedValue({ data: [{ metadata: { name: "web-1" } }] });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const { result } = renderHook(() => ({ list: usePods("shop"), read: usePodsReader("shop") }), { wrapper });
    await waitFor(() => expect(result.current.list.data).toHaveLength(1));
    onlineManager.setOnline(false);
    mockGet.mockRejectedValue(new FakeApiError(503));
    const query = qc.getQueryCache().findAll({ queryKey: ["pods"] })[0]!;
    // As the Pods card's next poll does while offline.
    void query.fetch().catch(() => {});
    expect(query.state.fetchStatus).toBe("paused");
    query.setState({ dataUpdatedAt: 0 });
    await expect(settled(result.current.read())).resolves.toBe("HTTP 503");
  });
});

describe("allowed namespaces", () => {
  it("returns the allowed list as namespaces without calling the API", async () => {
    storeState.allowedNamespacesByContext = { dev: ["team-a", "team-b"] };
    const { result } = renderHook(() => useNamespaces(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((n) => n.metadata.name)).toEqual(["team-a", "team-b"]);
    expect(mockGet).not.toHaveBeenCalled();
  });

  // A limited user's every page asked GET /api/v1/namespaces again, and got 403 each time.
  it("asks a refused namespace list once, not again as each page mounts it", async () => {
    mockGet.mockRejectedValue(new FakeApiError(403));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const first = renderHook(() => useNamespaces(), { wrapper });
    await waitFor(() => expect(first.result.current.isError).toBe(true));
    first.unmount();
    // The next page mounts it again.
    const second = renderHook(() => useNamespaces(), { wrapper });
    await new Promise((r) => setTimeout(r, 20));
    expect(second.result.current.isError).toBe(true);
    expect(mockGet).toHaveBeenCalledTimes(1);
    // Try again still asks.
    await second.result.current.refetch();
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("lists all-namespace resources one namespace at a time and merges them", async () => {
    storeState.allowedNamespacesByContext = { dev: ["team-a", "team-b"] };
    mockGet.mockImplementation((path: string) =>
      Promise.resolve({ data: [{ metadata: { name: `pod-in-${path.split("/")[4]}` } }] }),
    );
    const { result } = renderHook(() => usePods("all"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/namespaces/team-a/pods", expect.anything());
    expect(mockGet).toHaveBeenCalledWith("/api/v1/namespaces/team-b/pods", expect.anything());
    expect(mockGet).not.toHaveBeenCalledWith("/api/v1/pods", expect.anything());
    expect(result.current.data?.map((p) => p.metadata.name)).toEqual(["pod-in-team-a", "pod-in-team-b"]);
  });

  it("skips namespaces that fail as long as one succeeds", async () => {
    storeState.allowedNamespacesByContext = { dev: ["ok", "denied"] };
    mockGet.mockImplementation((path: string) =>
      path.includes("/denied/")
        ? Promise.reject(new Error("forbidden"))
        : Promise.resolve({ data: [{ metadata: { name: "cm" } }] }),
    );
    const { result } = renderHook(() => useStatefulSets(""), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toHaveLength(1);
  });

  it("fails when every namespace fails", async () => {
    storeState.allowedNamespacesByContext = { dev: ["a", "b"] };
    mockGet.mockRejectedValue(new Error("forbidden"));
    const { result } = renderHook(() => useStatefulSets(""), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toBe("forbidden");
  });

  it("ignores the allowed list for other clusters and for a single namespace", async () => {
    storeState.allowedNamespacesByContext = { prod: ["team-a"] };
    const { result } = renderHook(() => usePods(""), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/pods", expect.anything());

    storeState.allowedNamespacesByContext = { dev: ["team-a"] };
    const single = renderHook(() => usePods("team-z"), { wrapper: createWrapper() });
    await waitFor(() => expect(single.result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/namespaces/team-z/pods", expect.anything());
  });
});

// Typed hooks - namespace scoping
describe("useNamespaces", () => {
  it("fetches namespaces", async () => {
    mockGet.mockResolvedValue({ data: [{ metadata: { name: "default" } }] });
    const { result } = renderHook(() => useNamespaces(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toHaveLength(1);
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/namespaces",
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("respects enabled=false", () => {
    const { result } = renderHook(() => useNamespaces({ enabled: false }), { wrapper: createWrapper() });
    expect(result.current.fetchStatus).toBe("idle");
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe("usePods - namespace scoping", () => {
  it("fetches all pods when namespace is undefined", async () => {
    const { result } = renderHook(() => usePods(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/pods", expect.anything());
  });

  it("fetches all pods when namespace is 'all'", async () => {
    const { result } = renderHook(() => usePods("all"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/pods", expect.anything());
  });

  it("fetches namespace-scoped pods", async () => {
    const { result } = renderHook(() => usePods("kube-system"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/namespaces/kube-system/pods",
      expect.anything(),
    );
  });

  it("defaults to empty array when data is null", async () => {
    mockGet.mockResolvedValue({ data: null });
    const { result } = renderHook(() => usePods(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });
});

describe("useDeployments", () => {
  it("scopes to namespace", async () => {
    const { result } = renderHook(() => useDeployments("prod"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/namespaces/prod/deployments",
      expect.anything(),
    );
  });
});

describe("useServices", () => {
  it("scopes to namespace", async () => {
    const { result } = renderHook(() => useServices("default"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/namespaces/default/services",
      expect.anything(),
    );
  });
});

describe("useNodes", () => {
  it("fetches nodes (cluster-scoped)", async () => {
    const { result } = renderHook(() => useNodes(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/nodes", expect.anything());
  });

  it("respects enabled=false", () => {
    const { result } = renderHook(() => useNodes({ enabled: false }), { wrapper: createWrapper() });
    expect(result.current.fetchStatus).toBe("idle");
  });
});

describe("useEvents", () => {
  it("fetches cluster-wide events", async () => {
    const { result } = renderHook(() => useEvents(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/events", expect.anything());
  });

  it("scopes to namespace", async () => {
    const { result } = renderHook(() => useEvents("staging"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/events?namespace=staging", expect.anything());
  });
});

describe("useResourceEvents", () => {
  it("asks the server for one resource's events", async () => {
    const { result } = renderHook(() => useResourceEvents("shop", "Pod", "web-1"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/events?involvedName=web-1&namespace=shop&involvedKind=Pod",
      expect.anything(),
    );
  });

  // A pod made again under its name showed the old one's ErrImagePull for an hour.
  it("asks for this object's events only, by its UID", async () => {
    const { result } = renderHook(() => useResourceEvents("shop", "Pod", "db-0", { uid: "uid-new" }), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/events?involvedName=db-0&namespace=shop&involvedKind=Pod&involvedUID=uid-new",
      expect.anything(),
    );
  });
});

// Factory-generated hooks
describe("factory-generated hooks", () => {
  it("useStatefulSets scopes to namespace", async () => {
    const { result } = renderHook(() => useStatefulSets("dev"), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/namespaces/dev/statefulsets",
      expect.anything(),
    );
  });

});

// Context hooks
describe("useContexts", () => {
  it("fetches contexts", async () => {
    mockGet.mockResolvedValue({ data: [{ name: "prod", cluster: "prod" }] });
    const { result } = renderHook(() => useContexts(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/contexts", expect.anything());
  });
});

// Cluster Info
describe("useClusterInfo", () => {
  it("fetches cluster info", async () => {
    mockGet.mockResolvedValue({ data: { provider: "eks", version: "1.28" } });
    const { result } = renderHook(() => useClusterInfo(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.provider).toBe("eks");
  });

  it("throws when data is null", async () => {
    mockGet.mockResolvedValue({ data: null });
    const { result } = renderHook(() => useClusterInfo(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toContain("No cluster info data");
  });
});

describe("useAPIGroups", () => {
  it("fetches API groups", async () => {
    const { result } = renderHook(() => useAPIGroups(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith("/api/v1/resources/groups", expect.anything());
  });
});

// Switching the namespace on Applications showed shop's apps under billing
// until billing's lists came; useObjects already started them empty.
describe("while another namespace's list loads", () => {
  it("shows nothing of the last namespace, and is loading", async () => {
    let answer: (v: unknown) => void = () => {};
    mockGet.mockImplementation((path: string) => (path.includes("/namespaces/shop/")
      ? Promise.resolve({ data: [{ metadata: { name: "shop-pod", namespace: "shop" } }] })
      : new Promise((r) => { answer = r; })));
    const { result, rerender } = renderHook(({ ns }) => usePods(ns), { wrapper: createWrapper(), initialProps: { ns: "shop" } });
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    rerender({ ns: "billing" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
    answer({ data: [{ metadata: { name: "billing-pod", namespace: "billing" } }] });
    await waitFor(() => expect(result.current.data?.[0]?.metadata.name).toBe("billing-pod"));
  });

  it("keeps the same namespaces' events while other filters load", async () => {
    let answer: (v: unknown) => void = () => {};
    mockGet.mockImplementation((path: string) => (path.includes("type=Warning")
      ? new Promise((r) => { answer = r; })
      : Promise.resolve({ data: [{ reason: "Pulled", lastSeen: "2026-10-11T00:00:00Z" }] })));
    const initialProps: { filters: Record<string, string> } = { filters: { reason: "Pulled" } };
    const { result, rerender } = renderHook(({ filters }) => useEvents("shop", { filters }), { wrapper: createWrapper(), initialProps });
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    rerender({ filters: { type: "Warning" } });
    expect(result.current.data).toHaveLength(1);
    answer({ data: [] });
    await waitFor(() => expect(result.current.data).toEqual([]));
  });
});
