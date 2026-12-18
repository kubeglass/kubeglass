// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Delete on an object's page was checked through the permission map, which
 * names only some kinds: on a HorizontalPodAutoscaler's, a ServiceAccount's
 * or a custom resource's page it stayed on for a user RBAC refuses and on a
 * cluster marked read-only, and failed only after the confirmation.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ToastModule from "@/components/notifications/Toast";
import type { PermissionCheck } from "@/types";

const hpa = {
  apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler",
  metadata: { name: "web", namespace: "shop", uid: "h1", resourceVersion: "1" },
  spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "web" }, minReplicas: 1, maxReplicas: 3 },
};

let decide = (_c: PermissionCheck): boolean => true;

const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "bob", groups: [] } });
    if (url.split("?")[0]!.endsWith("/namespaces/shop/horizontalpodautoscalers/web")) return Promise.resolve({ data: hpa });
    return new Promise(() => {});
  }),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
const deleted = vi.hoisted(() => vi.fn(() => Promise.resolve(false)));
vi.mock("@/components/resource-list/deleteObjects", () => ({ deleteObjects: deleted }));
const toast = vi.hoisted(() => ({ refused: vi.fn() }));
vi.mock("@/components/notifications/Toast", async (orig) => {
  const real = await orig<typeof ToastModule>();
  return { ...real, kubeToast: { ...real.kubeToast, refused: toast.refused } };
});

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

const initialApp = useAppStore.getState();
const asked = () => api.post.mock.calls.flatMap(([, body]) => (body as { checks?: PermissionCheck[] }).checks ?? []);

function renderHpa() {
  const kind = currentRegistry().resolve("horizontalpodautoscalers")!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/resources/horizontalpodautoscalers/shop/web"]}>
        <ResourceDetailPage route={detailRoute(kind, "shop", "web")} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  decide = () => true;
  deleted.mockClear();
  toast.refused.mockClear();
  api.post.mockReset();
  api.post.mockImplementation((url: string, body: { checks?: PermissionCheck[] }) =>
    Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "bob", results: (body.checks ?? []).map((c) => ({ ...c, allowed: decide(c) })) } } : {}));
  useAppStore.setState({ currentContext: "prod" });
});

afterEach(() => useAppStore.setState(initialApp, true));

describe("ResourceDetailPage Delete of a kind the permission map doesn't name", () => {
  it("asks about the object's own resource and group, and opens the dialog when allowed", async () => {
    renderHpa();
    await screen.findByRole("heading", { level: 1, name: /web/ });
    await waitFor(() => expect(asked()).toContainEqual(expect.objectContaining({ verb: "delete", resource: "horizontalpodautoscalers", group: "autoscaling", namespace: "shop", name: "web" })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled());
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await waitFor(() => expect(deleted).toHaveBeenCalledOnce());
  });

  it("is off, saying what it needs, for a user RBAC refuses, and Ctrl-D says so instead of asking to confirm", async () => {
    decide = (c) => c.verb !== "delete";
    renderHpa();
    await screen.findByRole("heading", { level: 1, name: /web/ });
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled());
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await waitFor(() => expect(toast.refused).toHaveBeenCalledWith(
      "You don't have permission to delete horizontalpodautoscalers.autoscaling",
      undefined,
    ));
    expect(deleted).not.toHaveBeenCalled();
  });

  it("isn't offered on a cluster marked read-only, and Ctrl-D says why", async () => {
    useAppStore.setState({ clusterMarks: { prod: { readOnly: true } } } as never);
    renderHpa();
    await screen.findByRole("heading", { level: 1, name: /web/ });
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await waitFor(() => expect(toast.refused).toHaveBeenCalledWith("You marked this cluster read-only, so changes are turned off."));
    expect(deleted).not.toHaveBeenCalled();
  });
});
