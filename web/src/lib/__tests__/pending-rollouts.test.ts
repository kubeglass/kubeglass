// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { type PendingRollout, rolloutProgress } from "../pending-rollouts";

const at = Date.now();
const scale = (replicas: number): PendingRollout => ({ action: "scale", replicas, generation: 4, at });
const deploy = (generation: number, observed: number, status: Record<string, number>, replicas = 5) => ({
  metadata: { generation },
  spec: { replicas },
  status: { observedGeneration: observed, ...status },
});

describe("rolloutProgress", () => {
  it("counts ready pods toward a scale up until the controller reports the new generation with all of them", () => {
    expect(rolloutProgress(deploy(4, 4, { replicas: 3, readyReplicas: 3 }, 3), scale(5), at)?.text).toBe("Scaling to 5 · 3 of 5 ready");
    expect(rolloutProgress(deploy(5, 5, { replicas: 5, readyReplicas: 4 }), scale(5), at)).toMatchObject({ done: 4, total: 5 });
    expect(rolloutProgress(deploy(5, 5, { replicas: 5, readyReplicas: 5 }), scale(5), at)).toBeUndefined();
  });

  it("is not done on the old status even when its numbers match", () => {
    // Scaling 5 to 5 happens; the status from before the change already reads 5 of 5.
    expect(rolloutProgress(deploy(4, 4, { replicas: 5, readyReplicas: 5 }), scale(5), at)).toBeDefined();
  });

  it("counts the pods still running while scaling down", () => {
    expect(rolloutProgress(deploy(5, 5, { replicas: 4, readyReplicas: 4 }, 2), scale(2), at)?.text).toBe("Scaling to 2 · 4 running");
  });

  it("counts replaced pods during a restart", () => {
    const restart: PendingRollout = { action: "restart", replicas: 3, generation: 7, at };
    expect(rolloutProgress(deploy(7, 7, { replicas: 3, updatedReplicas: 3, availableReplicas: 3 }, 3), restart, at)?.text).toBe("Replacing pods · 0 of 3");
    expect(rolloutProgress(deploy(8, 8, { replicas: 4, updatedReplicas: 2, availableReplicas: 3 }, 3), restart, at)?.text).toBe("Replacing pods · 2 of 3");
    expect(rolloutProgress(deploy(8, 8, { replicas: 3, updatedReplicas: 3, availableReplicas: 3 }, 3), restart, at)).toBeUndefined();
  });

  // Neither replaces a pod after a restart: a paused Deployment makes no
  // new ReplicaSet, and an OnDelete StatefulSet waits for its pods to be
  // deleted. "Replacing pods · 0 of 3" stood there for 15 minutes.
  it("shows no progress for a restart the workload won't roll out", () => {
    const restart: PendingRollout = { action: "restart", replicas: 3, generation: 7, at };
    const paused = { ...deploy(8, 8, { replicas: 3, updatedReplicas: 0, availableReplicas: 3 }, 3), spec: { replicas: 3, paused: true } };
    expect(rolloutProgress(paused, restart, at)).toBeUndefined();
    const onDelete = { ...deploy(8, 8, { replicas: 3, updatedReplicas: 0, readyReplicas: 3 }, 3), spec: { replicas: 3, updateStrategy: { type: "OnDelete" } } };
    expect(rolloutProgress(onDelete, restart, at)).toBeUndefined();
    // A paused Deployment still scales.
    const pausedScaling = { metadata: { generation: 4 }, spec: { replicas: 5, paused: true }, status: { observedGeneration: 4, replicas: 3, readyReplicas: 3 } };
    expect(rolloutProgress(pausedScaling, scale(5), at)?.text).toBe("Scaling to 5 · 3 of 5 ready");
  });

  it("stops when an autoscaler or someone else changes the count again", () => {
    // Scaled to 5 (generation 5), then the HPA set it back to 3 (generation 6).
    expect(rolloutProgress(deploy(6, 5, { replicas: 5, readyReplicas: 4 }, 3), scale(5), at)).toBeUndefined();
    // Our own change still on its way: the count is the old one at the old generation.
    expect(rolloutProgress(deploy(4, 4, { replicas: 3, readyReplicas: 3 }, 3), scale(5), at)).toBeDefined();
  });

  it("gives up on a change no status confirms", () => {
    expect(rolloutProgress(deploy(4, 4, { replicas: 3, readyReplicas: 3 }, 3), scale(5), at + 16 * 60_000)).toBeUndefined();
  });
});
