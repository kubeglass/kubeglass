// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/observability/useNodeAllocation", () => ({
  useNodeAllocation: () => ({
    isPending: false,
    data: { allocatableCpuMillis: 4000, allocatableMemoryBytes: 16 * 2 ** 30, totalCpuRequestsMillis: 2000, totalMemoryRequestsBytes: 4 * 2 ** 30, podCount: 17 },
  }),
}));
vi.mock("@/hooks/observability/useMetrics", () => ({
  useNodeMetrics: () => ({ data: new Map([["n1", { cpuPercent: 30, memoryPercent: 41 }]]) }),
}));

import type { KubeNode } from "@/types/kubernetes";

import { conditionOk, NodeHealth, NodeOverview } from "../NodeOverview";

const node = {
  metadata: { name: "n1" },
  status: {
    allocatable: { cpu: "4", memory: "16Gi", pods: "110" },
    conditions: [
      { type: "MemoryPressure", status: "False" },
      { type: "DiskPressure", status: "True", message: "ephemeral storage below 10%" },
      { type: "Ready", status: "True" },
    ],
  },
} as unknown as KubeNode;

describe("NodeHealth", () => {
  it("leads with readiness and pressure, then use and requests against what the node can give", () => {
    render(<NodeHealth data={node} />);
    const conditions = within(screen.getByRole("list", { name: "Conditions" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(conditions).toEqual(["Ready", "No memory pressure", "Disk pressure"]);
    expect(screen.getByText("ephemeral storage below 10%")).toBeTruthy();
    expect(screen.getByText("30% used · 50% requested · 4 cores allocatable")).toBeTruthy();
    expect(screen.getByText("41% used · 25% requested · 16Gi allocatable")).toBeTruthy();
    expect(screen.getByText("17 of 110")).toBeTruthy();
  });

  it("reads Ready as healthy when true and the pressures when false", () => {
    expect(conditionOk({ type: "Ready", status: "True" })).toBe(true);
    expect(conditionOk({ type: "Ready", status: "Unknown" })).toBe(false);
    expect(conditionOk({ type: "PIDPressure", status: "False" })).toBe(true);
  });
});

describe("NodeOverview", () => {
  it("writes capacity in the units the health bars and the usage chart use", () => {
    render(<NodeOverview data={{ metadata: { name: "n1" }, status: { capacity: { cpu: "4", memory: "16393216Ki", pods: "110" }, allocatable: { cpu: "3800m", memory: "16290816Ki", pods: "110" } } } as unknown as KubeNode} />);
    expect(screen.getByText("4 cores / 3.8 cores")).toBeTruthy();
    expect(screen.getByText("15.6Gi / 15.5Gi")).toBeTruthy();
  });
});

// A taint with no value read "key=:Effect"; kubectl and the rest of KubeGlass write key:Effect.
describe("NodeOverview's taints", () => {
  it("writes a taint as kubectl does, its value only when it has one", () => {
    const tainted = { metadata: { name: "n1" }, spec: { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }, { key: "gpu", value: "a100", effect: "NoExecute" }] }, status: {} } as unknown as KubeNode;
    render(<NodeOverview data={tainted} />);
    expect(screen.getByText("node-role.kubernetes.io/control-plane:NoSchedule")).toBeTruthy();
    expect(screen.getByText("gpu=a100:NoExecute")).toBeTruthy();
  });
});
