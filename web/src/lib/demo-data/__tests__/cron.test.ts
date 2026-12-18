// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { demoCronJobName, demoCronLastRun, demoCronPreviousRun, lastScheduled, scheduledJobName } from "../cron";

const at = (iso: string) => Date.parse(iso);

describe("lastScheduled", () => {
  it("finds the latest time a schedule fired, in UTC", () => {
    expect(lastScheduled("0 2 * * *", at("2026-12-18T12:00:00Z"))).toBe(at("2026-12-18T02:00:00Z"));
    expect(lastScheduled("0 2 * * *", at("2026-12-18T02:00:00Z"))).toBe(at("2026-12-18T02:00:00Z"));
    expect(lastScheduled("0 2 * * *", at("2026-12-18T01:59:59Z"))).toBe(at("2026-12-17T02:00:00Z"));
    // 2026-12-18 is a Friday; the Monday before is the 14th.
    expect(lastScheduled("0 9 * * 1", at("2026-12-18T12:00:00Z"))).toBe(at("2026-12-14T09:00:00Z"));
    expect(lastScheduled("0 * * * *", at("2026-12-18T12:34:56Z"))).toBe(at("2026-12-18T12:00:00Z"));
  });

  it("reads lists, ranges, steps and Sunday as 7", () => {
    expect(lastScheduled("*/15 * * * *", at("2026-12-18T12:07:00Z"))).toBe(at("2026-12-18T12:00:00Z"));
    expect(lastScheduled("0,30 * * * *", at("2026-12-18T12:45:00Z"))).toBe(at("2026-12-18T12:30:00Z"));
    expect(lastScheduled("0 9-17/4 * * *", at("2026-12-18T16:00:00Z"))).toBe(at("2026-12-18T13:00:00Z"));
    expect(lastScheduled("0 0 * * 7", at("2026-12-18T12:00:00Z"))).toBe(at("2026-12-13T00:00:00Z"));
  });

  it("fires on either day field when both are set, as cron does", () => {
    // The 13th or a Friday: Sunday the 13th, not Friday 13 November.
    expect(lastScheduled("0 0 13 * 5", at("2026-12-17T12:00:00Z"))).toBe(at("2026-12-13T00:00:00Z"));
  });
});

describe("the demo CronJobs' runs", () => {
  it("names a Job as the CronJob controller does: the scheduled time in minutes since the epoch", () => {
    expect(scheduledJobName("daily-backup", at("2026-12-18T02:00:00Z"))).toBe("daily-backup-29959320");
    expect(demoCronJobName("daily-backup", at("2026-12-18T12:00:00Z"))).toBe("daily-backup-29959320");
  });

  it("takes a finished CronJob's last run as the one that has ended, and a running one's as the one going", () => {
    // The backup takes 4 minutes: at 02:02 the one that has ended is the day before's.
    expect(demoCronLastRun("daily-backup", at("2026-12-18T02:02:00Z"))).toBe(at("2026-12-17T02:00:00Z"));
    expect(demoCronLastRun("daily-backup", at("2026-12-18T02:05:00Z"))).toBe(at("2026-12-18T02:00:00Z"));
    // The weekly report is still running from Monday 09:00, and the one before it ran the week before.
    expect(demoCronLastRun("weekly-report", at("2026-12-18T12:00:00Z"))).toBe(at("2026-12-14T09:00:00Z"));
    expect(demoCronJobName("weekly-report", at("2026-12-18T12:00:00Z"))).toBe("weekly-report-29953980");
    expect(demoCronPreviousRun("weekly-report", at("2026-12-18T12:00:00Z"))).toBe(at("2026-12-07T09:00:00Z"));
  });
});
