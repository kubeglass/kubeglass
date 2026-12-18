// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

// Shared with internal/podstatus/podstatus_test.go so both sides agree.
import shared from "../../../../internal/podstatus/testdata/cases.json";
import { type PodLike, podStatus, type PodStatusSummary, podSummary } from "../pod-status";

const file = shared as unknown as { now: string; cases: { name: string; pod: PodLike; want: Omit<PodStatusSummary, "message"> }[] };

describe("podStatus", () => {
  const now = Date.parse(file.now);
  it.each(file.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const { message: _message, ...got } = podStatus(c.pod, now);
    const want = { ...c.want, problem: c.want.problem ?? "" };
    if (!want.container) delete want.container;
    expect(got).toEqual(want);
  });

  it("keeps the cluster's explanation", () => {
    const pending = file.cases.find((c) => c.name === "unschedulable")!;
    expect(podStatus(pending.pod, now).message).toBe("0/1 nodes are available: 1 Insufficient cpu.");
  });
});

describe("podSummary", () => {
  const base = { metadata: {}, spec: { containers: [{ name: "app" }] } };
  it("gives a crash-looping pod the server's error tone, state and container", () => {
    const s = podSummary({
      ...base,
      status: { phase: "Running", containerStatuses: [{ name: "app", ready: false, restartCount: 5, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off" } }, lastState: { terminated: { exitCode: 1 } } }] },
    });
    expect(s).toMatchObject({ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "app", ready: "0/1", restarts: 5 });
  });
  it("reads a ready pod as ok, a starting one as in progress and a finished one as neutral", () => {
    expect(podSummary({ ...base, status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, state: { running: {} } }] } }).tone).toBe("ok");
    expect(podSummary({ ...base, status: { phase: "Pending" } }, Date.now()).tone).toBe("progress");
    expect(podSummary({ ...base, status: { phase: "Succeeded", containerStatuses: [{ name: "app", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } }).tone).toBe("neutral");
  });
  it("keeps a finished pod's tone while it is deleted, and names the finalizers that hold it", () => {
    const now = Date.parse("2026-10-01T12:00:00Z");
    const done = { phase: "Succeeded", containerStatuses: [{ name: "app", state: { terminated: { exitCode: 0, reason: "Completed" } } }] };
    const deleting = (at: string) => ({ ...base, metadata: { deletionTimestamp: at, finalizers: ["example.com/hold"] }, status: done });
    expect(podSummary(deleting("2026-10-01T11:59:00Z"), now)).toMatchObject({ tone: "neutral", state: "Completed" });
    expect(podSummary(deleting("2026-10-01T11:00:00Z"), now)).toMatchObject({ tone: "warn", problem: "StuckDeleting", message: "Finalizers: example.com/hold" });
    // Only the finalizers that may hold it for good, as its header names them.
    const tracked = { ...base, metadata: { deletionTimestamp: "2026-10-01T11:00:00Z", finalizers: ["batch.kubernetes.io/job-tracking"] }, status: done };
    expect(podSummary(tracked, now)).toMatchObject({ problem: "StuckDeleting" });
    expect(podSummary(tracked, now).message).toBeUndefined();
  });
  // Its deletionTimestamp is the end of its grace period already: the grace counted twice.
  it("calls a pod stuck 5 minutes past the end of its grace period", () => {
    const now = Date.parse("2026-10-01T12:00:00Z");
    const graceful = (at: string) => ({ ...base, metadata: { deletionTimestamp: at, deletionGracePeriodSeconds: 600 }, status: { phase: "Running" } });
    expect(podSummary(graceful("2026-10-01T11:54:00Z"), now)).toMatchObject({ problem: "StuckDeleting" });
    expect(podSummary(graceful("2026-10-01T11:56:00Z"), now).problem).toBeUndefined();
  });
});
