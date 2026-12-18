// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

const { get, toast } = vi.hoisted(() => ({
  get: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { useAppStore } from "@/stores/appStore";

import {
  describeOperation, detachHelmOperation, dismissHelmOperation, HelmOutcomeUnknown, resumeHelmOperations,
  runHelmOperation, runningHelmOperation, useHelmOperationEnd, useHelmOperations, useRefreshWhenHelmOperationsEnd,
} from "../operations";

const op = { id: "op-1", action: "install" as const, namespace: "shop", name: "web" };
/** What the start request answers: 202 with the operation, not done yet. */
const accepted = () => Promise.resolve({ data: { id: "op-1", done: false, events: [] } });
const state = (s: object) => ({ data: { id: "op-1", events: [{ time: "t", step: "chart" }], ...s } });

describe("runHelmOperation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useHelmOperations.setState({ ops: {} });
    sessionStorage.clear();
    get.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
    useAppStore.setState({ currentContext: "colima" });
  });
  afterEach(() => vi.useRealTimers());

  it("follows the operation the server answered with to its end, and returns its result", async () => {
    get.mockResolvedValueOnce(state({ done: false })).mockResolvedValueOnce(state({ done: true, result: { status: "installed" } }));
    const done = runHelmOperation(op, accepted);
    expect(useHelmOperations.getState().ops["op-1"]?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1000);
    expect(get).toHaveBeenCalledWith("/api/v1/helm/operations/op-1", { retries: 0 });
    expect(useHelmOperations.getState().ops["op-1"]?.events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(done).resolves.toEqual({ status: "installed" });
    expect(useHelmOperations.getState().ops["op-1"]).toMatchObject({ status: "done", result: { status: "installed" } });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("left running, says when it's done", async () => {
    get.mockResolvedValue(state({ done: true }));
    const done = runHelmOperation(op, accepted);
    detachHelmOperation("op-1");
    expect(toast.loading).toHaveBeenCalledWith("Installing web in shop", "op-1");
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(toast.dismiss).toHaveBeenCalledWith("op-1");
    expect(toast.success).toHaveBeenCalledWith("Installed web in shop");
  });

  it("records its cluster, and names it once the app shows another", async () => {
    get.mockResolvedValue(state({ done: true }));
    const done = runHelmOperation({ ...op, detached: true }, accepted);
    expect(useHelmOperations.getState().ops["op-1"]?.cluster).toBe("colima");
    useAppStore.setState({ currentContext: "lab-eu" });
    expect(describeOperation(useHelmOperations.getState().ops["op-1"]!, "running")).toBe("Installing web in shop on colima");
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(toast.success).toHaveBeenCalledWith("Installed web in shop on colima");
  });

  it("keeps Helm's message and the status its request would have had when it fails", async () => {
    const message = "Helm install operation timed out for release \"web\" in namespace \"shop\": context deadline exceeded";
    get.mockResolvedValue(state({ done: true, error: message, code: "helm_error", status: 504 }));
    const done = runHelmOperation({ ...op, detached: true }, accepted);
    const failed = expect(done).rejects.toMatchObject({ status: 504, serverMessage: message });
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(useHelmOperations.getState().ops["op-1"]).toMatchObject({ status: "failed", error: message });
    expect(toast.error).toHaveBeenCalledWith(`Installing web in shop failed: ${message}`);
    dismissHelmOperation("op-1");
    expect(useHelmOperations.getState().ops["op-1"]).toBeUndefined();
  });

  it("fails at once when the server refuses to start it", async () => {
    const err = new ApiError(400, "Bad Request", { error: "invalid_body", message: "invalid values YAML: line 2" });
    await expect(runHelmOperation(op, () => Promise.reject(err))).rejects.toBe(err);
    expect(useHelmOperations.getState().ops["op-1"]).toMatchObject({ status: "failed", error: "invalid values YAML: line 2" });
    expect(get).not.toHaveBeenCalled();
  });

  // A 503 at 30 seconds used to mark a running upgrade failed.
  it("keeps asking through a moment without an answer", async () => {
    get.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new ApiError(503, "Service Unavailable", { error: "request_timeout", message: "KubeGlass stopped waiting" }))
      .mockResolvedValueOnce(state({ done: true, result: "ok" }));
    const done = runHelmOperation(op, accepted);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(done).resolves.toBe("ok");
  });

  it("says the outcome is unknown, not failed, when the server no longer knows it", async () => {
    get.mockRejectedValue(new ApiError(404, "Not Found", { error: "not_found", message: "no such Helm operation" }));
    const done = runHelmOperation({ ...op, detached: true }, accepted);
    const unknown = expect(done).rejects.toBeInstanceOf(HelmOutcomeUnknown);
    await vi.advanceTimersByTimeAsync(1000);
    await unknown;
    expect(useHelmOperations.getState().ops["op-1"]?.status).toBe("unknown");
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("Lost track of installing web in shop. KubeGlass restarted"));
  });

  // The server gives an install 4 minutes for the chart and 2 for hooks
  // beyond Helm's wait, a rollback the 2.
  it("gives up on a server that stops answering only once it would have ended the operation", async () => {
    get.mockRejectedValue(new TypeError("Failed to fetch"));
    const done = runHelmOperation({ ...op, timeout: 60 }, accepted);
    const unknown = expect(done).rejects.toBeInstanceOf(HelmOutcomeUnknown);
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(useHelmOperations.getState().ops["op-1"]?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(60_000 + 1000);
    await unknown;

    const rollback = runHelmOperation({ ...op, id: "op-2", action: "rollback", timeout: 60 }, () => Promise.resolve({ data: { id: "op-2", done: false, events: [] } }));
    const lost = expect(rollback).rejects.toBeInstanceOf(HelmOutcomeUnknown);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(useHelmOperations.getState().ops["op-2"]?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(60_000 + 1000);
    await lost;
  });

  it("follows again, after a reload, what was running", async () => {
    const first = runHelmOperation({ ...op, wait: true, timeout: 300 }, accepted);
    await vi.advanceTimersByTimeAsync(0);
    const saved = sessionStorage.getItem("kg-helm-operations");
    expect(JSON.parse(saved ?? "[]")).toMatchObject([{ id: "op-1", action: "install", cluster: "colima", timeout: 300 }]);
    // The page reloads: the store is new, the tab's storage isn't.
    void first.catch(() => {});
    useHelmOperations.setState({ ops: {} });
    sessionStorage.setItem("kg-helm-operations", saved!);
    get.mockReset();
    get.mockResolvedValue(state({ done: true }));
    resumeHelmOperations();
    expect(useHelmOperations.getState().ops["op-1"]).toMatchObject({ status: "running", detached: true });
    expect(toast.loading).toHaveBeenCalledWith("Installing web in shop", "op-1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(useHelmOperations.getState().ops["op-1"]?.status).toBe("done");
    expect(toast.success).toHaveBeenCalledWith("Installed web in shop");
    expect(sessionStorage.getItem("kg-helm-operations")).toBeNull();
  });
});

describe("a dialog showing an operation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useHelmOperations.setState({ ops: {} });
    get.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
    useAppStore.setState({ currentContext: "colima" });
  });
  afterEach(() => vi.useRealTimers());

  it("finds the operation running on its release, and hears once how it ended", async () => {
    get.mockResolvedValueOnce(state({ done: false })).mockResolvedValueOnce(state({ done: true }));
    void runHelmOperation({ ...op, action: "upgrade", detached: true }, accepted);
    expect(runningHelmOperation({ namespace: "shop", name: "web" })?.id).toBe("op-1");
    expect(runningHelmOperation({ namespace: "shop", name: "api" })).toBeUndefined();
    expect(runningHelmOperation({ chart: "podinfo" })).toBeUndefined();

    const onEnd = vi.fn();
    const { unmount } = renderHook(() => useHelmOperationEnd("op-1", onEnd));
    // Shown in the dialog: no notification of its own.
    expect(useHelmOperations.getState().ops["op-1"]?.detached).toBe(false);
    expect(toast.dismiss).toHaveBeenCalledWith("op-1");
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd.mock.calls[0]![0]).toMatchObject({ status: "done", notified: false });
    expect(toast.success).not.toHaveBeenCalled();
    unmount();
  });

  it("closed while it runs, leaves it to a notification", () => {
    void runHelmOperation(op, () => new Promise<never>(() => {}));
    const { unmount } = renderHook(() => useHelmOperationEnd("op-1", () => {}));
    unmount();
    expect(useHelmOperations.getState().ops["op-1"]?.detached).toBe(true);
    expect(toast.loading).toHaveBeenCalledWith("Installing web in shop", "op-1");
  });
});

describe("useRefreshWhenHelmOperationsEnd", () => {
  it("refreshes the releases, and the release's own queries, once an operation on it ends", () => {
    useHelmOperations.setState({ ops: { "op-1": {
      id: "op-1", action: "upgrade", namespace: "shop", name: "web", cluster: "colima", startedAt: 0,
      status: "running", events: [], wait: true, timeout: 300, detached: true,
    } } });
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    renderHook(() => useRefreshWhenHelmOperationsEnd(), { wrapper: ({ children }) => createElement(QueryClientProvider, { client: qc }, children) });
    act(() => useHelmOperations.setState((s) => ({ ops: { "op-1": { ...s.ops["op-1"]!, events: [{ time: "t", step: "wait" }] } } })));
    expect(invalidate).not.toHaveBeenCalled();
    act(() => useHelmOperations.setState((s) => ({ ops: { "op-1": { ...s.ops["op-1"]!, status: "done" } } })));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["helm-releases"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["helm-history", "shop", "web"] });
  });
});
