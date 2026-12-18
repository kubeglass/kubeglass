// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";

import { getDemoResponse } from "../../demo-data";

interface Policy { id: string; name: string; referenceCluster: string; targetClusters: string[]; schedule?: string }
interface Result { id: string; policyRef: string; timestamp: string; findings: unknown[] }

const policies = () => getDemoResponse<{ data: Policy[] }>("/api/v1/drift/policies").data;
const results = (query = "") => getDemoResponse<{ data: Result[] }>(`/api/v1/drift/results${query}`).data;

// Drift policies are KubeGlass's own, as its settings are: in the demo a
// change shows on the next read, as a debug container or a saved
// extensions file does, until the page reloads. Delete, New policy and Run
// scan said they worked while nothing changed.
describe("demo drift policies", () => {
  it("delete, create and scan as the server does", () => {
    const before = policies();
    expect(before.length).toBeGreaterThan(1);
    const gone = before.at(-1)!;
    getDemoResponse(`/api/v1/drift/policies/${gone.id}`, { method: "DELETE" });
    expect(policies().map((p) => p.id)).not.toContain(gone.id);

    const made = getDemoResponse<{ data: Policy }>("/api/v1/drift/policies", {
      method: "POST",
      body: { name: "prod-vs-dev", referenceCluster: "shopkube-prod-us-east-1", targetClusters: ["shopkube-dev-local"], enabled: true },
    }).data;
    expect(made.id).toBeTruthy();
    expect(policies().map((p) => p.name)).toContain("prod-vs-dev");

    const count = results().length;
    const scanned = getDemoResponse<{ data: Result }>(`/api/v1/drift/policies/${made.id}/run`, { method: "POST" }).data;
    expect(scanned.policyRef).toBe(made.id);
    expect(results().length).toBe(count + 1);
    expect(results()[0]!.id).toBe(scanned.id);
    expect(results(`?policyRef=${made.id}`).map((r) => r.id)).toEqual([scanned.id]);

    const adHoc = getDemoResponse<{ data: Result }>("/api/v1/drift/scan", {
      method: "POST", body: { referenceCluster: "shopkube-prod-us-east-1", targetClusters: ["shopkube-staging-us-east-1"] },
    }).data;
    expect(results()[0]!.id).toBe(adHoc.id);
    expect(results("?limit=1").map((r) => r.id)).toEqual([adHoc.id]);
  });

  it("refuses what the server refuses", () => {
    expect(() => getDemoResponse("/api/v1/drift/policies", { method: "POST", body: { name: "", referenceCluster: "x" } })).toThrow(ApiError);
    expect(() => getDemoResponse("/api/v1/drift/policies/no-such-policy/run", { method: "POST" })).toThrow(ApiError);
  });

  // As internal/api/drift_policy_handlers.go: the reference leaves the
  // targets, a policy needs another, and a schedule that doesn't parse is
  // refused with what is wrong, so the dialog's error shows in the demo too.
  const create = (body: Record<string, unknown>) => getDemoResponse<{ data: Policy }>("/api/v1/drift/policies", {
    method: "POST", body: { name: "p", referenceCluster: "shopkube-prod-us-east-1", targetClusters: ["shopkube-dev-local"], enabled: true, ...body },
  }).data;

  it("leaves the reference out of the targets, and needs another", () => {
    expect(create({ targetClusters: ["shopkube-prod-us-east-1", "shopkube-dev-local"] }).targetClusters).toEqual(["shopkube-dev-local"]);
    expect(() => create({ targetClusters: ["shopkube-prod-us-east-1"] })).toThrow("A target cluster other than the reference cluster is required");
  });

  it("drops the spaces around a schedule, as the server does", () => {
    for (const [schedule, want] of [[" @daily ", "@daily"], ["\t0 9 * * MON  ", "0 9 * * MON"], ["  ", undefined]] as const) {
      expect(create({ schedule }).schedule, schedule).toBe(want);
    }
  });

  it("refuses a schedule that doesn't parse, as the server does", () => {
    for (const ok of ["*/30 * * * *", "0 9 * * MON-FRI", "0 0 * * 7", "0 9 1 * 1", "5/15 * * * *", "0 0 ? * SUN", "0 0 1 jan,jul *", "0 9 */1 * 1", "@daily", "@yearly"]) {
      expect(() => create({ schedule: ok }), ok).not.toThrow();
    }
    // internal/drift TestValidateSchedule's.
    for (const [expr, want] of Object.entries({
      "0 9 * * FOO": `the day of week "FOO" isn't 0-7 or SUN-SAT`,
      "* * *": "has 3",
      "0 9 * * MON-FRI 1": "has 6",
      "60 * * * *": `the minute "60" isn't 0-59`,
      "0 24 * * *": `the hour "24" isn't 0-23`,
      "0 0 0 * *": `the day of month "0" isn't 1-31`,
      "0 0 * 13 *": `the month "13" isn't 1-12 or JAN-DEC`,
      "0 0 * * 8": `the day of week "8" isn't 0-7 or SUN-SAT`,
      "0 0 * * MON-FOO": `"FOO" in the day of week "MON-FOO" isn't 0-7 or SUN-SAT`,
      "*/0 * * * *": `the step in the minute "*/0" is no number above 0`,
      "*/abc * * * *": `the step in the minute "*/abc" is no number above 0`,
      "5-1 * * * *": `the minute range "5-1" starts after it ends`,
      "xyz * * * *": `the minute "xyz" isn't 0-59`,
      "0-60/5 * * * *": `"60" in the minute "0-60/5" isn't 0-59`,
      "@every 1h": "@every isn't taken; a schedule is five fields, such as */30 * * * *",
      "@every": "@every isn't taken",
      "@fortnightly": `"@fortnightly" is none of @yearly, @annually, @monthly, @weekly, @daily, @midnight and @hourly`,
      "@everyday": `"@everyday" is none of @yearly, @annually, @monthly, @weekly, @daily, @midnight and @hourly`,
    })) {
      expect(() => create({ schedule: expr }), expr).toThrow(`Schedule: `);
      expect(() => create({ schedule: expr }), expr).toThrow(want);
    }
  });
});
