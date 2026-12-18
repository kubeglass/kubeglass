// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// The Access page with its real queries: what one identity was refused
// isn't shown for the next, after Act As or a switch to another cluster
// resets the queries (App's useActAsReset, lib/context).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get } }));
vi.mock("@/hooks/security/usePermissions", () => ({ useReadOnly: () => false }));

import AccessPage from "../security/AccessPage";

const reason = 'rolebindings.rbac.authorization.k8s.io is forbidden: User "system:serviceaccount:demo:viewer" cannot list resource "rolebindings"';

describe("AccessPage after a reset", () => {
  it("forgets the last identity's refusal while the matrix asks again", async () => {
    let matrixCalls = 0;
    get.mockImplementation((url: string) => {
      if (url === "/api/v1/authz/identity") return Promise.resolve({ data: { user: "system:serviceaccount:demo:viewer", groups: [] } });
      if (url.startsWith("/api/v1/authz/rules")) return Promise.resolve({ data: { namespace: "demo", rules: [], incomplete: false } });
      matrixCalls++;
      if (matrixCalls === 1) return Promise.reject(new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow listing the bindings that say who has access here", detail: reason }));
      // As the identity Act As takes, the answer is on its way.
      return new Promise(() => {});
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><AccessPage namespace="demo" /></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByRole("heading", { name: /who has access in demo/ })).toBeInTheDocument();
    expect(screen.getByText(/cannot list resource "rolebindings"/)).toBeInTheDocument();

    // As App's useActAsReset does; its refetch doesn't end here.
    act(() => {
      void client.resetQueries({ queryKey: ["rbac", "matrix"] });
    });
    await waitFor(() => expect(matrixCalls).toBe(2));
    expect(screen.queryByRole("heading", { name: /who has access in demo/ })).toBeNull();
    expect(screen.queryByText(/cannot list resource "rolebindings"/)).toBeNull();
  });
});
