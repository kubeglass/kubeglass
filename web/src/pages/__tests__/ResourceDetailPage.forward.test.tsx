// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Shift+F on a workload's page forwards a port of one of its ready pods, as on its list row. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

// Port 5000: the test page is on localhost:3000, which the dialog doesn't suggest.
const deployment = {
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name: "web", namespace: "shop", uid: "u1" },
  spec: { replicas: 2, selector: { matchLabels: { app: "web" } }, template: { spec: { containers: [{ name: "app", ports: [{ containerPort: 5000, name: "http" }] }] } } },
};

const pod = {
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name: "web-1", namespace: "shop", uid: "p1" },
  spec: { containers: [{ name: "app", ports: [{ containerPort: 5000 }] }] },
  status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] },
};

const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "me", groups: [], portForward: true } });
    if (url.includes("deployments/web")) return Promise.resolve({ data: deployment });
    if (url.includes("pods/web-1")) return Promise.resolve({ data: pod });
    return new Promise(() => {});
  }),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { kubeToast } from "@/components/notifications/Toast";
import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import type { PermissionCheck } from "@/types";

import { ResourceDetailPage } from "../ResourceDetailPage";

describe("ResourceDetailPage port forward", () => {
  it("offers a Deployment's forward, to one of its ready pods", async () => {
    const deployments = currentRegistry().resolve("deployments")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/web"]}>
          <ResourceDetailPage route={detailRoute(deployments, "shop", "web")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Port forward/ }));
    const dialog = screen.getByRole("dialog", { name: "Port forward" });
    expect(dialog).toHaveTextContent("Deployment");
    expect(dialog).toHaveTextContent("one of its ready pods");
    expect(screen.getByRole("spinbutton", { name: /Local port/ })).toHaveValue(5000);
  });

  // A viewer saw it enabled, and learned only after Start that they may not forward.
  it("disables a pod's forward with the reason when the user may not forward ports there", async () => {
    api.post.mockImplementation((url: string, body: { checks: PermissionCheck[] }) =>
      Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "me", results: body.checks.map((c) => ({ ...c, allowed: c.subresource !== "portforward" })) } } : {}));
    const pods = currentRegistry().resolve("pods")!;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/pods/shop/web-1"]}>
          <ResourceDetailPage route={detailRoute(pods, "shop", "web-1")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: /^Port forward/ });
    await waitFor(() => expect(screen.getByRole("button", { name: /^Port forward/ })).toBeDisabled());
    expect(screen.getByRole("button", { name: /^Permission denied/ })).toBeInTheDocument();
  });

  // s opened a Shell tab that failed, and Shift-F and l did nothing at all.
  it("says why, instead of opening anything, when s, l or Shift-F asks for what the user may not do to the pod", async () => {
    const binding = "Ask for a RoleBinding in shop.";
    api.post.mockImplementation((url: string, body: { checks: PermissionCheck[] }) =>
      Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "me", results: body.checks.map((c) => ({ ...c, allowed: !c.subresource, requiredBinding: c.subresource ? binding : undefined })) } } : {}));
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    try {
      const pods = currentRegistry().resolve("pods")!;
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter initialEntries={["/resources/pods/shop/web-1"]}>
            <ResourceDetailPage route={detailRoute(pods, "shop", "web-1")} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(screen.getByRole("button", { name: /^Port forward/ })).toBeDisabled());
      await waitFor(() => expect(screen.queryByRole("tab", { name: /Shell/ })).toBeNull());
      for (const key of ["s", "l", "F"]) fireEvent.keyDown(document, { key, shiftKey: key === "F" });
      await waitFor(() => expect(refused).toHaveBeenCalledTimes(3));
      // Each as its answer comes; Shift-F's was in already, for its button.
      expect(refused.mock.calls).toEqual(expect.arrayContaining([
        ["You don't have permission to open a shell in pods", binding],
        ["You don't have permission to view pod logs", binding],
        ["You don't have permission to port-forward to pods", binding],
      ]));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("tab", { name: /Overview/ })).toHaveAttribute("aria-selected", "true");
    } finally {
      refused.mockRestore();
    }
  });
});
