// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { findFlaky } from "../flaky";

const findFlakyList = (...args: Parameters<typeof findFlaky>) => findFlaky(...args).workloads;

const NOW = Date.parse("2026-10-03T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function pod(name: string, opts: { restarts?: number; lastExit?: { reason?: string; exitCode?: number; minutesAgo: number }; ageDays?: number; waiting?: string; owner?: string } = {}) {
  const hash = "5d8f7c9b6d";
  return {
    metadata: {
      name, namespace: "shop", creationTimestamp: ago((opts.ageDays ?? 2) * 1440),
      labels: { "pod-template-hash": hash },
      ownerReferences: [{ kind: "ReplicaSet", name: `${opts.owner ?? "api"}-${hash}`, controller: true }],
    },
    spec: { containers: [{ name: "app" }] },
    status: {
      phase: "Running",
      conditions: [{ type: "Ready", status: opts.waiting ? "False" : "True" }],
      containerStatuses: [{
        name: "app",
        ready: !opts.waiting,
        restartCount: opts.restarts ?? 0,
        state: opts.waiting ? { waiting: { reason: opts.waiting } } : { running: { startedAt: ago(5) } },
        ...(opts.lastExit ? { lastState: { terminated: { reason: opts.lastExit.reason, exitCode: opts.lastExit.exitCode, finishedAt: ago(opts.lastExit.minutesAgo) } } } : {}),
      }],
    },
  };
}

const unhealthy = (podName: string, count: number, minutesAgo: number, message = "Readiness probe failed: HTTP probe failed with statuscode: 503") => ({
  reason: "Unhealthy", message, count, lastSeen: ago(minutesAgo),
  involvedObject: { kind: "Pod", name: podName, namespace: "shop" },
});

describe("findFlaky", () => {
  it("finds a running pod that restarted today, under its Deployment", () => {
    const [w, ...rest] = findFlakyList([pod("api-5d8f7c9b6d-a", { restarts: 6, lastExit: { reason: "OOMKilled", exitCode: 137, minutesAgo: 90 } })], [], NOW);
    expect(rest).toEqual([]);
    expect(w).toMatchObject({ kind: "Deployment", name: "api", restarts: 6, perDay: 3, inProblems: false, lastExit: { reason: "OOMKilled", exitCode: 137, container: "app" } });
  });

  it("leaves out pods whose last restart was days ago", () => {
    expect(findFlakyList([pod("api-5d8f7c9b6d-a", { restarts: 2, lastExit: { reason: "Error", exitCode: 1, minutesAgo: 3 * 1440 }, ageDays: 10 })], [], NOW)).toEqual([]);
  });

  it("counts recent probe failures, even with no restarts, and ignores old ones", () => {
    const pods = [pod("api-5d8f7c9b6d-a"), pod("web-5d8f7c9b6d-b", { owner: "web" })];
    const got = findFlakyList(pods, [unhealthy("api-5d8f7c9b6d-a", 37, 2), unhealthy("web-5d8f7c9b6d-b", 4, 120)], NOW);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ name: "api", probeFailures: 37, probeMessage: expect.stringContaining("statuscode: 503") });
  });

  it("marks a workload whose state is also a problem", () => {
    const got = findFlakyList([pod("api-5d8f7c9b6d-a", { restarts: 40, waiting: "CrashLoopBackOff", lastExit: { reason: "Error", exitCode: 1, minutesAgo: 1 } })], [], NOW);
    expect(got[0]?.inProblems).toBe(true);
  });

  it("puts the workload that restarts most often first", () => {
    const got = findFlakyList([
      pod("api-5d8f7c9b6d-a", { restarts: 2, ageDays: 2, lastExit: { minutesAgo: 30, exitCode: 1 } }),
      pod("web-5d8f7c9b6d-a", { owner: "web", restarts: 9, ageDays: 1, lastExit: { minutesAgo: 30, exitCode: 1 } }),
    ], [], NOW);
    expect(got.map((w) => w.name)).toEqual(["web", "api"]);
  });

  it("leaves out pods that restarted only because their node did", () => {
    const onNode = (p: ReturnType<typeof pod>, node: string) => ({ ...p, spec: { ...p.spec, nodeName: node } });
    const reboot = { reason: "Error", exitCode: 255, minutesAgo: 120 };
    const pods = [
      onNode(pod("api-5d8f7c9b6d-a", { restarts: 2, lastExit: reboot, ageDays: 30 }), "n1"),
      onNode(pod("web-5d8f7c9b6d-a", { owner: "web", restarts: 2, lastExit: reboot, ageDays: 30 }), "n1"),
      onNode(pod("db-5d8f7c9b6d-a", { owner: "db", restarts: 3, lastExit: reboot, ageDays: 30 }), "n1"),
      // On another node at the same time, on its own: a real restart.
      onNode(pod("cache-5d8f7c9b6d-a", { owner: "cache", restarts: 1, lastExit: reboot, ageDays: 30 }), "n2"),
    ];
    const got = findFlaky(pods, [], NOW);
    expect(got.workloads.map((w) => w.name)).toEqual(["cache"]);
    expect(got.nodeRestartOnly).toBe(3);
  });

  // Ten replicas crashing in step on one node are the workload, not the node.
  it("keeps replicas of one workload that stopped in the same minute", () => {
    const onNode = (p: ReturnType<typeof pod>) => ({ ...p, spec: { ...p.spec, nodeName: "n1" } });
    const crash = { reason: "Error", exitCode: 1, minutesAgo: 3 };
    const pods = Array.from({ length: 10 }, (_, i) => onNode(pod(`boom-5d8f7c9b6d-${i}`, { owner: "boom", restarts: 4, lastExit: crash })));
    const got = findFlaky(pods, [], NOW);
    expect(got.workloads).toHaveLength(1);
    expect(got.workloads[0]).toMatchObject({ name: "boom", restarts: 40 });
    expect(got.nodeRestartOnly).toBe(0);
  });
});
