// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";

const mocks = vi.hoisted(() => ({ get: vi.fn(), home: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get: mocks.get } }));
vi.mock("../useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind: unknown, scope: { namespace?: string }) => mocks.home(kind, scope) ?? { data: undefined, isLoading: false, error: null, refetch: () => {} },
}));

import type { KindDef } from "../types";
import { useObjectsIn } from "../useObjectsIn";

const pods = { group: "", version: "v1", resource: "pods", kind: "Pod", listable: true, columns: [] } as unknown as KindDef;
const pod = (namespace: string, name: string) => ({ apiVersion: "v1", kind: "Pod", metadata: { namespace, name, uid: `${namespace}/${name}` } });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;

afterEach(() => {
  mocks.get.mockReset();
  mocks.home.mockReset();
});

describe("useObjectsIn", () => {
  it("lists the first namespace live and asks each other one on its own", async () => {
    mocks.home.mockReturnValue({ data: { rows: [{ obj: pod("shop", "web") }] }, isLoading: false, error: null, refetch: () => {} });
    mocks.get.mockImplementation(async (path: string) => ({ data: [pod(new URLSearchParams(path.split("?")[1]).get("namespace")!, "db")], summaries: { "shop-db/db": { tone: "ok" } } }));
    const { result } = renderHook(() => useObjectsIn(pods, ["shop", "shop-db"]), { wrapper });
    expect(mocks.home).toHaveBeenCalledWith(pods, { namespace: "shop" });
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(2));
    expect(mocks.get).toHaveBeenCalledWith("/api/v1/objects/_core/v1/pods?namespace=shop-db", expect.anything());
    expect(result.current.data?.rows[1]).toMatchObject({ obj: { metadata: { name: "db" } }, summary: { tone: "ok" } });
    expect(result.current.failed).toEqual([]);
  });

  it("says which namespaces it couldn't list, and fails only when none could be", async () => {
    mocks.home.mockReturnValue({ data: { rows: [] }, isLoading: false, error: null, refetch: () => {} });
    mocks.get.mockRejectedValue(new ApiError(403, "Forbidden", {}));
    const { result } = renderHook(() => useObjectsIn(pods, ["shop", "secret-ns"]), { wrapper });
    await waitFor(() => expect(result.current.failed).toEqual(["secret-ns"]));
    expect(result.current.forbidden).toEqual(["secret-ns"]);
    expect(result.current.error).toBeNull();
  });

  it("tells a namespace where the user may not list the kind from one that didn't answer", async () => {
    mocks.home.mockReturnValue({ data: { rows: [] }, isLoading: false, error: null, refetch: () => {} });
    mocks.get.mockImplementation((path: string) => Promise.reject(path.includes("namespace=secret-ns") ? new ApiError(403, "Forbidden", {}) : new TypeError("Failed to fetch")));
    const { result } = renderHook(() => useObjectsIn(pods, ["shop", "secret-ns", "far"]), { wrapper });
    // After the one retry kubeRetry allows a failure that isn't the user's.
    await waitFor(() => expect(result.current.failed).toEqual(["secret-ns", "far"]), { timeout: 3000 });
    expect(result.current.forbidden).toEqual(["secret-ns"]);
  });

  it("lists nothing without a namespace, rather than every one", () => {
    const { result } = renderHook(() => useObjectsIn(pods, []), { wrapper });
    expect(mocks.home).toHaveBeenCalledWith(undefined, { namespace: undefined });
    expect(result.current).toMatchObject({ data: undefined, isLoading: false, error: null });
  });
});
