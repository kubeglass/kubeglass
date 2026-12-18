// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How long a Job ran. A Job that succeeded has a completionTime; one that
 * failed has none, only its Failed condition, so a failed Job's duration
 * ends when that condition turned true instead of growing for ever.
 */

interface JobLike {
  status?: {
    startTime?: string;
    completionTime?: string;
    conditions?: { type?: string; status?: string; lastTransitionTime?: string }[];
  };
}

export interface JobTiming {
  state: "running" | "complete" | "failed";
  /** From the start to the end, or to now while it runs. */
  ms: number;
}

/** The Job's run, or undefined before it started. */
export function jobTiming(job: JobLike, now = Date.now()): JobTiming | undefined {
  const start = Date.parse(job.status?.startTime ?? "");
  if (Number.isNaN(start)) return undefined;
  const done = (type: string) => job.status?.conditions?.find((c) => c.type === type && c.status === "True");
  const failed = done("Failed");
  const complete = done("Complete");
  const endAt = job.status?.completionTime ?? complete?.lastTransitionTime ?? failed?.lastTransitionTime;
  const end = Date.parse(endAt ?? "");
  if (Number.isNaN(end)) return { state: "running", ms: Math.max(0, now - start) };
  return { state: failed && !job.status?.completionTime ? "failed" : "complete", ms: Math.max(0, end - start) };
}
