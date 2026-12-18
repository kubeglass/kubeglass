// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** An object's page opened from another cluster's row (?ctx=) waits for the app to switch there. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn((): Promise<unknown> => new Promise(() => {})), post: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/terminal/InlinePodTerminal", () => ({ InlinePodTerminal: () => <div data-testid="shell" /> }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

const pods = currentRegistry().resolve("pods")!;

function show(search: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/resources/pods/shop/web-1${search}`]}>
        <ResourceDetailPage route={detailRoute(pods, "shop", "web-1")} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
}

const never = (): Promise<unknown> => new Promise(() => {});
// The cluster answers with the object at this address; nothing else answers.
function serves(path: string, object: unknown) {
  api.get.mockImplementation((p?: unknown) => (typeof p === "string" && p.split("?")[0] === path ? Promise.resolve({ data: object }) : never()));
}
const webPod = { apiVersion: "v1", kind: "Pod", metadata: { name: "web-1", namespace: "shop", uid: "u1" }, spec: { containers: [{ name: "web", image: "nginx" }] }, status: { phase: "Running" } };

afterEach(() => {
  useAppStore.setState({ currentContext: "", recentResources: [] });
  api.get.mockImplementation(never);
});

describe("ResourceDetailPage opened for another cluster", () => {
  it("loads nothing and opens no shell until the app is on the cluster the address names", async () => {
    useAppStore.setState({ currentContext: "colima" });
    show("?ctx=lab-eu&tab=shell");
    expect(screen.getByRole("status", { name: "Loading…" })).toBeInTheDocument();
    expect(screen.queryByTestId("shell")).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-1", expect.anything());
    // The switch is done: the page loads the pod, on lab-eu now.
    await act(async () => { useAppStore.setState({ currentContext: "lab-eu" }); });
    expect(api.get).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-1", expect.anything());
  });

  it("is remembered as opened in the cluster it is on, not the one the app showed before the switch", async () => {
    useAppStore.setState({ currentContext: "colima", recentResources: [] });
    serves("/api/v1/namespaces/shop/pods/web-1", webPod);
    show("?ctx=lab-eu");
    expect(useAppStore.getState().recentResources).toEqual([]);
    await act(async () => { useAppStore.setState({ currentContext: "lab-eu" }); });
    await waitFor(() => expect(useAppStore.getState().recentResources).toEqual([expect.objectContaining({ cluster: "lab-eu", kind: "pod", namespace: "shop", name: "web-1" })]));
  });

  it("isn't remembered in a cluster the app switches to on its page until that cluster answers with it", async () => {
    useAppStore.setState({ currentContext: "colima", recentResources: [] });
    serves("/api/v1/namespaces/shop/pods/web-1", webPod);
    const qc = show("");
    await waitFor(() => expect(useAppStore.getState().recentResources).toEqual([expect.objectContaining({ cluster: "colima", name: "web-1" })]));
    // lab-eu has no shop/web-1. A switch resets the page's queries, then
    // names the new cluster.
    const asked = vi.fn();
    api.get.mockImplementation((p?: unknown) => {
      if (p !== "/api/v1/namespaces/shop/pods/web-1") return never();
      asked();
      return Promise.reject(new Error('pods "web-1" not found'));
    });
    await act(async () => {
      void qc.resetQueries();
      useAppStore.setState({ currentContext: "lab-eu" });
    });
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await act(async () => {});
    expect(useAppStore.getState().recentResources).toEqual([expect.objectContaining({ cluster: "colima", name: "web-1" })]);
  });

  it("isn't remembered while the object hasn't loaded", () => {
    useAppStore.setState({ currentContext: "colima", recentResources: [] });
    show("");
    expect(useAppStore.getState().recentResources).toEqual([]);
  });
});

describe("ResourceDetailPage of a custom resource", () => {
  it("is remembered by its kind, not as a custom resource", async () => {
    useAppStore.setState({ currentContext: "colima", recentResources: [] });
    serves("/api/v1/namespaces/kube-system/addons/metrics", { apiVersion: "k3s.cattle.io/v1", kind: "Addon", metadata: { name: "metrics", namespace: "kube-system", uid: "a1" } });
    const addons = { ...pods, id: "addons.k3s.cattle.io", group: "k3s.cattle.io", version: "v1", resource: "addons", kind: "Addon", builtin: false, label: () => "Addon" };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/resources/addons.k3s.cattle.io/kube-system/metrics"]}>
          <ResourceDetailPage route={detailRoute(addons, "kube-system", "metrics")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(useAppStore.getState().recentResources).toEqual([expect.objectContaining({ cluster: "colima", kind: "Addon", name: "metrics" })]));
  });
});
