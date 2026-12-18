// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Opened from a list, a page says what the server said about the object
 * while its own copy loads: it said NotReady (the browser's word) and then
 * Degraded (the server's) for the same crash-looping Deployment.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  // The object's own answer never comes: the page shows the list's copy.
  get: vi.fn((): Promise<unknown> => new Promise(() => {})),
  post: vi.fn((): Promise<unknown> => new Promise(() => {})),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";

import { ResourceDetailPage } from "../ResourceDetailPage";

const crashy = {
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name: "crashy", namespace: "shop", uid: "u1" },
  spec: { replicas: 1, selector: { matchLabels: { app: "crashy" } }, template: { spec: { containers: [{ name: "main", image: "busybox" }] } } },
  // Rolled out, not ready: the browser's own rules say NotReady.
  status: { replicas: 1, updatedReplicas: 1, readyReplicas: 0, conditions: [{ type: "Progressing", status: "True", reason: "NewReplicaSetAvailable" }, { type: "Available", status: "False", reason: "MinimumReplicasUnavailable" }] },
};

describe("ResourceDetailPage status", () => {
  it("shows the list row's verdict from the server while the object loads", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["objects", "apps", "deployments", "", "", ""], {
      rows: [{ obj: crashy, summary: { tone: "error", state: "Degraded", problem: "Unavailable", ready: "0/1" } }],
    });
    const deployments = currentRegistry().resolve("deployments")!;
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/crashy"]}>
          <ResourceDetailPage route={detailRoute(deployments, "shop", "crashy")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getAllByText("Degraded").length).toBeGreaterThan(0);
    expect(screen.queryByText("NotReady")).not.toBeInTheDocument();
  });

  it("doesn't show another cluster's copy of the object while it loads", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // A list of several clusters: eu's own list, and a merged row from it.
    client.setQueryData(["objects", "apps", "deployments", "", "", "", "cluster", "eu"], {
      rows: [{ obj: crashy, summary: { tone: "error", state: "Degraded", problem: "Unavailable", ready: "0/1" }, cluster: "eu" }],
    });
    client.setQueryData(["objects", "apps", "deployments", "shop", "", ""], {
      rows: [{ obj: crashy, summary: { tone: "error", state: "Degraded", problem: "Unavailable", ready: "0/1" }, cluster: "eu" }],
    });
    const deployments = currentRegistry().resolve("deployments")!;
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/crashy"]}>
          <ResourceDetailPage route={detailRoute(deployments, "shop", "crashy")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByText("Degraded")).not.toBeInTheDocument();
    expect(screen.getAllByRole("status", { name: "Loading…" }).length).toBeGreaterThan(0);
  });
});
