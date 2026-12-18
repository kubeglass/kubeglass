// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import ImagesPage from "../ImagesPage";

const summary = { totalImages: 1, totalPods: 1, latestCount: 0, noDigestCount: 1, uniqueRegistries: 1 };
const nginx = {
  image: "nginx:1.27", registry: "docker.io", repository: "library/nginx", tag: "1.27", podCount: 1,
  namespaces: ["team-a"], pullPolicy: "IfNotPresent", hasDigest: false, isLatest: false, containers: 1,
};

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><ImagesPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ImagesPage for a user who may read only some namespaces", () => {
  beforeEach(() => {
    api.get.mockReset();
    useAppStore.setState({ currentContext: "dev", currentNamespace: "all", allowedNamespacesByContext: {} });
  });

  it("asks about the allowed namespaces on All namespaces", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["team-a", "team-b"] } });
    api.get.mockResolvedValue({ data: { images: [nginx], summary } });
    renderPage();
    await screen.findByText("nginx:1.27");
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining("namespaces=team-a%2Cteam-b"), expect.anything());
  });

  it("says which namespaces it couldn't read", async () => {
    api.get.mockResolvedValue({ data: { images: [nginx], summary, skippedNamespaces: ["team-b"] } });
    renderPage();
    expect(await screen.findByText("You can't list pods in team-b, so its images aren't included.")).toBeInTheDocument();
  });

  it("says how many namespaces it didn't read", async () => {
    api.get.mockResolvedValue({ data: { images: [nginx], summary, skippedNamespaces: ["ns-001"], namespacesLeftOut: 275 } });
    renderPage();
    expect(await screen.findByText(/275 more namespaces you can see weren't read/)).toBeInTheDocument();
    expect(screen.getByText(/Settings › Clusters › Allowed namespaces/)).toBeInTheDocument();
  });

  it("shows the refusal, and Try again asks again", async () => {
    api.get.mockRejectedValue(new ApiError(403, "Forbidden", {
      error: "forbidden", message: "You can't list pods in any namespace this covers.",
      detail: 'pods is forbidden: User "dev" cannot list resource "pods" in API group "" at the cluster scope',
    }));
    renderPage();
    expect(await screen.findByText(/cannot list resource "pods"/)).toBeInTheDocument();
    const calls = api.get.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(calls));
  });
});
