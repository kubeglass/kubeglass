// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: { post: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post: api.post, get: vi.fn() } }));

import type { PersistentVolumeClaim } from "@/types/kubernetes";

import { PVCOverview } from "../PVCOverview";

const pvc = {
  metadata: { name: "data", namespace: "shop" },
  spec: { resources: { requests: { storage: "10Gi" } }, volumeName: "pv-1", storageClassName: "gp3" },
  status: { phase: "Bound", capacity: { storage: "10Gi" } },
} as unknown as PersistentVolumeClaim;

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><PVCOverview data={pvc} /></MemoryRouter>
  </QueryClientProvider>,
);

describe("PVCOverview", () => {
  beforeEach(() => {
    api.post.mockReset();
  });

  it("shows how much is used, from the kubelet's volume stats", async () => {
    api.post.mockResolvedValue({ resultType: "vector", instant: [{ labels: {}, value: 9 * 1024 ** 3, time: "" }], stats: {} });
    show();
    const meter = await screen.findByRole("meter", { name: "Space used" });
    expect(meter).toHaveAttribute("aria-valuenow", "90");
    expect(screen.getByText("9Gi of 10Gi used (90%)")).toBeInTheDocument();
    expect(api.post.mock.calls[0]![1]).toMatchObject({ query: 'kubelet_volume_stats_used_bytes{namespace="shop",persistentvolumeclaim="data"}' });
  });

  it("draws no bar when the usage isn't known, only the size", async () => {
    api.post.mockRejectedValue(new Error("no Prometheus"));
    show();
    expect(await screen.findByText("10Gi")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });
});
