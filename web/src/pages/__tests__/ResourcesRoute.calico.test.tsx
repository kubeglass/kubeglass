// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A cluster serves networkpolicies in networking.k8s.io and in
 * crd.projectcalico.org. Each object's
 * page reads, checks, patches and asks for its related objects with its own
 * group, so a label edit on the Calico object's page doesn't patch the
 * built-in NetworkPolicy of the same name.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/editor/lazyMonaco", () => ({ MonacoEditor: () => null, DiffEditor: () => null }));

import ResourcesRoute from "../ResourcesRoute";

const groups = [
  { name: "", preferredVersion: "v1", versions: ["v1"], resources: [
    { group: "", version: "v1", kind: "Pod", name: "pods", namespaced: true, verbs: ["get", "list", "watch", "patch"] },
    { group: "", version: "v1", kind: "Namespace", name: "namespaces", namespaced: false, verbs: ["get", "list", "watch"] },
    { group: "", version: "v1", kind: "Event", name: "events", namespaced: true, verbs: ["get", "list", "watch"] },
  ] },
  { name: "networking.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
    { group: "networking.k8s.io", version: "v1", kind: "NetworkPolicy", name: "networkpolicies", namespaced: true, verbs: ["get", "list", "watch", "patch"], shortNames: ["netpol"] },
  ] },
  { name: "crd.projectcalico.org", preferredVersion: "v1", versions: ["v1"], resources: [
    { group: "crd.projectcalico.org", version: "v1", kind: "NetworkPolicy", name: "networkpolicies", namespaced: true, verbs: ["get", "list", "watch", "patch"] },
  ] },
];

const calico = { apiVersion: "crd.projectcalico.org/v1", kind: "NetworkPolicy", metadata: { name: "deny-all", namespace: "shop", uid: "cal1", resourceVersion: "1", labels: { team: "net", source: "calico" } }, spec: { selector: "all()" } };
const builtin = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "deny-all", namespace: "shop", uid: "k8s1", resourceVersion: "1", labels: { team: "net", source: "k8s" } }, spec: { podSelector: {} } };

const checks: PermissionCheck[] = [];
beforeEach(() => {
  checks.length = 0;
  api.get.mockImplementation((url: string): Promise<unknown> => {
    if (url.startsWith("/api/v1/resources/groups")) return Promise.resolve({ data: groups });
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "bob", groups: [] } });
    if (url.split("?")[0]!.endsWith("/networkpolicies/deny-all")) {
      return Promise.resolve({ data: url.includes("group=crd.projectcalico.org") || url.includes("crd.projectcalico.org/") ? calico : builtin });
    }
    return new Promise(() => {});
  });
  api.post.mockImplementation((url: string, body: { checks?: PermissionCheck[] }) => {
    if (url.includes("/authz/can-i")) {
      checks.push(...(body.checks ?? []));
      return Promise.resolve({ data: { user: "bob", results: (body.checks ?? []).map((c) => ({ ...c, allowed: true })) } });
    }
    return Promise.resolve({});
  });
  api.patch.mockResolvedValue({});
});

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/resources/:kind/:a/:b" element={<ResourcesRoute />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("networkpolicies in two groups", () => {
  it("patches the Calico NetworkPolicy's labels with its own group", async () => {
    renderAt("/resources/networkpolicies.crd.projectcalico.org/shop/deny-all");
    // The first test loads the lazy page's code, which took over a second on a loaded machine.
    await screen.findByText("calico", undefined, { timeout: 10_000 });
    fireEvent.click(await screen.findByRole("button", { name: "Edit labels" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove team" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    expect(api.patch.mock.calls[0]?.[0]).toBe("/api/v1/namespaces/shop/networkpolicies/deny-all/metadata?group=crd.projectcalico.org");
    expect(checks.filter((c) => c.verb === "patch" && c.resource === "networkpolicies").map((c) => c.group)).toEqual(expect.arrayContaining(["crd.projectcalico.org"]));
    expect(checks.filter((c) => c.verb === "patch" && c.resource === "networkpolicies" && c.group !== "crd.projectcalico.org")).toEqual([]);
    expect(api.get).toHaveBeenCalledWith("/api/v1/xray/namespaces/shop/networkpolicies/deny-all?group=crd.projectcalico.org", expect.anything());
  });

  it("patches the built-in NetworkPolicy's labels with networking.k8s.io", async () => {
    renderAt("/resources/networkpolicies/shop/deny-all");
    await screen.findByText("k8s");
    fireEvent.click(await screen.findByRole("button", { name: "Edit labels" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove team" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    expect(api.patch.mock.calls[0]?.[0]).toBe("/api/v1/namespaces/shop/networkpolicies/deny-all/metadata?group=networking.k8s.io");
  });
});
