// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Deployment's Roll back had no command in the palette (">roll" found
 * nothing): the page offers it there now, named as its button, while it
 * offers the button, and running it does what the button does.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const deployment = {
  apiVersion: "apps/v1", kind: "Deployment",
  metadata: { name: "web", namespace: "shop", uid: "d1", generation: 2, creationTimestamp: "2026-10-01T00:00:00Z" },
  spec: { replicas: 2, selector: { matchLabels: { app: "web" } }, template: { metadata: { labels: { app: "web" } }, spec: { containers: [{ name: "web", image: "web:1" }] } } },
  status: { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2, observedGeneration: 2 },
};
const configMap = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop", uid: "c1", creationTimestamp: "2026-10-01T00:00:00Z" }, data: {} };
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { usePageCommands } from "@/lib/page-commands";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

/** The palette's view of the page's commands, as buttons. */
function Commands() {
  const commands = usePageCommands();
  return <ul aria-label="Page commands">{commands.map((c) => <li key={c.label}><button type="button" onClick={c.run}>{`${c.label} · ${c.description ?? ""}`}</button></li>)}</ul>;
}

function renderPage(resource: string, name: string, object: unknown, pane?: Parameters<typeof ResourceDetailPage>[0]["pane"]) {
  useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
  api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith(`/namespaces/shop/${resource}/${name}`) ? { data: object } : undefined));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/resources/${resource}/shop/${name}`]}>
        <ResourceDetailPage route={detailRoute(currentRegistry().resolve(resource)!, "shop", name)} pane={pane} />
        <Commands />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("a page's actions in the palette", () => {
  it("offers a Deployment's Roll back, which opens the Roll back dialog", async () => {
    renderPage("deployments", "web", deployment);
    await screen.findByRole("heading", { name: /web/, level: 1 });
    fireEvent.click(await screen.findByRole("button", { name: "Roll back · Deployment/web" }));
    expect(await screen.findByRole("dialog", { name: "Roll back web" })).toBeInTheDocument();
  });

  // The pane offered the banner's Revert change but not Roll back: one rule for both.
  it("offers Roll back in the pane beside a list too, as the page does", async () => {
    renderPage("deployments", "web", deployment, { onClose: () => {}, widen: () => {}, fullHref: "/resources/deployments/shop/web" });
    fireEvent.click(await screen.findByRole("button", { name: "Roll back · Deployment/web" }));
    expect(await screen.findByRole("dialog", { name: "Roll back web" })).toBeInTheDocument();
  });

  it("offers no Roll back where the page has none", async () => {
    renderPage("configmaps", "settings", configMap);
    await screen.findByRole("heading", { name: /settings/, level: 1 });
    expect(screen.queryByRole("button", { name: /^Roll back/ })).toBeNull();
  });
});
