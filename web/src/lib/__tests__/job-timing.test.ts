// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { jobTiming } from "@/lib/job-timing";

const start = "2026-10-11T10:00:00Z";
const at = (s: number) => new Date(Date.parse(start) + s * 1000).toISOString();

describe("jobTiming", () => {
  it("ends a failed Job's run at its Failed condition, which is all it has", () => {
    const job = { status: { startTime: start, conditions: [{ type: "Failed", status: "True", lastTransitionTime: at(13) }] } };
    expect(jobTiming(job, Date.parse(at(430)))).toEqual({ state: "failed", ms: 13_000 });
  });

  it("ends a finished Job's run at its completion time", () => {
    const job = { status: { startTime: start, completionTime: at(95), conditions: [{ type: "Complete", status: "True", lastTransitionTime: at(96) }] } };
    expect(jobTiming(job)).toEqual({ state: "complete", ms: 95_000 });
  });

  it("counts to now while it runs, and says nothing before it starts", () => {
    expect(jobTiming({ status: { startTime: start } }, Date.parse(at(60)))).toEqual({ state: "running", ms: 60_000 });
    expect(jobTiming({ status: {} })).toBeUndefined();
  });
});
