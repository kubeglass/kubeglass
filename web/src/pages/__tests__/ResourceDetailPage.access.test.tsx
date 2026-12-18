// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A pod's Logs and Shell tabs follow what the user may do in the pod's own
 * namespace, not in the namespace picker's: a user who may read logs in
 * team-b but not in default saw no Logs tab on team-b's pods while the
 * picker said default.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const pod = {
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name: "talker", namespace: "team-b", uid: "p1" },
  spec: { containers: [{ name: "main", image: "busybox" }] },
  status: { phase: "Running", containerStatuses: [{ name: "main", ready: true, restartCount: 0, state: { running: {} } }] },
};

// Who may do what: logs and shells in team-b only, unless a test says otherwise.
let decide = (c: PermissionCheck): { allowed: boolean; evaluationError?: string } => ({ allowed: c.namespace === "team-b" });

const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "bob", groups: [] } });
    if (url.includes("pods/talker")) return Promise.resolve({ data: pod });
    return new Promise(() => {});
  }),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

function renderPod() {
  const pods = currentRegistry().resolve("pods")!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/resources/pods/team-b/talker"]}>
        <ResourceDetailPage route={detailRoute(pods, "team-b", "talker")} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const asked = () => api.post.mock.calls.flatMap(([, body]) => (body as { checks: PermissionCheck[] }).checks);

describe("ResourceDetailPage access", () => {
  beforeEach(() => {
    api.post.mockReset();
    api.post.mockImplementation((url: string, body: { checks: PermissionCheck[] }) =>
      Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "bob", results: body.checks.map((c) => ({ ...c, ...decide(c) })) } } : {}),
    );
    useAppStore.setState({ currentNamespace: "default" });
    decide = (c) => ({ allowed: c.namespace === "team-b" });
  });

  it("shows Logs and Shell when the user may use them in the pod's namespace", async () => {
    renderPod();
    await waitFor(() => expect(asked().some((c) => c.subresource === "exec" && c.namespace === "team-b" && c.name === "talker")).toBe(true));
    expect(await screen.findByRole("tab", { name: /Logs/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Shell/ })).toBeInTheDocument();
  });

  it("drops Logs once the server refuses it there", async () => {
    decide = (c) => ({ allowed: c.subresource !== "log" });
    renderPod();
    await waitFor(() => expect(screen.queryByRole("tab", { name: /Logs/ })).not.toBeInTheDocument());
    expect(screen.getByRole("tab", { name: /Shell/ })).toBeInTheDocument();
  });

  it("keeps the tabs when the server couldn't check", async () => {
    decide = () => ({ allowed: false, evaluationError: "SelfSubjectAccessReview failed: context canceled" });
    renderPod();
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(await screen.findByRole("tab", { name: /Logs/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Shell/ })).toBeInTheDocument();
  });
});
