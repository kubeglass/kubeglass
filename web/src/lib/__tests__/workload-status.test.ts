// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { daemonSetStatus, deploymentStatus, statefulSetStatus, workloadHealth } from "@/lib/workload-status";

describe("deploymentStatus", () => {
  it("is Available when every replica is updated and ready", () => {
    expect(deploymentStatus({ spec: { replicas: 3 }, status: { readyReplicas: 3, updatedReplicas: 3 } })).toBe("Available");
  });

  it("is Progressing while a rollout replaces pods", () => {
    expect(deploymentStatus({ spec: { replicas: 3 }, status: { readyReplicas: 3, updatedReplicas: 1 } })).toBe("Progressing");
  });

  it("is NotReady when the current pods aren't ready", () => {
    expect(deploymentStatus({ spec: { replicas: 2 }, status: { readyReplicas: 0, updatedReplicas: 2 } })).toBe("NotReady");
  });

  it("is Progressing while new pods start, before the rollout is done", () => {
    expect(deploymentStatus({
      spec: { replicas: 2 },
      status: { readyReplicas: 0, updatedReplicas: 2, conditions: [{ type: "Progressing", reason: "ReplicaSetUpdated" }] },
    })).toBe("Progressing");
  });

  it("is StatefulSet and DaemonSet Ready when nothing is meant to run", () => {
    expect(statefulSetStatus({ spec: { replicas: 0 }, status: {} })).toBe("Ready");
    expect(statefulSetStatus({ spec: { replicas: 3 }, status: { readyReplicas: 1 } })).toBe("Progressing");
    expect(daemonSetStatus({ status: { desiredNumberScheduled: 0, numberReady: 0 } })).toBe("Ready");
    expect(daemonSetStatus({ status: { desiredNumberScheduled: 2, numberReady: 0 } })).toBe("NotReady");
  });

  it("is Degraded once the rollout passed its deadline, whatever the counts", () => {
    expect(deploymentStatus({
      spec: { replicas: 2 },
      status: { readyReplicas: 2, updatedReplicas: 1, conditions: [{ type: "Progressing", reason: "ProgressDeadlineExceeded" }] },
    })).toBe("Degraded");
  });

  it("treats a Deployment scaled to zero as Available", () => {
    expect(deploymentStatus({ spec: { replicas: 0 }, status: {} })).toBe("Available");
  });
});

describe("workloadHealth", () => {
  it("judges pods by their problem, not their phase", () => {
    expect(workloadHealth({ kind: "Pod", status: "ContainerCreating", problem: "" })).toBe("ok");
    expect(workloadHealth({ kind: "Pod", status: "Running", problem: "CrashLoop" })).toBe("error");
    expect(workloadHealth({ kind: "Pod", status: "Running", problem: "NotReady" })).toBe("warning");
  });

  it("judges other kinds by their status", () => {
    expect(workloadHealth({ kind: "Deployment", status: "Available" })).toBe("ok");
    expect(workloadHealth({ kind: "Deployment", status: "Degraded" })).toBe("error");
    expect(workloadHealth({ kind: "Deployment", status: "Progressing" })).toBe("warning");
    expect(workloadHealth({ kind: "CronJob", status: "Suspended" })).toBe("ok");
    expect(workloadHealth({ kind: "Job", status: "Failed" })).toBe("error");
  });
});
