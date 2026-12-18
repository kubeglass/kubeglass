// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiClient: { get: vi.fn(async () => ({ data: [] })), getText: vi.fn(async () => "") } }));
vi.mock("../types", async (orig) => ({ ...(await orig<Record<string, unknown>>()), delay: async () => {}, fetchResourceEvents: async () => [] }));

import { apiClient } from "@/lib/api";
import { lastTermination } from "@/lib/pod-status";

import { runPodSteps } from "../pod-steps";

const crashLooping = {
  metadata: { name: "web-1" },
  spec: { containers: [{ name: "main", resources: { requests: { cpu: "100m", memory: "64Mi" }, limits: { cpu: "1", memory: "128Mi" } } }] },
  status: {
    phase: "Running",
    containerStatuses: [{
      name: "main", ready: false, restartCount: 7,
      state: { waiting: { reason: "CrashLoopBackOff" } },
      lastState: { terminated: { reason: "Error", exitCode: 1 } },
    }],
  },
};

describe("pod checks", () => {
  it("give a crash-looping container's exit code from its last run, as the Containers card does", async () => {
    const steps = new Map<string, { status?: string; detail?: string }>();
    await runPodSteps(crashLooping, "shop", "web-1", (id, patch) => steps.set(id, { ...steps.get(id), ...patch }), new AbortController().signal);
    expect(steps.get("pod-container-status")?.detail).toContain("main: CrashLoopBackOff (exit code 1, restarts 7)");
    expect(lastTermination(crashLooping.status.containerStatuses[0])?.exitCode).toBe(1);
  });

  it("read an out-of-memory kill from the last state too", async () => {
    const oom = structuredClone(crashLooping);
    oom.status.containerStatuses[0]!.lastState.terminated = { reason: "OOMKilled", exitCode: 137 };
    const steps = new Map<string, { status?: string; detail?: string }>();
    await runPodSteps(oom, "shop", "web-1", (id, patch) => steps.set(id, { ...steps.get(id), ...patch }), new AbortController().signal);
    expect(steps.get("pod-container-status")?.detail).toContain("main (exit code 137)");
    expect(steps.get("pod-container-status")?.status).toBe("fail");
  });

  it("don't fail a container that runs and is ready again after an old out-of-memory kill", async () => {
    const healed = structuredClone(crashLooping);
    const cs = healed.status.containerStatuses[0]! as Record<string, unknown>;
    Object.assign(cs, { ready: true, restartCount: 1, state: { running: { startedAt: "2026-10-06T08:00:00Z" } }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } } });
    const steps = new Map<string, { status?: string; detail?: string }>();
    await runPodSteps(healed, "shop", "web-1", (id, patch) => steps.set(id, { ...steps.get(id), ...patch }), new AbortController().signal);
    expect(steps.get("pod-container-status")).toEqual({
      status: "warn",
      detail: "The container is running and ready. main was last stopped for running out of memory (OOMKilled); raise its memory limit if that happens again.",
    });
  });

  // A pod whose native sidecar crash-loops passed "all containers are ready", while the list said 1/2.
  it("check a native sidecar's state and restarts with the pod's own containers", async () => {
    const pod = {
      metadata: { name: "badsidecar" },
      spec: { initContainers: [{ name: "proxy", restartPolicy: "Always" }], containers: [{ name: "app", resources: { requests: { cpu: "5m", memory: "8Mi" }, limits: { cpu: "1", memory: "64Mi" } } }] },
      status: {
        phase: "Running",
        initContainerStatuses: [{ name: "proxy", ready: false, restartCount: 12, started: false, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { reason: "Error", exitCode: 1 } } }],
        containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: { startedAt: "2026-10-12T20:00:00Z" } } }],
      },
    };
    const steps = new Map<string, { status?: string; detail?: string }>();
    await runPodSteps(pod, "shop", "badsidecar", (id, patch) => steps.set(id, { ...steps.get(id), ...patch }), new AbortController().signal);
    expect(steps.get("pod-container-status")).toMatchObject({ status: "fail" });
    expect(steps.get("pod-container-status")?.detail).toContain("proxy (sidecar): CrashLoopBackOff (exit code 1, restarts 12)");
    expect(steps.get("pod-restarts")).toMatchObject({ status: "fail" });
    expect(steps.get("pod-restarts")?.detail).toContain("proxy (sidecar): 12 restarts");
  });

  // The previous logs were the first container's, which may never have restarted.
  it("read the previous logs of the container that restarted, the crashing one first", async () => {
    const pod = {
      metadata: { name: "web-2" },
      spec: { initContainers: [{ name: "proxy", restartPolicy: "Always" }], containers: [{ name: "app" }, { name: "worker" }] },
      status: {
        phase: "Running",
        initContainerStatuses: [{ name: "proxy", ready: true, restartCount: 0, started: true, state: { running: { startedAt: "2026-10-12T20:00:00Z" } } }],
        containerStatuses: [
          { name: "app", ready: true, restartCount: 2, state: { running: { startedAt: "2026-10-12T20:00:00Z" } } },
          { name: "worker", ready: false, restartCount: 5, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { reason: "Error", exitCode: 2 } } },
        ],
      },
    };
    const get = vi.mocked(apiClient.get);
    const previousOf = () => (get.mock.calls.find(([path]) => String(path).endsWith("/log"))?.[1])?.params?.container;
    get.mockClear();
    await runPodSteps(pod, "shop", "web-2", () => {}, new AbortController().signal);
    expect(previousOf()).toBe("worker");

    // Only a native sidecar restarted.
    get.mockClear();
    const sidecar = structuredClone(pod);
    sidecar.status.containerStatuses = [{ name: "app", ready: true, restartCount: 0, state: { running: { startedAt: "2026-10-12T20:00:00Z" } } }];
    Object.assign(sidecar.status.initContainerStatuses[0]!, { restartCount: 3 });
    await runPodSteps(sidecar, "shop", "web-2", () => {}, new AbortController().signal);
    expect(previousOf()).toBe("proxy");
  });
});
