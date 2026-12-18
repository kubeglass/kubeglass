// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { KubeAction } from "@/types";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  apiClient: { post, get: vi.fn() },
  isDemoMode: () => false,
}));

import { useAppStore } from "@/stores/appStore";

import { askPermission, usePermissions } from "../usePermissions";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** What the server answers each check: allowed unless refuse names its subresource or verb. */
function answering(refuse: Record<string, Partial<{ reason: string; requiredBinding: string }>>) {
  post.mockReset();
  post.mockImplementation((_url: string, body: { checks: { verb: string; subresource?: string }[] }) => Promise.resolve({
    data: { user: "u", results: body.checks.map((c) => {
      const no = refuse[c.subresource ?? c.verb];
      return { ...c, allowed: !no, ...no };
    }) },
  }));
}

describe("usePermissions", () => {
  it("keeps checks apart that differ only by subresource", async () => {
    // Both are "create pods"; only the subresource differs.
    post.mockResolvedValue({
      data: {
        user: "u",
        results: [
          { verb: "create", resource: "pods", subresource: "exec", namespace: "prod", allowed: true },
          { verb: "create", resource: "pods", subresource: "portforward", namespace: "prod", allowed: false, reason: "no" },
        ],
      },
    });

    const { result } = renderHook(() => usePermissions(["pod:exec", "pod:portforward"], { namespace: "prod" }), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.can("pod:exec")).toBe(true);
    expect(result.current.can("pod:portforward")).toBe(false);
  });

  it("leaves out actions it has no check for, so the batch still succeeds", async () => {
    post.mockReset();
    post.mockResolvedValue({
      data: { user: "u", results: [{ verb: "delete", resource: "pods", group: "", namespace: "prod", allowed: false }] },
    });
    // Detail pages build actions like this from the URL kind.
    const unknown = "horizontalpodautoscaler:delete" as KubeAction;

    const { result } = renderHook(() => usePermissions([unknown, "pod:delete"], { namespace: "prod" }), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    const sent = post.mock.calls[0]?.[1] as { checks: { resource: string }[] };
    expect(sent.checks.map((c) => c.resource)).toEqual(["pods"]);
    expect(result.current.can(unknown)).toBe(true);
    expect(result.current.can("pod:delete")).toBe(false);
  });

  it("does not call the API when no action has a check", () => {
    post.mockReset();
    const unknown = "horizontalpodautoscaler:delete" as KubeAction;

    const { result } = renderHook(() => usePermissions([unknown]), { wrapper });

    expect(post).not.toHaveBeenCalled();
    expect(result.current.can(unknown)).toBe(true);
  });

  it("resolves long kind names to their short action", async () => {
    post.mockReset();
    post.mockResolvedValue({
      data: {
        user: "u",
        results: [{ verb: "delete", resource: "persistentvolumeclaims", group: "", namespace: "prod", allowed: false }],
      },
    });
    const action = "persistentvolumeclaim:delete" as KubeAction;

    const { result } = renderHook(() => usePermissions([action], { namespace: "prod" }), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.can(action)).toBe(false);
    expect(result.current.tooltip(action)).toContain("Permission denied: delete PVCs");
  });

  it("asks the cluster it is given, such as a dock tab's own", async () => {
    post.mockReset();
    post.mockResolvedValue({
      data: { user: "u", results: [{ verb: "patch", resource: "pods", subresource: "ephemeralcontainers", group: "", namespace: "shop", name: "web-1", allowed: false }] },
    });

    const { result } = renderHook(() => usePermissions(["pod:debug"], { namespace: "shop", name: "web-1", cluster: "lab" }), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(post).toHaveBeenCalledWith("/api/v1/authz/can-i", expect.anything(), expect.objectContaining({ cluster: "lab" }));
    expect(result.current.can("pod:debug")).toBe(false);
  });

  it("pairs each action with its own check, in any order", async () => {
    answering({ portforward: {} });
    // Not in sorted order: sorting them for the cache must not pair one with another's check.
    const { result } = renderHook(() => usePermissions(["pod:portforward", "pod:exec", "pod:delete"], { namespace: "prod" }), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.can("pod:portforward")).toBe(false);
    expect(result.current.can("pod:exec")).toBe(true);
    expect(result.current.can("pod:delete")).toBe(true);
  });
});

describe("askPermission", () => {
  it("answers as the gate does, with its reason, from the gate's own cached answer", async () => {
    answering({ exec: { requiredBinding: "Ask for create on pods/exec in shop." } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const gate = renderHook(() => usePermissions(["pod:exec"], { namespace: "shop" }), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(gate.result.current.loading).toBe(false));
    expect(await askPermission(client, "pod:exec", { namespace: "shop" })).toEqual({
      allowed: false,
      title: "You don't have permission to open a shell in pods",
      reason: "Ask for create on pods/exec in shop.",
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(await askPermission(client, "pod:logs", { namespace: "shop" })).toEqual({ allowed: true });
  });

  it("says a cluster marked read-only is, without asking the server", async () => {
    post.mockReset();
    useAppStore.setState({ currentContext: "prod", clusterMarks: { prod: { readOnly: true } } } as never);
    try {
      const answer = await askPermission(new QueryClient(), "pod:portforward", { namespace: "shop" });
      expect(answer).toEqual({ allowed: false, title: "You marked this cluster read-only, so changes are turned off." });
      expect(post).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({ clusterMarks: {} } as never);
    }
  });

  it("lets the action go when the answer is slow to come, as the gate shows it meanwhile", async () => {
    post.mockReset();
    post.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const answer = askPermission(new QueryClient(), "pod:exec", { namespace: "shop" });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await answer).toEqual({ allowed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the action go when the server couldn't check, as the gate does", async () => {
    post.mockReset();
    post.mockResolvedValue({ data: { user: "u", results: [{ verb: "create", resource: "pods", subresource: "exec", namespace: "shop", allowed: false, evaluationError: "timeout" }] } });
    expect(await askPermission(new QueryClient({ defaultOptions: { queries: { retry: false } } }), "pod:exec", { namespace: "shop" })).toEqual({ allowed: true });
  });
});
