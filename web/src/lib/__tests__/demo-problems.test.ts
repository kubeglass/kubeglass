// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "../demo-data";
import { switchDemoContext } from "../demo-data/connect";

interface Problems {
  data: {
    kind: string;
    namespace?: string;
    name: string;
    summary: { problem?: string; state?: string; tone: string };
    from?: { kind: string; name: string };
    also?: { summary: { problem?: string }; object?: { kind: string; name: string } }[];
    alerts?: { name: string; tone: string }[];
    change?: { kind: string; name: string };
  }[];
  alerts: { name: string; tone: string; namespace?: string }[];
}

interface Events {
  data: { involvedObject: { kind: string; name: string } }[];
}

describe("demo problems", () => {
  it("gives each object one row, with its pod's alert, its broken Service and the change before", () => {
    const res = getDemoResponse<Problems>("/api/v1/problems");
    const rows = res.data.filter((r) => r.name === "notification-svc");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "Deployment", namespace: "production", summary: { problem: "CrashLoop", tone: "error" },
      from: { kind: "Pod", name: "notification-svc-8f7e6d5c4-kl012" },
      alerts: [{ name: "KubePodCrashLooping", tone: "error" }],
      also: [{ summary: { problem: "NoReadyEndpoints" }, object: { kind: "Service", name: "notification-svc" } }],
      change: { kind: "Deployment", name: "notification-svc" },
    });
    expect(res.data.some((r) => r.summary.problem === "AlertFiring" && r.summary.state === "KubePodCrashLooping")).toBe(false);
    expect(res.alerts.map((a) => a.name)).toEqual(["KubePersistentVolumeFillingUp"]);
    // info alerts don't need attention
    expect(res.data.some((r) => r.summary.state === "CPUThrottlingHigh")).toBe(false);
  });

  it("has an autoscaler that can't read its metrics, as its application's problem", () => {
    const res = getDemoResponse<Problems>("/api/v1/problems?namespace=production");
    expect(res.data.filter((r) => r.kind === "HorizontalPodAutoscaler")).toMatchObject([
      { name: "user-service", namespace: "production", summary: { problem: "HPAUnable", state: "Degraded", tone: "error" } },
    ]);
  });

  it("keeps only the namespace's alerts", () => {
    const res = getDemoResponse<Problems>("/api/v1/problems?namespace=staging");
    expect(res.alerts).toEqual([]);
    expect(res.data.every((r) => r.namespace === "staging")).toBe(true);
  });
});

describe("demo clusters", () => {
  interface ContextProblems { context: string; reachable: boolean; counts: { error: number; warn: number } }
  interface Fleet { clusters: { context: string; status: string; podCount: number }[] }
  const count = (p: Problems) => p.data.length + p.alerts.length;

  it("each say about themselves what the cluster list says about them", () => {
    const table = getDemoResponse<ContextProblems[]>("/api/v1/contexts/problems");
    const fleet = getDemoResponse<{ data: Fleet }>("/api/v1/fleet/health").data;
    try {
      for (const row of table.filter((r) => r.reachable)) {
        switchDemoContext(row.context);
        const own = getDemoResponse<Problems>("/api/v1/problems");
        expect(row.counts.error + row.counts.warn, row.context).toBe(count(own));
        const probe = fleet.clusters.find((c) => c.context === row.context);
        expect(probe?.status === "healthy", row.context).toBe(count(own) === 0);
      }
    } finally {
      switchDemoContext("shopkube-prod-us-east-1");
    }
  });

  it("are quieter away from the first: staging keeps its own namespace's problems, Europe has none", () => {
    try {
      switchDemoContext("shopkube-staging-us-east-1");
      const staging = getDemoResponse<Problems>("/api/v1/problems");
      expect(staging.data.length).toBeGreaterThan(0);
      expect(staging.data.every((r) => r.namespace === "staging")).toBe(true);
      switchDemoContext("shopkube-prod-eu-west-1");
      expect(count(getDemoResponse<Problems>("/api/v1/problems"))).toBe(0);
    } finally {
      switchDemoContext("shopkube-prod-us-east-1");
    }
  });
});

describe("demo events", () => {
  it("includes the pods' events for a Deployment when asked", () => {
    const own = getDemoResponse<Events>("/api/v1/events?namespace=production&involvedKind=Deployment&involvedName=notification-svc");
    const owned = getDemoResponse<Events>("/api/v1/events?namespace=production&involvedKind=Deployment&involvedName=notification-svc&includeOwned=true");
    expect(own.data).toEqual([]);
    expect(owned.data.length).toBeGreaterThan(0);
    expect(owned.data.every((e) => e.involvedObject.kind === "Pod" && e.involvedObject.name.startsWith("notification-svc-"))).toBe(true);
  });
});

describe("demo pod files", () => {
  const pod = "/api/v1/namespaces/production/pods/api-gateway-7b9f4c6d8-kp7mn/files";

  it("lists a directory and reads a file, as the files API answers", () => {
    const root = getDemoResponse<{ data: { name: string; type: string }[] }>(`${pod}?path=%2F&container=api-gateway`);
    expect(root.data.map((e) => e.name)).toContain("app");
    const file = getDemoResponse<{ data: { content: string } }>(`${pod}/content?path=%2Fapp%2Fconfig.yaml&container=api-gateway`);
    expect(file.data.content).toContain("service: api-gateway");
  });

  it("says a path that isn't there is not found", () => {
    expect(() => getDemoResponse(`${pod}?path=%2Fnope&container=api-gateway`)).toThrow(/no such file/);
  });
});
