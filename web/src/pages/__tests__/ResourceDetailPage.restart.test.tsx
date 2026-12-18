// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Restart on an object's page asks in the same words as a list's Restart. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const deployment = {
  apiVersion: "apps/v1", kind: "Deployment",
  metadata: { name: "web", namespace: "shop", uid: "d1", generation: 2, creationTimestamp: "2026-10-01T00:00:00Z" },
  spec: { replicas: 2, selector: { matchLabels: { app: "web" } }, template: { metadata: { labels: { app: "web" } }, spec: { containers: [{ name: "web", image: "web:1" }] } } },
  status: { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2, observedGeneration: 2 },
};
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";
import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

describe("Restart on a Deployment's page", () => {
  it("asks in the words a list's Restart uses", async () => {
    useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/deployments/web") ? { data: deployment } : undefined));
    const deployments = currentRegistry().resolve("deployments")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/web"]}>
          <ResourceDetailPage route={detailRoute(deployments, "shop", "web")} />
          <ConfirmProvider />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: /web/, level: 1 });
    fireEvent.click(screen.getByRole("button", { name: /^Restart/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Restart Deployment web?");
    expect(dialog).toHaveTextContent("Kubernetes replaces the pods of web a few at a time, as kubectl rollout restart does.");
  });
});

// The DaemonSet list's row restarts it (r), its page had no Restart.
describe("Restart on a DaemonSet's page", () => {
  it("is offered, asks, and restarts it", async () => {
    const daemonSet = {
      apiVersion: "apps/v1", kind: "DaemonSet",
      metadata: { name: "agent", namespace: "shop", uid: "a1", generation: 1, creationTimestamp: "2026-10-01T00:00:00Z" },
      spec: { selector: { matchLabels: { app: "agent" } }, template: { metadata: { labels: { app: "agent" } }, spec: { containers: [{ name: "agent", image: "agent:1" }] } } },
      status: { desiredNumberScheduled: 1, numberReady: 1, updatedNumberScheduled: 1, numberAvailable: 1, observedGeneration: 1 },
    };
    useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/daemonsets/agent") ? { data: daemonSet } : undefined));
    api.post.mockResolvedValue({});
    const daemonSets = currentRegistry().resolve("daemonsets")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/daemonsets/shop/agent"]}>
          <ResourceDetailPage route={detailRoute(daemonSets, "shop", "agent")} />
          <ConfirmProvider />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: /agent/, level: 1 });
    fireEvent.click(screen.getByRole("button", { name: /^Restart/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Restart DaemonSet agent?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/daemonsets/agent/restart", undefined, { cluster: undefined }));
  });
});

// Roll back had no key: 46 Tabs to it from the top of the page.
describe("u on a Deployment's page", () => {
  it("opens Roll back", async () => {
    useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/deployments/web") ? { data: deployment } : undefined));
    api.post.mockImplementation((url: string, body: { checks?: { verb: string }[] }) =>
      Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "me", results: (body.checks ?? []).map((c) => ({ ...c, allowed: true })) } } : {}));
    const deployments = currentRegistry().resolve("deployments")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/web"]}>
          <ResourceDetailPage route={detailRoute(deployments, "shop", "web")} />
          <ConfirmProvider />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: /web/, level: 1 });
    fireEvent.keyDown(window, { key: "u" });
    expect(await screen.findByRole("dialog", { name: /Roll back/ })).toBeInTheDocument();
  });
});
