// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { PermissionCheck } from "@/types";

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { post: mocks.post } }));

import { askOrder, labelBinding, labelState, mayChangeProjects, useLabelAccess } from "../useLabelAccess";

const wrapIn = (client: QueryClient) => function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};
const fresh = () => wrapIn(new QueryClient({ defaultOptions: { queries: { retry: false } } }));

/** The checks each can-i request asked. */
const asked = () => mocks.post.mock.calls.map(([, body]) => (body as { checks: PermissionCheck[] }).checks);

/** Answers can-i as RBAC would: patch on namespaces in patchIn, create and cluster-wide as given; unchecked ones the server couldn't run. */
const rbac = (opts: { create?: boolean; patchAll?: boolean; patchIn?: string[]; unchecked?: string[] }) => mocks.post.mockImplementation(async (_path: string, body: { checks: PermissionCheck[] }) => ({
  data: {
    user: "u",
    results: body.checks.map((c) => {
      if (c.namespace && opts.unchecked?.includes(c.namespace)) return { ...c, allowed: false, evaluationError: "context canceled" };
      const allowed = c.verb === "create" ? !!opts.create : c.namespace ? !!opts.patchIn?.includes(c.namespace) : !!opts.patchAll;
      return { ...c, allowed, ...(allowed ? {} : { requiredBinding: c.namespace ? `patch in ${c.namespace}` : "patch at cluster scope" }) };
    }),
  },
}));

beforeEach(() => {
  mocks.post.mockReset();
  useAppStore.setState({ currentContext: "dev", clusterMarks: {} });
});

describe("useLabelAccess", () => {
  it("asks no namespace on its own when the user may label every one", async () => {
    rbac({ patchAll: true });
    const { result } = renderHook(() => useLabelAccess(["a", "b"]), { wrapper: fresh() });
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(labelState(result.current, "b")).toBe("yes");
    expect(mayChangeProjects(result.current, 2)).toBe(true);
    expect(asked()).toHaveLength(1);
  });

  it("asks about each namespace in itself, as the API server sees it, and keeps each answer", async () => {
    rbac({ patchIn: ["a"] });
    const { result } = renderHook(() => useLabelAccess(["a", "b"]), { wrapper: fresh() });
    await waitFor(() => expect(labelState(result.current, "b")).toBe("no"));
    expect(asked()[1]).toEqual([
      { verb: "patch", resource: "namespaces", group: "", namespace: "a", name: "a" },
      { verb: "patch", resource: "namespaces", group: "", namespace: "b", name: "b" },
    ]);
    expect(labelState(result.current, "a")).toBe("yes");
    expect(labelBinding(result.current, "b")).toBe("patch in b");
    expect(result.current.clusterBinding).toBe("patch at cluster scope");
    expect(mayChangeProjects(result.current, 2)).toBe(true);
  });

  it("asks only about namespaces it hasn't asked about, and keeps the answers it has while the namespaces change", async () => {
    rbac({ patchIn: ["a"] });
    const { result, rerender } = renderHook(({ names }) => useLabelAccess(names), { wrapper: fresh(), initialProps: { names: ["a", "b"] } });
    await waitFor(() => expect(labelState(result.current, "b")).toBe("no"));
    rerender({ names: ["a", "b", "c"] });
    // a and b known meanwhile, c on its way.
    expect(labelState(result.current, "a")).toBe("yes");
    expect(labelState(result.current, "c")).toBe("pending");
    await waitFor(() => expect(labelState(result.current, "c")).toBe("no"));
    expect(asked().at(-1)).toEqual([{ verb: "patch", resource: "namespaces", group: "", namespace: "c", name: "c" }]);
    rerender({ names: ["a"] });
    expect(labelState(result.current, "a")).toBe("yes");
  });

  it("asks in batches the server takes, all asked in the same moment together", async () => {
    rbac({});
    const many = Array.from({ length: 100 }, (_, i) => `ns-${i}`);
    const { result } = renderHook(() => useLabelAccess(many), { wrapper: fresh() });
    await waitFor(() => expect(labelState(result.current, "ns-99")).toBe("no"));
    expect(asked().map((c) => c.length)).toEqual([2, 50, 50]);
  });

  it("is unknown for a namespace the server couldn't check, and only that one", async () => {
    rbac({ unchecked: ["b"] });
    const { result } = renderHook(() => useLabelAccess(["a", "b", "c"]), { wrapper: fresh() });
    await waitFor(() => expect(labelState(result.current, "c")).toBe("no"));
    // Unknown is offered: the dry run decides.
    expect(labelState(result.current, "b")).toBe("yes");
    expect(labelState(result.current, "a")).toBe("no");
  });

  it("is unknown for the namespaces of a request that failed, and doesn't ask again each time it is shown", async () => {
    mocks.post.mockImplementation(async (_path: string, body: { checks: PermissionCheck[] }) => {
      if (body.checks.length === 2) return { data: { user: "u", results: body.checks.map((c) => ({ ...c, allowed: false })) } };
      throw new TypeError("Failed to fetch");
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, unmount } = renderHook(() => useLabelAccess(["a"]), { wrapper: wrapIn(client) });
    await waitFor(() => expect(result.current.answers.get("a")).toEqual({ unchecked: true }));
    expect(labelState(result.current, "a")).toBe("yes");
    unmount();
    const again = renderHook(() => useLabelAccess(["a"]), { wrapper: wrapIn(client) });
    // Kept as an answer, not pending again.
    expect(labelState(again.result.current, "a")).toBe("yes");
  });

  it("refuses changing projects only when every namespace there is was asked about and refused, and none may be created", async () => {
    rbac({});
    const { result } = renderHook(() => useLabelAccess(["a"]), { wrapper: fresh() });
    await waitFor(() => expect(labelState(result.current, "a")).toBe("no"));
    expect(mayChangeProjects(result.current, 1)).toBe(false);
    // More namespaces than asked about: unknown, so offered.
    expect(mayChangeProjects(result.current, 2)).toBe(true);
    rbac({ create: true });
    const created = renderHook(() => useLabelAccess([]), { wrapper: fresh() });
    await waitFor(() => expect(created.result.current.settled).toBe(true));
    expect(mayChangeProjects(created.result.current, 0)).toBe(true);
  });

  it("offers changing projects while the answers are on their way", () => {
    mocks.post.mockImplementation(() => new Promise(() => {}));
    const { result } = renderHook(() => useLabelAccess(["a"]), { wrapper: fresh() });
    expect(labelState(result.current, "a")).toBe("pending");
    expect(mayChangeProjects(result.current, 1)).toBe(true);
  });
});

describe("askOrder", () => {
  it("asks the allowed namespaces first, then the project's, then the rest, up to a hundred", () => {
    const names = Array.from({ length: 300 }, (_, i) => `team-${String(i).padStart(3, "0")}`);
    const order = askOrder(names, ["team-299", "elsewhere"], ["team-150"]);
    expect(order.slice(0, 3)).toEqual(["team-299", "team-150", "team-000"]);
    expect(order).toHaveLength(100);
    // An allowed namespace KubeGlass can't see isn't asked about.
    expect(order).not.toContain("elsewhere");
  });

  it("finds the one namespace a user may label on a big cluster when it is among the allowed ones", async () => {
    const names = Array.from({ length: 300 }, (_, i) => `team-${String(i).padStart(3, "0")}`);
    rbac({ patchIn: ["team-zeta"] });
    const { result } = renderHook(() => useLabelAccess(askOrder([...names, "team-zeta"], ["team-zeta"])), { wrapper: fresh() });
    await waitFor(() => expect(labelState(result.current, "team-zeta")).toBe("yes"));
    expect(mayChangeProjects(result.current, 301)).toBe(true);
  });
});
