// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An object the user may not read said to pick another namespace in the
 * namespace picker, or add Allowed namespaces, which can't change which
 * object the page asks for, and offered to copy details for a bug report.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

const refused = (what: string) => new ApiError(403, "Forbidden", { error: "forbidden", message: `${what} is forbidden: User "system:serviceaccount:kg-apps:apps-viewer" cannot get it` });
const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "apps-viewer", groups: [] } });
    if (url.includes("apps-viewer-token") || url.includes("/web") || url.includes("node-a")) return Promise.reject(refused(url));
    return new Promise(() => {});
  }),
  post: vi.fn(() => new Promise(() => {})),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";

import { ResourceDetailPage } from "../ResourceDetailPage";

function show(resource: string, namespace: string, name: string) {
  const kind = currentRegistry().resolve(resource)!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/"]}>
        <ResourceDetailPage route={detailRoute(kind, namespace, name)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("an object the user may not read", () => {
  it("says what permission it needs, without the namespace picker's hint or a bug report", async () => {
    show("secrets", "kg-apps", "apps-viewer-token");
    expect(await screen.findByText("You can't read Secret apps-viewer-token")).toBeInTheDocument();
    expect(screen.getByText("It needs permission to get secrets in kg-apps, which your Kubernetes user doesn't have. Ask your cluster admin for it.")).toBeInTheDocument();
    expect(screen.queryByText(/namespace picker/)).toBeNull();
    expect(screen.queryByRole("button", { name: /bug report/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });

  it("names the API group, and the whole cluster for a cluster-wide kind", async () => {
    show("deployments", "shop", "web");
    expect(await screen.findByText(/permission to get deployments\.apps in shop,/)).toBeInTheDocument();
    document.body.innerHTML = "";
    show("nodes", "", "node-a");
    expect(await screen.findByText("It needs permission to get nodes across the cluster, which your Kubernetes user doesn't have. Ask your cluster admin for it.")).toBeInTheDocument();
  });
});
