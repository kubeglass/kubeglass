// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * While the page said Offline, Restart, Scale, Roll back and Delete stayed
 * on, and Scale opened a dialog whose change could only fail.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HealthStatus } from "@/hooks/cluster/useHealthCheck";

const deployment = {
  apiVersion: "apps/v1", kind: "Deployment",
  metadata: { name: "web", namespace: "shop", uid: "d1", generation: 2, creationTimestamp: "2026-10-01T00:00:00Z", annotations: { "deployment.kubernetes.io/revision": "2" } },
  spec: { replicas: 2, selector: { matchLabels: { app: "web" } }, template: { metadata: { labels: { app: "web" } }, spec: { containers: [{ name: "web", image: "nginx:alpine" }] } } },
  status: { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2, observedGeneration: 2 },
};
// A command runs in KubeGlass's local shell; a link opens without it.
let extensionActions: unknown[] = [];
const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "me", groups: [] } });
    if (url.split("?")[0]!.endsWith("/deployments/web")) return Promise.resolve({ data: deployment });
    if (url.startsWith("/api/v1/extensions")) return Promise.resolve({ data: { path: "extensions.yaml", found: true, actions: extensionActions } });
    if (url.startsWith("/api/v1/cluster/info")) return Promise.resolve({ data: { localShellEnabled: true } });
    return new Promise(() => {});
  }),
  post: vi.fn(() => new Promise(() => {})),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
const health = vi.hoisted(() => ({ data: undefined as HealthStatus | undefined }));
vi.mock("@/hooks/cluster/useHealthCheck", async (orig) => ({ ...(await orig<object>()), useHealthCheck: () => ({ data: health.data, isError: false }) }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

function page() {
  const kind = currentRegistry().resolve("deployments")!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/resources/deployments/shop/web"]}>
        <ResourceDetailPage route={detailRoute(kind, "shop", "web")} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const button = (name: string) => screen.getAllByRole("button", { name: new RegExp(`^${name}`) })[0]!;

describe("the header's actions while KubeGlass doesn't answer", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "colima", clusterMarks: { colima: { production: false } } } as never);
    health.data = undefined;
  });

  it("are off, and say why", async () => {
    health.data = { healthy: false, reason: "network" };
    page();
    await screen.findByRole("heading", { name: /web/, level: 1 });
    for (const name of ["Restart", "Scale", "Roll back", "Delete"]) {
      expect(button(name)).toHaveAttribute("aria-disabled", "true");
      expect(button(name)).toHaveAccessibleDescription("KubeGlass isn't answering, so changes can't be sent.");
    }
  });

  it("name the cluster when it is the one that doesn't answer", async () => {
    health.data = { healthy: false, reason: "cluster" };
    page();
    await screen.findByRole("heading", { name: /web/, level: 1 });
    expect(button("Scale")).toHaveAttribute("aria-disabled", "true");
    expect(button("Scale")).toHaveAccessibleDescription("colima isn't answering, so changes can't be sent.");
  });

  // The extensions file's actions and keys stayed on: a command in the local shell can't start now.
  it("turn the extensions' commands off, and leave their links on", async () => {
    health.data = { healthy: false, reason: "network" };
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    extensionActions = [
      { name: "Tail", kinds: ["deployments"], command: "kubectl logs deploy/{name}", key: "Shift-T" },
      { name: "Grafana", kinds: ["deployments"], url: "https://grafana.example/{name}", key: "Shift-G" },
    ];
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Extensions" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Tail/ })).toHaveAttribute("aria-disabled", "true");
    expect(within(menu).getByRole("menuitem", { name: /Tail/ })).toHaveAccessibleDescription("KubeGlass isn't answering, so it can't run the command in its local shell.");
    expect(within(menu).getByRole("menuitem", { name: /Grafana/ })).not.toHaveAttribute("aria-disabled");
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "G", code: "KeyG", shiftKey: true });
    expect(open).toHaveBeenCalled();
    extensionActions = [];
    open.mockRestore();
  });

  it("are on while it answers, and before the first check", async () => {
    page();
    await screen.findByRole("heading", { name: /web/, level: 1 });
    expect(button("Scale")).not.toHaveAttribute("aria-disabled");
  });
});
