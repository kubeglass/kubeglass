// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A custom resource's Overview asked about and patched "customresources",
 * the page's word for every discovered kind: Edit showed for wildcard RBAC
 * and every save failed, and RBAC that named the real resource hid it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";

const { patch, canI, xray } = vi.hoisted(() => ({ patch: vi.fn(), canI: vi.fn(), xray: vi.fn() }));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, apiClient: { ...actual.apiClient, patch, get: vi.fn().mockResolvedValue(undefined) } };
});
vi.mock("@/hooks/security/useCanI", () => ({ useCanI: canI }));
vi.mock("@/hooks/resources/useXray", () => ({ useXray: xray }));
vi.mock("@/hooks/kube-query", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useResourceEvents: () => ({ data: [], isPending: false, isError: false }) };
});
vi.mock("@/components/detail/RelatedEntitiesCard", () => ({ RelatedEntitiesCard: () => null }));
vi.mock("@/components/detail/UsedByCard", () => ({ UsedByCard: () => null }));
vi.mock("@/components/extensions/ExtensionPanels", () => ({ ExtensionPanels: () => null }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), error: vi.fn(), apiError: vi.fn(), action: vi.fn() } }));

import { OverviewTab } from "../OverviewTab";

describe("OverviewTab of a custom resource", () => {
  it("asks about and patches its labels on its own resource and group", async () => {
    canI.mockReturnValue(true);
    xray.mockReturnValue({ data: undefined, isPending: false });
    patch.mockResolvedValue({});
    const data = { apiVersion: "helm.cattle.io/v1", kind: "HelmChartConfig", metadata: { name: "traefik", namespace: "kube-system", uid: "u1", labels: { team: "a" } }, spec: {} };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          {/* The page's kind for every discovered kind is "customresource". */}
          <OverviewTab kind="customresource" resource="helmchartconfigs" group="helm.cattle.io" namespace="kube-system" name="traefik" resourceData={data as never} onShowEvents={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(canI).toHaveBeenCalledWith(expect.objectContaining({ verb: "patch", resource: "helmchartconfigs", group: "helm.cattle.io", namespace: "kube-system", name: "traefik" }));
    expect(xray).toHaveBeenCalledWith("helmchartconfigs", "traefik", "kube-system", "helm.cattle.io");
    fireEvent.click(screen.getByRole("button", { name: "Edit labels" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove team" }));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0]?.[0]).toBe("/api/v1/namespaces/kube-system/helmchartconfigs/traefik/metadata?group=helm.cattle.io");
  });
});
