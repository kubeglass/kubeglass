// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";
import { UNDO_WINDOW_MS, useWorkspaceStore } from "@/stores/workspaceStore";

const { post, get, put, invalidateQueries, confirm, toast } = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  invalidateQueries: vi.fn(),
  confirm: vi.fn(),
  toast: { success: vi.fn(), apiError: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post, get, put } }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries }) }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { ApiError } from "@/lib/api";

import { describeAction, undoManifest, UndoToast } from "../UndoToast";

const POD_PATH = "/api/v1/namespaces/default/pods/web-1";
const gone = () => Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: "pods \"web-1\" not found" }));
const there = (extra: Record<string, unknown> = {}) => Promise.resolve({ data: { kind: "Pod", metadata: { name: "web-1", namespace: "default", ...extra } } });

function pushDelete(cluster = "kind-lab") {
  useWorkspaceStore.getState().pushUndo({
    action: "delete",
    resourceKind: "Pod",
    resourceName: "web-1",
    namespace: "default",
    cluster,
    snapshot: "kind: Pod\nmetadata:\n  name: web-1\n",
    objectPath: POD_PATH,
  });
  return useWorkspaceStore.getState().undoEntries[0]!.id;
}

const SNAPSHOT_SENT = { yaml: "kind: Pod\nmetadata:\n  name: web-1\n" };

describe("UndoToast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useWorkspaceStore.setState({ undoEntries: [] });
    useAppStore.setState({ currentContext: "kind-lab", clusterMarks: {} });
    post.mockReset();
    post.mockResolvedValue(undefined);
    get.mockReset();
    // Gone when the undo starts, there after it.
    get.mockImplementationOnce(gone).mockImplementation(() => there());
    put.mockReset();
    put.mockResolvedValue(undefined);
    confirm.mockReset();
    for (const f of Object.values(toast)) f.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a toast for an active undo entry", () => {
    pushDelete();
    render(<UndoToast />);
    expect(screen.getByText("Deleted web-1")).toBeInTheDocument();
  });

  it("closes the undo window after the toast is dismissed", () => {
    const id = pushDelete();
    render(<UndoToast />);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    act(() => { vi.advanceTimersByTime(400); });

    expect(useWorkspaceStore.getState().undoEntries.find((e) => e.id === id)?.expired).toBe(true);
    expect(screen.queryByText("Deleted web-1")).not.toBeInTheDocument();
  });

  it("expires the entry when the countdown runs out", () => {
    const id = pushDelete();
    render(<UndoToast />);

    act(() => { vi.advanceTimersByTime(UNDO_WINDOW_MS); });
    // The toast animates out before the store entry is expired.
    act(() => { vi.advanceTimersByTime(400); });

    expect(useWorkspaceStore.getState().undoEntries.find((e) => e.id === id)?.expired).toBe(true);
  });

  it("creates the deleted object again once it is gone, and says Restored only when it is there", async () => {
    const id = pushDelete();
    render(<UndoToast />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });

    expect(get).toHaveBeenCalledWith(POD_PATH, expect.objectContaining({ cluster: "kind-lab" }));
    expect(post).toHaveBeenCalledWith("/api/v1/apply", SNAPSHOT_SENT, { retries: 0, cluster: "kind-lab" });
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText("Undone")).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Restored web-1");

    act(() => { vi.advanceTimersByTime(2000); });
    expect(useWorkspaceStore.getState().undoEntries.some((e) => e.id === id)).toBe(false);
  });

  // Undo within a pod's grace period applied onto the terminating pod and
  // said "Restored web-1"; the pod was gone seconds later.
  it("waits while the object is still being deleted, then restores it", async () => {
    get.mockReset();
    get.mockImplementationOnce(() => there({ deletionTimestamp: "2026-10-11T10:00:00Z" }))
      .mockImplementationOnce(() => there({ deletionTimestamp: "2026-10-11T10:00:00Z" }))
      .mockImplementationOnce(gone)
      .mockImplementation(() => there());
    pushDelete();
    render(<UndoToast />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    expect(screen.getByText("Waiting until web-1 is gone to restore it…")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(post).toHaveBeenCalledWith("/api/v1/apply", SNAPSHOT_SENT, { retries: 0, cluster: "kind-lab" });
    expect(toast.success).toHaveBeenCalledWith("Restored web-1");
  });

  it("stops waiting when dismissed, and restores nothing", async () => {
    get.mockReset();
    get.mockImplementation(() => there({ deletionTimestamp: "2026-10-11T10:00:00Z" }));
    pushDelete();
    render(<UndoToast />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(post).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("restores nothing when the object is back already", async () => {
    get.mockReset();
    get.mockImplementation(() => there());
    pushDelete();
    render(<UndoToast />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    expect(post).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith("web-1 is back already, so nothing was restored.");
  });

  // The undo re-applied the whole object with force, taking every field.
  it("undoes a scale through the scale subresource", async () => {
    useWorkspaceStore.getState().pushUndo({
      action: "scale", resourceKind: "deployment", resourceName: "web", namespace: "shop", cluster: "kind-lab",
      snapshot: "", previousReplicas: 3, replicas: 5, scalePath: "/api/v1/namespaces/shop/deployments/web/scale",
    });
    render(<UndoToast />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    expect(put).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/scale", { replicas: 3 }, { retries: 0, cluster: "kind-lab" });
    expect(post).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Scaled web back to 3 replicas");
  });

  it("applies the snapshot on the object's cluster after the app moved to another, and says which", async () => {
    pushDelete("staging-eu");
    useAppStore.setState({ currentContext: "kind-lab" });
    render(<UndoToast />);
    expect(screen.getByText(/on staging-eu/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    expect(get).toHaveBeenCalledWith(POD_PATH, expect.objectContaining({ cluster: "staging-eu" }));
    expect(post).toHaveBeenCalledWith("/api/v1/apply", SNAPSHOT_SENT, { retries: 0, cluster: "staging-eu" });
  });

  it("asks first on a production cluster, and applies nothing when the answer is no", async () => {
    useAppStore.setState({ clusterMarks: { "shop-live": { production: true } } });
    pushDelete("shop-live");
    render(<UndoToast />);
    confirm.mockResolvedValue(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Undo on shop-live?", guard: { clusters: ["shop-live"] } }));
    expect(post).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Undo:/ }));
    });
    expect(post).toHaveBeenCalledWith("/api/v1/apply", SNAPSHOT_SENT, { retries: 0, cluster: "shop-live" });
  });

  // The scale being undone moved the object past the snapshot's resourceVersion.
  it("applies the snapshot without its resourceVersion", () => {
    const snapshot = "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  resourceVersion: '41'\n  labels:\n    resourceVersion: keep\nspec:\n  replicas: 3\n";
    expect(undoManifest(snapshot)).toBe("apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  labels:\n    resourceVersion: keep\nspec:\n  replicas: 3\n");
  });

  it("names the object and the new count, not kind/name", () => {
    const base = { id: "1", resourceKind: "Deployment", resourceName: "api-gateway", namespace: "shop", cluster: "kind-lab", snapshot: "", timestamp: 0, expired: false };
    expect(describeAction({ ...base, action: "scale", previousReplicas: 3, replicas: 5 })).toBe("Scaled api-gateway to 5 replicas");
    expect(describeAction({ ...base, action: "scale", previousReplicas: 3, replicas: 1 })).toBe("Scaled api-gateway to 1 replica");
    expect(describeAction({ ...base, action: "delete" })).toBe("Deleted api-gateway");
  });

  it("shows the undo key only where there is a keyboard", () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes("coarse"), media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      pushDelete();
      const { container } = render(<UndoToast />);
      expect(container.querySelector("kbd")).toBeNull();
    } finally {
      window.matchMedia = matchMedia;
    }
  });
});

/** What a screen reader reads of el: its text without the parts hidden from it. */
function spoken(el: Element): string {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll("[aria-hidden=true]").forEach((n) => n.remove());
  return copy.textContent ?? "";
}

// The toast was an assertive, atomic alert whose seconds changed every second, read out each time for 30 s.
describe("UndoToast for a screen reader", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useWorkspaceStore.setState({ undoEntries: [] });
    useAppStore.setState({ currentContext: "kind-lab", clusterMarks: {} });
  });
  afterEach(() => vi.useRealTimers());

  it("says once what was done, where, and for how long it can be undone, while the seconds tick out of its hearing", () => {
    pushDelete();
    render(<UndoToast />);
    const region = screen.getByRole("status");
    expect(screen.queryByRole("alert")).toBeNull();
    const heard = new Set<string>();
    for (let i = 0; i < 4; i++) {
      heard.add(spoken(region));
      act(() => { vi.advanceTimersByTime(1000); });
    }
    expect([...heard]).toEqual([expect.stringContaining("Deleted web-1")]);
    expect([...heard][0]).toContain(`On kind-lab, it can be undone for ${UNDO_WINDOW_MS / 1000} seconds.`);
    expect(region).toHaveTextContent("26s left");
  });
});
