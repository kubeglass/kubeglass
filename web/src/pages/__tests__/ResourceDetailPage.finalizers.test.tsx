// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An object its finalizers hold said only "Terminating": nothing named the
 * finalizers or when the delete was, and a delete from its page offered an
 * Undo that could only time out and went to the list, which hid it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router";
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

// The page says "7m ago", or "7m4s ago" once seconds have gone by since this line ran (a loaded machine).
const deletedAt = new Date(Date.now() - 7 * 60_000).toISOString();
const held = (deleting: boolean) => ({
  apiVersion: "v1", kind: "ConfigMap",
  metadata: {
    name: "stuck", namespace: "shop", uid: "c1", resourceVersion: "5", creationTimestamp: "2026-10-01T00:00:00Z",
    finalizers: ["example.com/hold"], ...(deleting ? { deletionTimestamp: deletedAt } : {}),
  },
  data: { a: "1" },
});

const at = { path: "" };
function Where() {
  const loc = useLocation();
  useEffect(() => { at.path = loc.pathname; });
  return null;
}

function openAs(resource: string, name: string, obj: object, summary?: object) {
  api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith(`/namespaces/shop/${resource}/${name}`) ? { data: obj, summary } : undefined));
  const kind = currentRegistry().resolve(resource)!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/resources/${resource}/shop/${name}`]}>
        <Where />
        <ResourceDetailPage route={detailRoute(kind, "shop", name)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const open = (obj: object, summary?: object) => openAs("configmaps", "stuck", obj, summary);

describe("An object its finalizers hold", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
    useWorkspaceStore.setState({ undoEntries: [] });
    deleteObjects.mockReset();
    deleteObjects.mockResolvedValue(true);
  });

  it("says in the header what its deletion waits for", async () => {
    open(held(true), { tone: "progress", state: "Terminating", since: deletedAt });
    const header = (await screen.findByRole("heading", { name: /stuck/, level: 1 })).closest("header")!;
    await waitFor(() => expect(header).toHaveTextContent("Terminating"));
    expect(header).toHaveTextContent("waiting for example.com/hold");
  });

  it("lists its finalizers and since when it is deleting on the Metadata card", async () => {
    open(held(true), { tone: "progress", state: "Terminating", since: deletedAt });
    const card = await screen.findByRole("region", { name: "Metadata" });
    expect(within(card).getByText("Finalizers")).toBeInTheDocument();
    expect(within(card).getByText("example.com/hold")).toBeInTheDocument();
    expect(within(card).getByText("Deleting since")).toBeInTheDocument();
    expect(within(card).getByText(/\b7m(\d+s)? ago/)).toBeInTheDocument();
  });

  it("offers no undo for a delete, and stays on its page", async () => {
    open(held(false));
    await screen.findByRole("heading", { name: /stuck/, level: 1 });
    fireEvent.click(screen.getByRole("button", { name: /^Delete/ }));
    await waitFor(() => expect(deleteObjects).toHaveBeenCalled());
    expect(deleteObjects).toHaveBeenCalledWith(expect.anything(), expect.anything(), { toast: true, undoable: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(useWorkspaceStore.getState().undoEntries).toHaveLength(0);
    expect(at.path).toBe("/resources/configmaps/shop/stuck");
  });

  // Every running Job pod carries batch.kubernetes.io/job-tracking, which the Job controller removes
  // itself: deleting one said it stayed until its finalizers were removed, and the page stayed.
  it("doesn't count a finalizer Kubernetes removes by itself", async () => {
    const jobPod = {
      apiVersion: "v1", kind: "Pod",
      metadata: { name: "pi-x", namespace: "shop", uid: "p1", creationTimestamp: "2026-10-01T00:00:00Z", finalizers: ["batch.kubernetes.io/job-tracking"],
        ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name: "pi", uid: "j1", controller: true }] },
      spec: { containers: [{ name: "pi", image: "perl" }] },
      status: { phase: "Running" },
    };
    openAs("pods", "pi-x", jobPod);
    await screen.findByRole("heading", { name: /pi-x/, level: 1 });
    fireEvent.click(screen.getByRole("button", { name: /^Delete/ }));
    await waitFor(() => expect(deleteObjects).toHaveBeenCalled());
    await waitFor(() => expect(at.path).toBe("/resources/pods"));
  });

  it("says what a claim's deletion waits for, and not the finalizer's name", async () => {
    const claim = {
      apiVersion: "v1", kind: "PersistentVolumeClaim",
      metadata: { name: "data", namespace: "shop", uid: "c2", creationTimestamp: "2026-10-01T00:00:00Z", deletionTimestamp: deletedAt, finalizers: ["kubernetes.io/pvc-protection"] },
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
      status: { phase: "Bound" },
    };
    openAs("persistentvolumeclaims", "data", claim, { tone: "progress", state: "Terminating", since: deletedAt });
    const header = (await screen.findByRole("heading", { name: /data/, level: 1 })).closest("header")!;
    await waitFor(() => expect(header).toHaveTextContent("waiting for the pods that use it"));
    expect(header).not.toHaveTextContent("kubernetes.io/pvc-protection");
  });

  it("says a CRD's deletion waits for its custom resources", async () => {
    const crd = {
      apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition",
      metadata: { name: "widgets.example.com", uid: "d1", creationTimestamp: "2026-10-01T00:00:00Z", deletionTimestamp: deletedAt, finalizers: ["customresourcecleanup.apiextensions.k8s.io"] },
      spec: { group: "example.com", names: { plural: "widgets", kind: "Widget" }, scope: "Namespaced", versions: [{ name: "v1", served: true, storage: true }] },
    };
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/customresourcedefinitions/widgets.example.com") ? { data: crd, summary: { tone: "progress", state: "Terminating" } } : undefined));
    const kind = currentRegistry().resolve("customresourcedefinitions")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/customresourcedefinitions/widgets.example.com"]}>
          <ResourceDetailPage route={detailRoute(kind, "", "widgets.example.com")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const header = (await screen.findByRole("heading", { name: /widgets/, level: 1 })).closest("header")!;
    await waitFor(() => expect(header).toHaveTextContent("waiting for its custom resources to go"));
  });

  // A pod's deletionTimestamp is the end of its grace period: "Deleting since" was a time to come.
  it("dates a pod's deletion from when it was asked, not the end of its grace period", async () => {
    const asked = Date.now() - 2 * 60_000;
    const graceful = {
      apiVersion: "v1", kind: "Pod",
      metadata: { name: "graceful", namespace: "shop", uid: "p2", creationTimestamp: "2026-10-01T00:00:00Z", deletionTimestamp: new Date(asked + 300_000).toISOString(), deletionGracePeriodSeconds: 300 },
      spec: { containers: [{ name: "app", image: "nginx" }] },
      status: { phase: "Running" },
    };
    openAs("pods", "graceful", graceful, { tone: "progress", state: "Terminating" });
    const card = await screen.findByRole("region", { name: "Metadata" });
    expect(within(card).getByText("Deleting since")).toBeInTheDocument();
    expect(within(card).getByText(/\b2m(\d+s)? ago/)).toBeInTheDocument();
  });

  // Once its containers stopped, the kubelet's last delete (grace 0) set deletionTimestamp to then: a pod
  // that ran a 15-minute grace period and waits on a finalizer was "Deleting since" 15 minutes late.
  it("gives no time for a pod whose containers stopped, as when the delete was asked is lost", async () => {
    const stoppedAt = new Date(Date.now() - 60_000).toISOString();
    const stopped = {
      apiVersion: "v1", kind: "Pod",
      metadata: { name: "held", namespace: "shop", uid: "p3", creationTimestamp: "2026-10-01T00:00:00Z", deletionTimestamp: stoppedAt, deletionGracePeriodSeconds: 0, finalizers: ["example.com/hold"] },
      spec: { containers: [{ name: "app", image: "nginx" }] },
      status: { phase: "Failed", containerStatuses: [{ name: "app", state: { terminated: { exitCode: 137, finishedAt: stoppedAt } } }] },
    };
    openAs("pods", "held", stopped, { tone: "warn", state: "Terminating" });
    const card = await screen.findByRole("region", { name: "Metadata" });
    await waitFor(() => expect(within(card).getByText("Deleting")).toBeInTheDocument());
    expect(within(card).getByText("Its containers have stopped")).toBeInTheDocument();
    expect(within(card).queryByText("Deleting since")).toBeNull();
    // Force deleted while it runs (grace 0, containers running), its deletionTimestamp is when it was asked.
    const forced = { ...stopped, metadata: { ...stopped.metadata, name: "forced" }, status: { phase: "Running", containerStatuses: [{ name: "app", state: { running: {} } }] } };
    cleanup();
    openAs("pods", "forced", forced, { tone: "warn", state: "Terminating" });
    const card2 = await screen.findByRole("region", { name: "Metadata" });
    expect(within(card2).getByText("Deleting since")).toBeInTheDocument();
    expect(within(card2).getByText(/\b1m(\d+s)? ago/)).toBeInTheDocument();
  });
});
