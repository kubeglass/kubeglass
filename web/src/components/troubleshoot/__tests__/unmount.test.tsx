// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Leaving a page while its checks ran still set the panel's state once the
 * check it waited on answered. In CI that came after the test file's window
 * was gone, and React's update threw "window is not defined" from the
 * panel's finally, which failed the run.
 */
import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, getText: vi.fn(async () => ""), post: vi.fn() } }));
vi.mock("../types", async (orig) => ({ ...(await orig<Record<string, unknown>>()), delay: async () => {} }));

import { TroubleshootPanel } from "../TroubleshootPanel";

const pod = {
  kind: "Pod",
  metadata: { name: "web-1", namespace: "shop" },
  spec: { nodeName: "node-a", containers: [{ name: "web", image: "nginx:alpine" }] },
  status: { phase: "Pending", containerStatuses: [{ name: "web", ready: false, restartCount: 0, image: "nginx:alpine", state: { waiting: { reason: "ContainerCreating" } } }] },
};

it.each([
  ["a pod", "Pod", pod],
  ["a StatefulSet", "statefulset", { kind: "StatefulSet", metadata: { name: "db", namespace: "shop" }, spec: { replicas: 1 }, status: { readyReplicas: 0 } }],
])("sets no state after it's gone, when the check %s waited on answers", async (_name, kind, resource) => {
  const answers: ((value: unknown) => void)[] = [];
  get.mockReset();
  get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  const view = render(<TroubleshootPanel resourceKind={kind} resourceName={resource.metadata.name} namespace="shop" resource={resource} />);
  await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
  view.unmount();

  // React reads window.event for every state update, the read that threw in CI.
  let updates = 0;
  Object.defineProperty(window, "event", { configurable: true, get: () => (updates++, undefined) });
  try {
    for (let round = 0; round < 10; round++) {
      answers.splice(0).forEach((answer) => answer({ data: [] }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(updates).toBe(0);
  } finally {
    Reflect.deleteProperty(window, "event");
  }
});
