// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  apiClient: { get: api.get },
  isDemoMode: () => false,
}));

import { ApiError } from "@/lib/api";

import { UnknownKind } from "../UnknownKind";

function renderKind(kindName: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <UnknownKind kindName={kindName} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const certManager = {
  name: "cert-manager.io", preferredVersion: "v1", versions: ["v1"],
  resources: [{ group: "cert-manager.io", version: "v1", name: "certificates", kind: "Certificate", namespaced: true, verbs: ["list"] }],
};

describe("UnknownKind", () => {
  beforeEach(() => {
    api.get.mockReset();
  });

  it("waits while discovery hasn't answered", () => {
    api.get.mockReturnValue(new Promise(() => {}));
    renderKind("certificates.cert-manager.io");
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
  });

  it("says discovery failed, with Try again, instead of loading for ever", async () => {
    api.get.mockRejectedValueOnce(new ApiError(403, "Forbidden", { error: "forbidden", message: "forbidden" }));
    renderKind("certificates.cert-manager.io");
    expect(await screen.findByRole("alert")).toHaveTextContent("couldn't learn which kinds this cluster serves");

    // Try again asks once more; with an answer the page is past waiting on discovery.
    api.get.mockResolvedValueOnce({ data: [certManager] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: /no kind called/ })).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("says so when discovery answered without any kinds", async () => {
    api.get.mockResolvedValueOnce({ data: [{ name: "apps", preferredVersion: "v1", versions: ["v1"], resources: [] }] });
    renderKind("certificates.cert-manager.io");
    expect(await screen.findByRole("alert")).toHaveTextContent("answered without any kinds");
  });

  it("says the cluster has no such kind once discovery has answered", async () => {
    api.get.mockResolvedValueOnce({ data: [certManager] });
    renderKind("widgets.example.com");
    expect(await screen.findByRole("heading", { name: "This cluster has no kind called widgets.example.com" })).toBeInTheDocument();
  });
});
