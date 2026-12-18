// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A delete from an object's page offers Undo only for kinds that come back
 * from their YAML; the others get the list's "deleted" toast. A scale is
 * undone through the scale subresource.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
const deleteObjects = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/resource-list/deleteObjects", () => ({ deleteObjects }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

function open(resource: string, namespace: string, name: string, obj: object) {
  api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith(`/namespaces/${namespace}/${resource}/${name}`) ? { data: obj } : undefined));
  const kind = currentRegistry().resolve(resource)!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/resources/${resource}/${namespace}/${name}`]}>
        <ResourceDetailPage route={detailRoute(kind, namespace, name)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function deleteIt(name: string) {
  await screen.findByRole("heading", { name: new RegExp(name), level: 1 });
  fireEvent.click(screen.getByRole("button", { name: /^Delete/ }));
  await waitFor(() => expect(deleteObjects).toHaveBeenCalled());
}

describe("Undo of a delete from an object's page", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
    useWorkspaceStore.setState({ undoEntries: [] });
    deleteObjects.mockReset();
    deleteObjects.mockResolvedValue(true);
  });

  it("is offered for a ConfigMap, with the YAML to create it again and where to look for it first", async () => {
    open("configmaps", "shop", "settings", { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop", uid: "c1", resourceVersion: "5", creationTimestamp: "2026-10-01T00:00:00Z" }, data: { a: "1" } });
    await deleteIt("settings");
    expect(deleteObjects).toHaveBeenCalledWith(expect.anything(), expect.anything(), { toast: false, undoable: true });
    const entry = useWorkspaceStore.getState().undoEntries[0]!;
    expect(entry.objectPath).toBe("/api/v1/namespaces/shop/configmaps/settings");
    expect(entry.snapshot).not.toContain("uid");
    expect(entry.snapshot).not.toContain("resourceVersion");
  });

  it("isn't offered for a pod a ReplicaSet owns, which gets the deleted toast", async () => {
    open("pods", "shop", "web-1", { apiVersion: "v1", kind: "Pod", metadata: { name: "web-1", namespace: "shop", uid: "p1", creationTimestamp: "2026-10-01T00:00:00Z", ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-5d", uid: "r1", controller: true }] }, spec: { containers: [{ name: "web", image: "nginx" }] }, status: { phase: "Running" } });
    await deleteIt("web-1");
    expect(deleteObjects).toHaveBeenCalledWith(expect.anything(), expect.anything(), { toast: true, undoable: false });
    expect(useWorkspaceStore.getState().undoEntries).toHaveLength(0);
  });

  it("keeps the undo on the cluster the delete was asked on, when the tab moves to another meanwhile", async () => {
    open("configmaps", "shop", "settings", { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop", uid: "c1", creationTimestamp: "2026-10-01T00:00:00Z" }, data: { a: "1" } });
    deleteObjects.mockImplementation(async () => {
      useAppStore.setState({ currentContext: "staging" });
      return true;
    });
    await deleteIt("settings");
    await waitFor(() => expect(useWorkspaceStore.getState().undoEntries).toHaveLength(1));
    expect(useWorkspaceStore.getState().undoEntries[0]!.cluster).toBe("dev");
  });
});
