// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "../demo-data";

interface Condition { type: string; status: string; lastTransitionTime?: string; lastUpdateTime?: string }
interface Deployment {
  metadata: { name: string; namespace?: string; uid: string; creationTimestamp?: string };
  status: { conditions?: Condition[] };
}
interface Summary { tone: string; state?: string; problem?: string; since?: string }

const deployments = () => getDemoResponse<{ data: Deployment[]; summaries: Record<string, Summary> }>("/api/v1/objects/apps/v1/deployments");
const minutesAgo = (iso?: string) => (iso ? Math.round((Date.now() - Date.parse(iso)) / 60_000) : undefined);

describe("demo Deployments' times", () => {
  // A server dates a Deployment by its Available condition (deploymentAt in
  // internal/status); without times the demo's search-indexer had none, and
  // Needs attention put it last instead of first.
  it("date their conditions, and their summaries by the Available one", () => {
    const res = deployments();
    const byName = (name: string) => res.data.find((d) => d.metadata.name === name)!;
    const condition = (d: Deployment, type: string) => d.status.conditions!.find((c) => c.type === type)!;

    const indexer = byName("search-indexer");
    expect(condition(indexer, "Available")).toMatchObject({ status: "False" });
    expect(minutesAgo(condition(indexer, "Available").lastTransitionTime)).toBe(5);
    expect(res.summaries[indexer.metadata.uid]).toMatchObject({ tone: "error", problem: "Unavailable" });
    expect(res.summaries[indexer.metadata.uid]?.since).toBe(condition(indexer, "Available").lastTransitionTime);

    // Below its minimum since its pod, made 50 minutes ago, started crashing.
    const notifications = byName("notification-svc");
    expect(minutesAgo(res.summaries[notifications.metadata.uid]?.since)).toBe(50);

    // Available since it was made, as one that never went below its minimum is.
    const gateway = byName("api-gateway");
    expect(res.summaries[gateway.metadata.uid]).toMatchObject({ tone: "ok", state: "Available" });
    expect(res.summaries[gateway.metadata.uid]?.since).toBe(gateway.metadata.creationTimestamp);

    for (const d of res.data) {
      for (const c of d.status.conditions ?? []) {
        expect(c.lastTransitionTime, `${d.metadata.name} ${c.type}`).toBeTruthy();
        expect(c.lastUpdateTime, `${d.metadata.name} ${c.type}`).toBeTruthy();
      }
    }
  });

  it("put search-indexer, the newest error, first in Needs attention, as the server sorts them", () => {
    const rows = getDemoResponse<{ data: { name: string; summary: Summary }[] }>("/api/v1/problems").data;
    const errors = rows.filter((r) => r.summary.tone === "error");
    expect(errors[0]?.name).toBe("search-indexer");
    const times = errors.map((r) => r.summary.since);
    expect(times.every(Boolean), JSON.stringify(errors.map((r) => [r.name, r.summary.since]))).toBe(true);
    expect([...times].sort().reverse()).toEqual(times);
  });
});
