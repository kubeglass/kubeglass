// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A pod whose init container keeps failing offered Open a shell and Port
 * forward, both on: nothing in it runs, and the API server refuses a
 * forward to a pod that isn't running. Debug was already left out.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const badinit = {
  apiVersion: "v1", kind: "Pod",
  metadata: { name: "badinit", namespace: "shop", uid: "p1", creationTimestamp: "2026-10-15T00:20:00Z" },
  spec: { initContainers: [{ name: "migrate", image: "busybox:1.36" }], containers: [{ name: "app", image: "busybox:1.36", ports: [{ containerPort: 8080 }] }] },
  status: {
    phase: "Pending",
    initContainerStatuses: [{ name: "migrate", ready: false, restartCount: 6, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 3, reason: "Error" } } }],
    containerStatuses: [{ name: "app", ready: false, restartCount: 0, state: { waiting: { reason: "PodInitializing" } } }],
  },
};
const running = {
  ...badinit,
  metadata: { ...badinit.metadata, name: "web" },
  status: { phase: "Running", initContainerStatuses: [{ name: "migrate", ready: true, restartCount: 0, state: { terminated: { exitCode: 0, reason: "Completed" } } }], containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] },
};
const pods: Record<string, unknown> = { badinit, web: running };
const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "me", groups: [], portForward: true } });
    const name = url.split("?")[0]!.split("/pods/")[1];
    if (name && !name.includes("/") && pods[name]) return Promise.resolve({ data: pods[name] });
    return new Promise(() => {});
  }),
  post: vi.fn((url: string, body: { checks?: Array<Record<string, unknown>> }) =>
    Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "me", results: (body.checks ?? []).map((c) => ({ ...c, allowed: true })) } } : {})),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
const refused = vi.hoisted(() => vi.fn());
vi.mock("@/components/notifications/Toast", async (orig) => {
  const real = await orig<{ kubeToast: object }>();
  return { ...real, kubeToast: { ...real.kubeToast, refused } };
});

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

function page(name: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/resources/pods/shop/${name}`]}>
        <ResourceDetailPage route={detailRoute(currentRegistry().resolve("pods")!, "shop", name)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const button = async (name: RegExp) => (await screen.findAllByRole("button", { name }))[0]!;

describe("a pod with nothing running", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "colima", clusterMarks: { colima: { production: false } } } as never);
  });

  it("has Open a shell and Port forward off, saying why", async () => {
    page("badinit");
    await screen.findByRole("heading", { name: /badinit/, level: 1 });
    const shell = await button(/^Open a shell/);
    expect(shell).toHaveAttribute("aria-disabled", "true");
    expect(shell).toHaveAccessibleDescription("No container in this pod is running (Init:CrashLoopBackOff).");
    const forward = await button(/^Port forward/);
    expect(forward).toHaveAttribute("aria-disabled", "true");
    expect(forward).toHaveAccessibleDescription("A port forward needs a running pod; this one is Init:CrashLoopBackOff.");
  });

  // The key opened the Shell tab with no word while the button said why it was off.
  it("has its s key say why, instead of opening the Shell tab", async () => {
    page("badinit");
    await screen.findByRole("heading", { name: /badinit/, level: 1 });
    await button(/^Open a shell/);
    await act(async () => { fireEvent.keyDown(document.body, { key: "s" }); });
    expect(refused).toHaveBeenCalledWith("Open a shell", "No container in this pod is running (Init:CrashLoopBackOff).");
    expect(screen.queryAllByRole("tab", { selected: true }).some((tab) => /Shell/.test(tab.textContent ?? ""))).toBe(false);
  });

  it("has them on for a pod that runs", async () => {
    page("web");
    await screen.findByRole("heading", { name: /web/, level: 1 });
    expect(await button(/^Open a shell/)).not.toHaveAttribute("aria-disabled");
    expect(await button(/^Port forward/)).not.toHaveAttribute("aria-disabled");
  });
});
