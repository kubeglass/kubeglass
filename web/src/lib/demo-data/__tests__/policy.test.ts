// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { policyRank } from "@/lib/policy-rank";

import { demoPolicyViolationsFor } from "../policy";

describe("policyRank", () => {
  it("puts a violation without a severity next to the ones its action matches", () => {
    const order = [
      { severity: "critical", action: "audit" },
      { severity: "high", action: "audit" },
      { severity: "", action: "deny" },
      { severity: "medium", action: "deny" },
      { severity: "", action: "warn" },
      { severity: "low", action: "deny" },
      { severity: "", action: "audit" },
      { severity: "info", action: "deny" },
    ] as const;
    const ranks = order.map((v) => policyRank(v));
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    expect(new Set(ranks).size).toBe(ranks.length);
  });
});

describe("demo policy violations", () => {
  it("filters like the server, with none for no severity", () => {
    const all = demoPolicyViolationsFor("");
    const none = demoPolicyViolationsFor("severity=none");
    expect(none.violations.length).toBeGreaterThan(0);
    expect(none.violations.every((v) => v.severity === "")).toBe(true);
    expect(all.summary.bySeverity.none).toBe(none.summary.total);
    expect(all.violations.some((v) => v.action === "audit")).toBe(true);
    const ranks = all.violations.map((v) => policyRank(v));
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
  });
});
