// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { retryUpTo } from "@/hooks/kube-query/polling";
import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get, post } }));

import {
  useGitOpsAppEvents, useGitOpsApplications, useGitOpsAppTree, useGitOpsManagedClusters, useGitOpsRefreshApp, useGitOpsRollback, useGitOpsSources,
  useGitOpsSync, useGitOpsSyncHistory, useGitOpsTerminateSync, useGitOpsTopology,
} from "../useGitOpsProviders";

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

// A Flux Kustomization and HelmRelease often share a name, so every request
// about one says which kind it is, and which installation.
const helmRelease = { namespace: "flux-system", name: "podinfo", instance: "flux/flux-system", kind: "HelmRelease" };
const params = { instance: "flux/flux-system", kind: "HelmRelease" };

beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: [] });
  post.mockReset().mockResolvedValue({ data: {} });
});

describe("GitOps per-application requests", () => {
  it("ask for the resources, events and history of the application's kind and instance", async () => {
    renderHook(() => useGitOpsAppTree(helmRelease), { wrapper });
    renderHook(() => useGitOpsAppEvents(helmRelease), { wrapper });
    renderHook(() => useGitOpsSyncHistory(helmRelease), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(get).toHaveBeenCalledWith("/api/v1/gitops/providers/apps/flux-system/podinfo/events", expect.objectContaining({ params }));
    expect(get).toHaveBeenCalledWith("/api/v1/gitops/providers/apps/flux-system/podinfo/tree", expect.objectContaining({ params }));
    expect(get).toHaveBeenCalledWith("/api/v1/gitops/providers/apps/flux-system/podinfo/history", expect.objectContaining({ params }));
  });

  it("keep two applications of one name apart in the cache", async () => {
    const client = new QueryClient();
    const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    renderHook(() => useGitOpsAppTree(helmRelease), { wrapper: own });
    renderHook(() => useGitOpsAppTree({ ...helmRelease, kind: "Kustomization" }), { wrapper: own });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it("sync and refresh the application of the kind asked", async () => {
    const sync = renderHook(() => useGitOpsSync(), { wrapper });
    const refresh = renderHook(() => useGitOpsRefreshApp(), { wrapper });
    await act(() => sync.result.current.mutateAsync(helmRelease));
    await act(() => refresh.result.current.mutateAsync(helmRelease));
    expect(post).toHaveBeenCalledWith("/api/v1/gitops/providers/apps/flux-system/podinfo/sync", {}, { params });
    expect(post).toHaveBeenCalledWith("/api/v1/gitops/providers/apps/flux-system/podinfo/refresh", undefined, { params });
  });

  // The page's actions toast their own error ("Couldn't sync apps: …"):
  // main.tsx's MutationCache adds "Unexpected error: …" for a mutation that
  // doesn't say it does, which made each refusal two toasts.
  const actions: [string, () => { mutateAsync: (vars: never) => Promise<unknown> }, object][] = [
    ["sync", () => useGitOpsSync(), helmRelease],
    ["refresh", () => useGitOpsRefreshApp(), helmRelease],
    ["stop a sync", () => useGitOpsTerminateSync(), helmRelease],
    ["roll back", () => useGitOpsRollback(), { ...helmRelease, revision: 3 }],
  ];
  it.each(actions)("%s leaves a refusal's toast to the page", async (_name, hook, vars) => {
    post.mockRejectedValue(new ApiError(409, "Conflict", { error: "conflict", message: "Kustomization flux-system/apps is suspended, so Flux won't reconcile it." }));
    const unexpected = vi.fn();
    const client = new QueryClient({
      mutationCache: new MutationCache({ onError: (_e, _v, _c, mutation) => { if (!mutation.meta?.handlesOwnErrors) unexpected(); } }),
    });
    const { result } = renderHook(hook, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    await act(async () => {
      await result.current.mutateAsync(vars as never).catch(() => {});
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(unexpected).not.toHaveBeenCalled();
  });
});

describe("GitOps lists", () => {
  // As main.tsx sets them, without the wait between tries.
  const appClient = () => new QueryClient({ defaultOptions: { queries: { retry: retryUpTo(2), retryDelay: 0 } } });
  const lists = [
    ["applications", useGitOpsApplications, 30_000],
    ["managed clusters", useGitOpsManagedClusters, 60_000],
    ["topology", useGitOpsTopology, 60_000],
    ["sources", useGitOpsSources, undefined],
  ] as const;

  /** The list's query after it failed with error: how often it asked, and its refresh interval now. */
  async function failWith(hook: () => unknown, error: Error) {
    get.mockReset().mockRejectedValue(error);
    const client = appClient();
    renderHook(hook, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    const query = () => client.getQueryCache().getAll()[0]!;
    await waitFor(() => expect(query().state.status).toBe("error"));
    // The hook's own options, which its observer holds.
    const interval = query().observers[0]!.options.refetchInterval;
    return { asked: get.mock.calls.length, interval: typeof interval === "function" ? interval(query()) : interval };
  }

  // A user the API server refuses saw skeletons while each list asked
  // three times, and again at each refresh.
  it.each(lists)("%s asks once when refused, and stops refreshing", async (_name, hook) => {
    const { asked, interval } = await failWith(() => hook(), new ApiError(403, "Forbidden", { error: "forbidden", message: "You may not list the applications of any GitOps installation here (argocd/argocd)." }));
    expect(asked).toBe(1);
    expect(interval ?? false).toBe(false);
  });

  it.each(lists)("%s tries again once when the server fails, and keeps refreshing", async (_name, hook, every) => {
    const { asked, interval } = await failWith(() => hook(), new ApiError(502, "Bad Gateway", { error: "api_unavailable", message: "The Kubernetes API server didn't list the applications of any GitOps installation." }));
    expect(asked).toBe(2);
    expect(interval ?? false).toBe(every ?? false);
  });
});
