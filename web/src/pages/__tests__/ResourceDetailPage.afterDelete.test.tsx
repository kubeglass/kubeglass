// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A delete from an object's page went to its list as it was last shown, so
 * an older filter for another name hid the object and what replaced it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
const deleteObjects = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/resource-list/deleteObjects", () => ({ deleteObjects }));

import { rememberListSearch } from "@/components/resource-list/lastListKind";
import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

const db1 = {
  apiVersion: "v1", kind: "Pod",
  metadata: { name: "db-1", namespace: "shop", uid: "p1", creationTimestamp: "2026-10-01T00:00:00Z", labels: { app: "db" }, ownerReferences: [{ apiVersion: "apps/v1", kind: "StatefulSet", name: "db", uid: "s1", controller: true }] },
  spec: { containers: [{ name: "db", image: "postgres" }] },
  status: { phase: "Running" },
};

const at = { path: "", search: "" };
function Where() {
  const loc = useLocation();
  useEffect(() => { at.path = loc.pathname; at.search = loc.search; });
  return null;
}

describe("A delete from an object's page", () => {
  beforeEach(() => {
    sessionStorage.clear();
    useAppStore.setState({ currentContext: "dev", clusterMarks: { dev: { production: false } } } as never);
    deleteObjects.mockReset();
    deleteObjects.mockResolvedValue(true);
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/pods/db-1") ? { data: db1 } : undefined));
  });

  it("opens the list without an older filter that hides the object", async () => {
    rememberListSearch("pods", { q: "web", sort: "age" });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/pods/shop/db-1"]}>
          <Where />
          <ResourceDetailPage route={detailRoute(currentRegistry().resolve("pods")!, "shop", "db-1")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: /db-1/, level: 1 });
    fireEvent.click(screen.getByRole("button", { name: /^Delete/ }));
    await waitFor(() => expect(at.path).toBe("/resources/pods"));
    expect(at.search).toBe("?sort=age");
  });
});
