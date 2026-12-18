// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { confirmDelete } = vi.hoisted(() => ({ confirmDelete: vi.fn() }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirmDelete }));
const api = vi.hoisted(() => ({ get: vi.fn(), delete: vi.fn(async () => ({})) }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
const toast = vi.hoisted(() => ({ success: vi.fn(), apiError: vi.fn(), info: vi.fn(), loading: vi.fn(() => "reading"), dismiss: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
// The API server allows it; rowAccess's own tests ask.
vi.mock("../rowAccess", async (orig) => ({ ...(await orig<object>()), useRowGuard: () => async (rows: unknown[]) => rows }));

import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";
import { useAppStore } from "@/stores/appStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

import { useObjectActions } from "../useObjectActions";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>
);

// A list row is cut down (lib/kube-objects): no last-applied annotation.
const listed: Row = { obj: { metadata: { name: "undo-me", namespace: "kg-apps", uid: "u1" }, data: { a: "1" } }, summary: { tone: "ok", state: "" } };
const whole = {
  apiVersion: "v1", kind: "ConfigMap", data: { a: "1" },
  metadata: { name: "undo-me", namespace: "kg-apps", uid: "u1", resourceVersion: "9", annotations: { "kubectl.kubernetes.io/last-applied-configuration": "{\"data\":{\"a\":\"1\"}}" } },
};

describe("useObjectActions remove", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "colima" });
    useWorkspaceStore.getState().clearUndoHistory();
    confirmDelete.mockReset().mockResolvedValue({});
    api.get.mockReset().mockResolvedValue({ data: whole });
    api.delete.mockClear();
    toast.success.mockClear();
    toast.loading.mockClear();
    toast.dismiss.mockClear();
  });

  // The page's delete of the same ConfigMap could be undone; the list's couldn't, and ⌘Z said nothing.
  it("offers to undo a list's delete of one object, from the object itself", async () => {
    const { result } = renderHook(() => useObjectActions(currentRegistry().resolve("configmaps")!), { wrapper });
    await act(async () => { await result.current[0].remove([listed]); });
    expect((confirmDelete.mock.calls[0]![0] as { description: string }).description).toBe("This deletes kg-apps/undo-me. You can undo it for 30 seconds.");
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/kg-apps/configmaps/undo-me", { cluster: "colima" });
    expect(api.delete).toHaveBeenCalledTimes(1);
    const undo = useWorkspaceStore.getState().getLatestUndo();
    expect(undo).toMatchObject({ action: "delete", resourceName: "undo-me", namespace: "kg-apps", cluster: "colima", objectPath: "/api/v1/namespaces/kg-apps/configmaps/undo-me" });
    expect(undo?.snapshot).toContain("last-applied-configuration");
    expect(toast.success).not.toHaveBeenCalled();
  });

  // The dialog promised Undo before the copy was read; when the read failed, the delete ended with no undo.
  it("promises no undo when the object can't be read for the copy", async () => {
    api.get.mockRejectedValue(new Error("forbidden"));
    const { result } = renderHook(() => useObjectActions(currentRegistry().resolve("configmaps")!), { wrapper });
    await act(async () => { await result.current[0].remove([listed]); });
    expect((confirmDelete.mock.calls[0]![0] as { description: string }).description).toBe("This deletes kg-apps/undo-me. It can't be undone.");
    expect(api.delete).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore.getState().getLatestUndo()).toBeUndefined();
    expect(toast.success).toHaveBeenCalledWith("Deleted kg-apps/undo-me");
  });

  // The dialog waited for the copy; a switch meanwhile sent the delete to the new cluster and Undo to the old.
  it("deletes nothing when the cluster changes while the copy for the undo is read", async () => {
    let answer!: (v: unknown) => void;
    api.get.mockReturnValue(new Promise((r) => { answer = r; }));
    const { result } = renderHook(() => useObjectActions(currentRegistry().resolve("configmaps")!), { wrapper });
    let done!: Promise<void>;
    act(() => { done = result.current[0].remove([listed]); });
    act(() => { useAppStore.setState({ currentContext: "prod" }); });
    answer({ data: whole });
    await act(async () => { await done; });
    expect(confirmDelete).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().getLatestUndo()).toBeUndefined();
  });

  it("says it is getting the delete ready when the read takes a moment, and starts it once", async () => {
    vi.useFakeTimers();
    try {
      let answer!: (v: unknown) => void;
      api.get.mockReturnValue(new Promise((r) => { answer = r; }));
      const { result } = renderHook(() => useObjectActions(currentRegistry().resolve("configmaps")!), { wrapper });
      let done!: Promise<void>;
      act(() => { done = result.current[0].remove([listed]); });
      // A second Delete meanwhile reads nothing more.
      act(() => { void result.current[0].remove([listed]); });
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(toast.loading).toHaveBeenCalledWith("Getting the delete of kg-apps/undo-me ready…");
      answer({ data: whole });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); await done; });
      expect(toast.dismiss).toHaveBeenCalledWith("reading");
      expect(api.get.mock.calls.filter(([path]) => /\/configmaps\//.test(String(path)))).toHaveLength(1);
      expect(confirmDelete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // A Delete on another row while the first row's copy was read did nothing, and for 300 ms said nothing.
  it("says at once that the first delete is getting ready when another Delete comes meanwhile", async () => {
    vi.useFakeTimers();
    try {
      let answer!: (v: unknown) => void;
      api.get.mockReturnValue(new Promise((r) => { answer = r; }));
      const { result } = renderHook(() => useObjectActions(currentRegistry().resolve("configmaps")!), { wrapper });
      const other = { ...listed, obj: { ...listed.obj, metadata: { ...listed.obj.metadata, name: "other", uid: "u2" } } };
      let done!: Promise<void>;
      act(() => { done = result.current[0].remove([listed]); });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(toast.loading).not.toHaveBeenCalled();
      await act(async () => { await result.current[0].remove([other]); });
      expect(toast.loading).toHaveBeenCalledTimes(1);
      expect(toast.loading).toHaveBeenCalledWith("Getting the delete of kg-apps/undo-me ready…");
      // Said once: the first's own wait doesn't say it again.
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(toast.loading).toHaveBeenCalledTimes(1);
      answer({ data: whole });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); await done; });
      expect(toast.dismiss).toHaveBeenCalledWith("reading");
      expect(confirmDelete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a delete of several, or of what can't come back, can't be undone, and offers no undo", async () => {
    const { result } = renderHook(() => useObjectActions(currentRegistry().resolve("configmaps")!), { wrapper });
    const other = { ...listed, obj: { ...listed.obj, metadata: { ...listed.obj.metadata, name: "other", uid: "u2" } } };
    await act(async () => { await result.current[0].remove([listed, other]); });
    expect((confirmDelete.mock.calls[0]![0] as { description: string }).description).toMatch(/It can't be undone\.$/);
    const pods = renderHook(() => useObjectActions(currentRegistry().resolve("pods")!), { wrapper });
    const pod = { ...listed, obj: { ...listed.obj, metadata: { ...listed.obj.metadata, ownerReferences: [{ kind: "ReplicaSet", name: "web-1", controller: true }] } } } as unknown as Row;
    await act(async () => { await pods.result.current[0].remove([pod]); });
    // Its ReplicaSet starts another in its place, which the dialog says instead.
    expect((confirmDelete.mock.calls[1]![0] as { description: string }).description).toMatch(/ReplicaSet web-1 starts a new pod in its place\.$/);
    expect(api.get.mock.calls.filter(([path]) => /\/(configmaps|pods)\//.test(String(path)))).toEqual([]);
    expect(useWorkspaceStore.getState().getLatestUndo()).toBeUndefined();
    expect(toast.success).toHaveBeenCalledTimes(2);
  });
});
