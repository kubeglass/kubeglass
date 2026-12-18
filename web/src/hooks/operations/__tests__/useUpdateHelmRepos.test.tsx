// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// A repository that can't be reached is in the answer (200, an error per
// repository), not a failed request: only the page's onSuccess said so,
// which doesn't run once the page has gone.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { post, toast } = vi.hoisted(() => ({ post: vi.fn(), toast: { error: vi.fn(), apiError: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { appMutationCache } from "@/lib/mutation-errors";

import { useUpdateHelmRepos } from "../useHelmCharts";

const UNREACHABLE = '"bitnami" can\'t be reached or has no valid index: 503 Service Unavailable';

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient({ mutationCache: appMutationCache(), defaultOptions: { mutations: { retry: false } } }) }, children);
}

describe("useUpdateHelmRepos", () => {
  beforeEach(() => {
    post.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
  });

  it("says which repositories weren't updated, once, also after its page has gone", async () => {
    let answer: (v: unknown) => void = () => {};
    post.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { result, unmount } = renderHook(() => useUpdateHelmRepos(), { wrapper });
    act(() => result.current.mutate());
    await act(async () => { await Promise.resolve(); });
    unmount();
    await act(async () => {
      answer({ data: [{ name: "bitnami", error: UNREACHABLE }, { name: "podinfo", updated: "2026-10-17T10:00:00Z" }] });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(UNREACHABLE);
    expect(toast.apiError).not.toHaveBeenCalled();
  });

  it("says nothing of its own when every repository was updated", async () => {
    post.mockResolvedValue({ data: [{ name: "podinfo", updated: "2026-10-17T10:00:00Z" }] });
    const { result } = renderHook(() => useUpdateHelmRepos(), { wrapper });
    await act(() => result.current.mutateAsync());
    expect(toast.error).not.toHaveBeenCalled();
  });
});
