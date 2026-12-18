// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - when the demo's CronJobs last ran and what their Jobs are
 * called, worked out as the CronJob controller does it: from the schedule,
 * in UTC (none of them sets spec.timeZone), and the time now. A Job the
 * controller makes is named after its CronJob and the scheduled time in
 * minutes since the Unix epoch (getJobName in pkg/controller/cronjob).
 * Nothing here imports the app, so the e2e specs can name a demo Job.
 */

/** The demo's CronJobs: where they are, when they run and how long a run takes. */
export const DEMO_CRONJOBS = {
  "daily-backup": { namespace: "production", schedule: "0 2 * * *", runMinutes: 4 },
  "hourly-health-check": { namespace: "monitoring", schedule: "0 * * * *", runMinutes: 1 },
  // Its runs take hours; the one started by the last schedule is still running.
  "weekly-report": { namespace: "staging", schedule: "0 9 * * 1", runMinutes: 190, running: true },
} as const;

export type DemoCronJobName = keyof typeof DEMO_CRONJOBS;

const MINUTE = 60_000;

/** Whether a cron field (a number, a list, a range, a step or *) allows the value. */
function fieldAllows(field: string, value: number, min: number): boolean {
  return field.split(",").some((part) => {
    const [range = "*", stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    let from = min;
    let to = Number.MAX_SAFE_INTEGER;
    if (range !== "*") {
      const [a, b] = range.split("-");
      from = Number(a);
      to = b === undefined ? (stepText ? Number.MAX_SAFE_INTEGER : from) : Number(b);
    }
    return value >= from && value <= to && (value - from) % step === 0;
  });
}

/** Whether a five-field schedule fires at the start of the UTC minute t. */
function fires(fields: string[], t: Date): boolean {
  const [minute = "*", hour = "*", dom = "*", month = "*", dow = "*"] = fields;
  if (!fieldAllows(minute, t.getUTCMinutes(), 0) || !fieldAllows(hour, t.getUTCHours(), 0) || !fieldAllows(month, t.getUTCMonth() + 1, 1)) return false;
  const day = fieldAllows(dom, t.getUTCDate(), 1);
  const weekday = fieldAllows(dow, t.getUTCDay(), 0) || (t.getUTCDay() === 0 && fieldAllows(dow, 7, 0));
  // As cron reads them: with both day fields set, either one matching is enough.
  if (dom !== "*" && dow !== "*") return day || weekday;
  return day && weekday;
}

/** The latest time at or before `at` (ms since the epoch) that the schedule fires, searching back up to a year. */
export function lastScheduled(schedule: string, at: number): number {
  const fields = schedule.trim().split(/\s+/);
  let t = Math.floor(at / MINUTE) * MINUTE;
  for (let i = 0; i <= 366 * 1440; i++, t -= MINUTE) {
    if (fires(fields, new Date(t))) return t;
  }
  throw new Error(`schedule "${schedule}" doesn't fire in the year before ${new Date(at).toISOString()}`);
}

/**
 * When a demo CronJob's latest run was scheduled, as of `now`: the last
 * schedule time one that has finished started by, or, for one whose run is
 * still going, the last one a minute or more ago.
 */
export function demoCronLastRun(name: DemoCronJobName, now: number): number {
  const cron = DEMO_CRONJOBS[name];
  const lag = "running" in cron && cron.running ? 1 : cron.runMinutes;
  return lastScheduled(cron.schedule, now - lag * MINUTE);
}

/** The run scheduled before the latest one. */
export function demoCronPreviousRun(name: DemoCronJobName, now: number): number {
  return lastScheduled(DEMO_CRONJOBS[name].schedule, demoCronLastRun(name, now) - MINUTE);
}

/** The name the CronJob controller gives the Job it makes for a scheduled time: the CronJob's, a dash and the time in minutes since the epoch. */
export function scheduledJobName(cronJob: string, scheduled: number): string {
  return `${cronJob}-${Math.floor(scheduled / MINUTE)}`;
}

/** The demo CronJob's latest Job, as of `now`. */
export function demoCronJobName(name: DemoCronJobName, now: number): string {
  return scheduledJobName(name, demoCronLastRun(name, now));
}
