// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A custom resource's Overview had only its events and Metadata: the Source
 * and Checksum its list showed, from its CRD's additionalPrinterColumns,
 * and what its conditions said, were only in YAML and Describe.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, apiClient: { ...actual.apiClient, get } };
});
vi.mock("@/hooks/security/useCanI", () => ({ useCanI: () => false }));
vi.mock("@/hooks/resources/useXray", () => ({ useXray: () => ({ data: undefined, isPending: false }) }));
vi.mock("@/hooks/kube-query", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useResourceEvents: () => ({ data: [], isPending: false, isError: false }) };
});
vi.mock("@/components/detail/RelatedEntitiesCard", () => ({ RelatedEntitiesCard: () => null }));
vi.mock("@/components/detail/UsedByCard", () => ({ UsedByCard: () => null }));
vi.mock("@/components/extensions/ExtensionPanels", () => ({ ExtensionPanels: () => null }));

import type { KindDef } from "@/kinds/types";

import { OverviewTab } from "../OverviewTab";

const addons = { id: "addons.k3s.cattle.io", group: "k3s.cattle.io", version: "v1", resource: "addons", kind: "Addon", namespaced: true, builtin: false } as KindDef;

function renderTab(data: unknown) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <OverviewTab kind="customresource" resource="addons" group="k3s.cattle.io" kindDef={addons} namespace="kube-system" name="coredns" resourceData={data as never} onShowEvents={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const addon = (status: unknown = {}) => ({ apiVersion: "k3s.cattle.io/v1", kind: "Addon", metadata: { name: "coredns", namespace: "kube-system", uid: "u-coredns", resourceVersion: "7" }, spec: { source: "/var/lib/rancher/k3s/server/manifests/coredns.yaml", checksum: "abc123" }, status });

beforeEach(() => {
  get.mockReset();
  // The API server's Table for the one object, as kubectl get NAME reads it: its columns, dates already as ages.
  get.mockResolvedValue({
    columns: [{ name: "Name", type: "string" }, { name: "Source", type: "string" }, { name: "Checksum", type: "string" }, { name: "Replicas", type: "integer", priority: 1 }, { name: "Paused", type: "boolean" }, { name: "Age", type: "date" }],
    cells: ["coredns", "/var/lib/rancher/k3s/server/manifests/coredns.yaml", "abc123", 2, false, "5d"],
  });
});

describe("a custom resource's Overview", () => {
  it("shows the values its kind's printer columns name, as kubectl get prints them", async () => {
    renderTab(addon());
    const card = await screen.findByRole("region", { name: "Details" });
    await waitFor(() => expect(within(card).getByText("Source")).toBeInTheDocument());
    // A GET of the object itself, which a user who may get it and not list its kind may do.
    expect(get).toHaveBeenCalledWith("/api/v1/objects/k3s.cattle.io/v1/addons/coredns?namespace=kube-system", expect.anything());
    const value = (label: string) => within(card).getByText(label).nextElementSibling?.textContent;
    expect(value("Source")).toBe("/var/lib/rancher/k3s/server/manifests/coredns.yaml");
    expect(value("Checksum")).toBe("abc123");
    expect(value("Replicas")).toBe("2");
    expect(value("Paused")).toBe("false");
    // Name and Age are on the page already.
    expect(within(card).queryByText("Age")).toBeNull();
    expect(within(card).queryByText("Name")).toBeNull();
  });

  it("shows its conditions with their reasons and messages", async () => {
    renderTab(addon({ conditions: [{ type: "Ready", status: "False", reason: "Pending", message: "Issuing certificate as Secret does not exist", lastTransitionTime: new Date(Date.now() - 120_000).toISOString() }] }));
    const card = await screen.findByRole("region", { name: "Details" });
    expect(within(card).getByText("Issuing certificate as Secret does not exist")).toBeInTheDocument();
    expect(within(card).getByText(/Ready: False/)).toBeInTheDocument();
    expect(within(card).getByText(/Pending/)).toBeInTheDocument();
  });

  it("has no card when its kind prints nothing more and it has no conditions", async () => {
    get.mockResolvedValue({ columns: [{ name: "Name", type: "string" }, { name: "Age", type: "date" }], cells: ["coredns", "5d"] });
    renderTab(addon());
    await waitFor(() => expect(get).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Details" })).toBeNull();
  });
});
