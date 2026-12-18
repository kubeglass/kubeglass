// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An object deleted while its page was open kept showing as if it still
 * ran, every action on: the refetch's 404 left the last data in place and
 * nothing on the page read the error.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const state = vi.hoisted(() => ({ gone: false }));
const objects: Record<string, unknown> = {
  "configmaps/settings": { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop", uid: "c1", resourceVersion: "1", creationTimestamp: "2026-10-01T00:00:00Z" }, data: { mode: "fast" } },
  "pods/web-7f9c-abcde": {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: "web-7f9c-abcde", namespace: "shop", uid: "p1", resourceVersion: "1", ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-7f9c", uid: "rs1", controller: true }] },
    spec: { containers: [{ name: "app", image: "nginx" }] },
    status: { phase: "Running" },
  },
  "pods/web-7f9c-fghij": {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: "web-7f9c-fghij", namespace: "shop", uid: "p2", resourceVersion: "1", labels: { app: "web", "pod-template-hash": "7f9c" }, ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-7f9c", uid: "rs1", controller: true }] },
    spec: { containers: [{ name: "app", image: "nginx" }] },
    status: { phase: "Running" },
  },
};

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange, options }: { value: string; onChange?: (v: string) => void; options?: { readOnly?: boolean } }) => (
    <textarea aria-label="editor" value={value} readOnly={options?.readOnly} onChange={(e) => onChange?.(e.target.value)} />
  ),
  DiffEditor: () => null,
}));

import { patchRelatedCaches } from "@/hooks/resources/useResourceWatch";
import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { ApiError } from "@/lib/api";
import { detailQueryKey } from "@/lib/detail-key";

import { ResourceDetailPage } from "../ResourceDetailPage";

beforeEach(() => {
  state.gone = false;
  api.get.mockImplementation((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "bob", groups: [] } });
    if (url.startsWith("/api/v1/extensions")) {
      return Promise.resolve({ data: { path: "extensions.yaml", found: true, actions: [{ name: "Grafana", kinds: ["configmaps"], url: "https://grafana.example/{name}", key: "Shift-G" }] } });
    }
    const hit = Object.keys(objects).find((k) => url.split("?")[0]!.endsWith(`/namespaces/shop/${k}`));
    if (!hit) return new Promise(() => {});
    if (state.gone) return Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: `${hit} not found` }));
    return Promise.resolve({ data: objects[hit] });
  });
  api.post.mockImplementation((url: string, body: { checks?: PermissionCheck[] }) =>
    Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "bob", results: (body.checks ?? []).map((c) => ({ ...c, allowed: true })) } } : {}));
});

function renderPage(resource: "configmaps" | "pods", name: string, search = "") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const kind = currentRegistry().resolve(resource)!;
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/resources/${resource}/shop/${name}${search}`]}>
        <ResourceDetailPage route={detailRoute(kind, "shop", name)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

/** Someone deletes it with kubectl; the page asks again, as a watch event or its poll makes it. */
async function deleteIt(client: QueryClient, resource: string, name: string) {
  state.gone = true;
  await act(async () => { await client.invalidateQueries({ queryKey: detailQueryKey("", resource, "shop", name) }); });
}

describe("ResourceDetailPage of an object deleted while it is open", () => {
  it("says it no longer exists, with the way back, turns its actions off with the reason, and keeps asking", async () => {
    const client = renderPage("configmaps", "settings");
    await screen.findByRole("heading", { level: 1, name: /settings/ });
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled());
    await deleteIt(client, "configmaps", "settings");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("ConfigMap settings no longer exists");
    expect(screen.getAllByRole("link", { name: "Back to ConfigMaps" }).some((l) => alert.contains(l))).toBe(true);
    const del = screen.getByRole("button", { name: "Delete" });
    expect(del).toHaveAttribute("aria-disabled", "true");
    // The page keeps asking, so the object shows again once it is back.
    const query = client.getQueryCache().find({ queryKey: detailQueryKey("", "configmaps", "shop", "settings") })!;
    const interval = (query.options as { refetchInterval?: number | ((q: unknown) => number) }).refetchInterval;
    expect(typeof interval === "function" ? interval(query) : interval).toBe(30_000);
  });

  it("shows the object again, its actions on, when one of the name is made again", async () => {
    const client = renderPage("configmaps", "settings");
    await screen.findByRole("heading", { level: 1, name: /settings/ });
    await deleteIt(client, "configmaps", "settings");
    await screen.findByRole("alert");
    // Helm or Argo CD applies it again; the list's watch says so.
    state.gone = false;
    await act(async () => {
      patchRelatedCaches(client, "configmaps", [{ eventType: "ADDED", group: "", namespace: "shop", name: "settings", object: objects["configmaps/settings"] as never } as never]);
    });
    await waitFor(() => expect(screen.queryByText(/no longer exists/)).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Delete" })).not.toHaveAttribute("aria-disabled");
  });

  it("links a deleted pod's page to its owner", async () => {
    const client = renderPage("pods", "web-7f9c-abcde");
    await screen.findByRole("heading", { level: 1, name: /web-7f9c-abcde/ });
    await deleteIt(client, "pods", "web-7f9c-abcde");
    const alert = await screen.findByRole("alert");
    const owner = screen.getByRole("link", { name: "Open ReplicaSet web-7f9c" });
    expect(alert.contains(owner)).toBe(true);
    expect(owner).toHaveAttribute("href", "/resources/replicasets/shop/web-7f9c");
  });

  // The page gave the banner no labels, so it read the ReplicaSets (here they never come) instead of the pod's pod-template-hash.
  it("links a deleted Deployment pod's page to the Deployment from its pod-template-hash label", async () => {
    const client = renderPage("pods", "web-7f9c-fghij");
    await screen.findByRole("heading", { level: 1, name: /web-7f9c-fghij/ });
    await deleteIt(client, "pods", "web-7f9c-fghij");
    const alert = await screen.findByRole("alert");
    const owner = screen.getByRole("link", { name: "Open Deployment web" });
    expect(alert.contains(owner)).toBe(true);
    expect(owner).toHaveAttribute("href", "/resources/deployments/shop/web");
  });

  it("keeps the YAML tab's unsaved edits to read and copy, and Apply goes", async () => {
    const client = renderPage("configmaps", "settings", "?tab=yaml&view=edit");
    const editor = await screen.findByRole("textbox", { name: "editor" });
    fireEvent.change(editor, { target: { value: "data:\n  mode: slow\n" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Apply/ })).toBeInTheDocument());
    await deleteIt(client, "configmaps", "settings");
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "editor" })).toHaveValue("data:\n  mode: slow\n");
    expect(screen.queryByRole("button", { name: /Apply/ })).toBeNull();
    expect(screen.getByText("ConfigMap settings no longer exists, so edits here can't be applied. Copy them to keep them.")).toBeInTheDocument();
  });

  // The values editor and the extensions file's actions stayed on, and failed with a 404.
  it("turns the values editor and the extensions file's actions and keys off too", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const client = renderPage("configmaps", "settings");
    await screen.findByRole("button", { name: "Edit values" });
    await screen.findByRole("button", { name: /^Grafana/ });
    await deleteIt(client, "configmaps", "settings");
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Edit values" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Grafana/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: /^Grafana/ }));
    fireEvent.keyDown(document.body, { key: "G", code: "KeyG", shiftKey: true });
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });
});

describe("ResourceDetailPage of an object that isn't there", () => {
  // Its heading was an h3, so jumping by headings found no heading for the page.
  it("has its page heading say so", async () => {
    state.gone = true;
    renderPage("configmaps", "settings");
    expect(await screen.findByRole("heading", { level: 1, name: "ConfigMap settings doesn't exist" })).toBeInTheDocument();
    // The e2e accessibility scan waits for h1[title=name], the object's own heading: not this one.
    expect(document.querySelector('h1[title="settings"]')).toBeNull();
  });
});
