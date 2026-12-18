// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { Row } from "../../types";
import { ListDataContext } from "../helpers";
import { podLimit, WORKLOAD_EXTRAS } from "../workloads";

const pod = (limits?: Record<string, string>): Row => ({
  obj: { apiVersion: "v1", kind: "Pod", metadata: { name: "web", namespace: "shop", uid: "u" }, spec: { containers: [{ name: "app", resources: { requests: { memory: "128Mi" }, ...(limits ? { limits } : {}) } }] } },
});

const memory = WORKLOAD_EXTRAS.pods!.columns!.find((c) => c.id === "memory")!;

function cell(row: Row, memoryBytes: number) {
  const podMetrics = new Map([["shop/web", { podName: "web", namespace: "shop", cpuCores: 0.01, cpuUsagePercent: 10, memoryBytes, memoryUsagePercent: (memoryBytes / (128 * 2 ** 20)) * 100 }]]);
  render(<ListDataContext value={{ podMetrics }}>{memory.cell(row)}</ListDataContext>);
  return screen.getByText(/Mi$/);
}

describe("pod usage", () => {
  it("adds up the containers' limits, and has none when one is missing", () => {
    expect(podLimit(pod({ memory: "512Mi" }), "memory")).toBe(512 * 2 ** 20);
    expect(podLimit(pod(), "memory")).toBeUndefined();
  });

  // A native sidecar's usage is in the pod's, so its limit is in the pod's too.
  it("counts native sidecars, and has none when a sidecar has none", () => {
    const withSidecar = (sidecarLimits?: Record<string, string>): Row => {
      const row = pod({ memory: "16Mi" });
      const spec = row.obj.spec as Record<string, unknown>;
      spec.initContainers = [
        { name: "setup", resources: { limits: { memory: "1Gi" } } },
        { name: "proxy", restartPolicy: "Always", resources: sidecarLimits ? { limits: sidecarLimits } : {} },
      ];
      return row;
    };
    expect(podLimit(withSidecar({ memory: "48Mi" }), "memory")).toBe(64 * 2 ** 20);
    expect(podLimit(withSidecar(), "memory")).toBeUndefined();
    const near = cell(withSidecar({ memory: "48Mi" }), 15 * 2 ** 20);
    expect(near).not.toHaveClass("text-status-warning");
  });

  it("takes the pod-level limit when the pod sets one", () => {
    const row = pod();
    (row.obj.spec as Record<string, unknown>).resources = { limits: { memory: "256Mi" } };
    expect(podLimit(row, "memory")).toBe(256 * 2 ** 20);
  });

  it("is amber near the limit, not just over the request", () => {
    const over = cell(pod({ memory: "512Mi" }), 200 * 2 ** 20);
    expect(over).not.toHaveClass("text-status-warning");
    expect(over).toHaveAttribute("title", "39% of its limit · 156% of its request");
  });

  it("says when it is near the limit", () => {
    const near = cell(pod({ memory: "512Mi" }), 480 * 2 ** 20);
    expect(near).toHaveClass("text-status-warning");
    expect(near).toHaveTextContent("near its limit");
  });
});

describe("pod ready", () => {
  const ready = WORKLOAD_EXTRAS.pods!.columns!.find((c) => c.id === "ready")!;
  const row = (summary: Row["summary"]): Row => ({
    obj: {
      apiVersion: "v1", kind: "Pod", metadata: { name: "web", namespace: "shop", uid: "u" },
      spec: { containers: [{ name: "app" }, { name: "proxy" }] },
      status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, state: { running: {} } }, { name: "proxy", ready: false, restartCount: 3, state: { waiting: { reason: "CrashLoopBackOff" } } }] },
    },
    summary,
  });

  it("shows the count with a square per container, and sorts and searches by the count", () => {
    const r = row({ tone: "error", state: "CrashLoopBackOff", ready: "1/2" });
    render(<>{ready.cell(r)}</>);
    expect(screen.getByRole("img", { name: "1 of 2 ready; proxy: CrashLoopBackOff, 3 restarts" })).toHaveTextContent("1/2");
    expect(ready.text?.(r, {})).toBe("1/2");
    expect(ready.sort?.(r, {})).toBe(0.5);
  });

  it("grays the count of a pod that has finished", () => {
    render(<>{ready.cell(row({ tone: "neutral", state: "Completed", ready: "0/2" }))}</>);
    expect(screen.getByText("0/2")).toHaveClass("text-content-secondary");
  });
});

// k9s offers i on a pod; a pod's images are the fields it may change in place.
describe("pod actions", () => {
  it("set the image with i, as on a Deployment", () => {
    const setImage = WORKLOAD_EXTRAS.pods!.actions!.find((a) => a.id === "setImage");
    expect(setImage?.key).toBe("i");
  });
});

describe("Deployment actions", () => {
  it("roll back with u, as kubectl rollout undo", () => {
    expect(WORKLOAD_EXTRAS.deployments!.actions!.find((a) => a.id === "rollback")?.key).toBe("u");
  });
});
