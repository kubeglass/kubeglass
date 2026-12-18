// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Checks card passed its events check, "No events for this pod.",
 * when the events couldn't be read, such as for a role without them.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, getText: vi.fn(async () => ""), post: vi.fn() } }));
vi.mock("../types", async (orig) => ({ ...(await orig<Record<string, unknown>>()), delay: async () => {} }));

import { ApiError } from "@/lib/api";

import { runPodSteps } from "../pod-steps";
import { TroubleshootPanel } from "../TroubleshootPanel";

const forbidden = () => new ApiError(403, "Forbidden", { error: "forbidden", message: 'events is forbidden: User "dev" cannot list resource "events" in the namespace "shop"' });

const pod = {
  kind: "Pod",
  metadata: { name: "web-1", namespace: "shop" },
  spec: { nodeName: "node-a", containers: [{ name: "web", image: "nginx:alpine", resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } } }] },
  status: { phase: "Running", containerStatuses: [{ name: "web", ready: true, restartCount: 0, image: "nginx:alpine", state: { running: {} } }] },
};

describe("events that couldn't be read", () => {
  beforeEach(() => {
    get.mockReset();
    get.mockImplementation((path: string) => (path === "/api/v1/events" ? Promise.reject(forbidden()) : Promise.resolve({ data: [] })));
  });

  it("make a pod's events check an error that says why, and the next checks still run", async () => {
    const steps = new Map<string, { status?: string; detail?: string }>();
    await runPodSteps(pod, "shop", "web-1", (id, patch) => steps.set(id, { ...steps.get(id), ...patch }), new AbortController().signal);
    expect(steps.get("pod-events")).toMatchObject({ status: "error", detail: "Couldn't read the events: Your Kubernetes user isn't allowed to read this." });
    expect(steps.get("pod-resources")?.status).not.toBe("checking");
    expect(steps.get("pod-resources")?.status).toBeDefined();
  });

  it("make the Events check of any other kind an error", async () => {
    render(<TroubleshootPanel resourceKind="statefulset" resourceName="db" namespace="shop" resource={{ kind: "StatefulSet", metadata: { name: "db", namespace: "shop" } }} />);
    const list = await screen.findByRole("list", { name: "Diagnostic steps" });
    const step = await within(list).findByRole("button", { name: /Events/ });
    expect(step.querySelector("svg")).toHaveAttribute("aria-label", "Error");
    fireEvent.click(step);
    expect(within(list).getByText(/Couldn't read the events/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /passed check/ })).toBeNull();
  });
});
