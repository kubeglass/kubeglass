// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** "Diff with last applied" diffs YAML with YAML, in a box with a height for the editor to fill. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const applied = {
  apiVersion: "apps/v1", kind: "Deployment",
  metadata: { name: "web", namespace: "shop" },
  spec: { replicas: 1, selector: { matchLabels: { app: "web" } }, template: { metadata: { labels: { app: "web" } }, spec: { containers: [{ name: "web", image: "nginx:alpine" }] } } },
};
const deployment = {
  ...applied,
  metadata: { ...applied.metadata, uid: "d1", annotations: { "kubectl.kubernetes.io/last-applied-configuration": JSON.stringify(applied) } },
  spec: { ...applied.spec, replicas: 3 },
};
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/editor/YamlEditor", () => ({ YamlEditor: () => <div data-testid="yaml-editor" /> }));
vi.mock("@/components/resources/ResourceDiffViewer", () => ({
  ResourceDiffViewer: ({ leftYaml, rightYaml, className }: { leftYaml: string; rightYaml: string; className?: string }) => (
    <div role="region" aria-label="diff" className={className}>
      <pre aria-label="last applied">{leftYaml}</pre>
      <pre aria-label="live">{rightYaml}</pre>
    </div>
  ),
}));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

describe("Diff with last applied", () => {
  it("shows what kubectl apply sent as YAML, beside the live object, with a height", async () => {
    useAppStore.setState({ currentContext: "dev" });
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/deployments/web") ? { data: deployment } : undefined));
    const deployments = currentRegistry().resolve("deployments")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/web?tab=yaml"]}>
          <ResourceDetailPage route={detailRoute(deployments, "shop", "web")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Diff with last applied" }));
    const diff = screen.getByRole("region", { name: "diff" });
    expect(diff.className).toMatch(/(^|\s)h-\S+/);
    const left = screen.getByLabelText("last applied").textContent ?? "";
    expect(left).toMatch(/^apiVersion: apps\/v1\nkind: Deployment\n/);
    expect(left).toContain("  replicas: 1\n");
    expect(screen.getByLabelText("live").textContent).toContain("  replicas: 3\n");
  });
});
