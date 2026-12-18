// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A GET of one object that comes back as a list (a demo route without the
 * object, a proxy that answers the list's path) crashed the page further
 * down; it is the object not being found.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/editor/YamlEditor", () => ({ YamlEditor: () => <div data-testid="yaml-editor" /> }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

describe("ResourceDetailPage, answered with a list", () => {
  it.each([
    ["an array", { data: [{ metadata: { name: "allow-api", namespace: "shop" } }] }],
    ["a Kubernetes list", { data: { apiVersion: "v1", kind: "List", items: [], metadata: {} } }],
  ])("says the object isn't there when the answer is %s", async (_name, answer) => {
    useAppStore.setState({ currentContext: "dev" });
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/networkpolicies/allow-web") ? answer : undefined));
    const policies = currentRegistry().resolve("networkpolicies")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/networkpolicies/shop/allow-web"]}>
          <ResourceDetailPage route={detailRoute(policies, "shop", "allow-web")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("heading", { name: /allow-web doesn't exist/ })).toBeInTheDocument();
  });
});
