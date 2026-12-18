// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { containerRun } from "@/components/logs/log-model";
import { leadingTime, withoutLeadingTime } from "@/lib/log-utils";

const now = Date.parse("2026-10-04T12:00:00Z");
const stopped = (minutesAgo: number) => ({ reason: "Error", exitCode: 1, finishedAt: new Date(now - minutesAgo * 60_000).toISOString() });

describe("containerRun", () => {
  it("reads a waiting container's current logs as the run that stopped", () => {
    const run = containerRun({ name: "app", state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: stopped(2) } }, now);
    expect(run).toMatchObject({ currentIsStopped: true, waiting: true, preferPrevious: false, stopped: { exitCode: 1 } });
  });

  it("opens on the run before when a running container stopped minutes ago", () => {
    expect(containerRun({ name: "app", state: { running: {} }, lastState: { terminated: stopped(3) } }, now))
      .toMatchObject({ currentIsStopped: false, preferPrevious: true });
  });

  it("stays on the current run when the last stop was long ago", () => {
    expect(containerRun({ name: "app", state: { running: {} }, lastState: { terminated: stopped(600) } }, now))
      .toMatchObject({ currentIsStopped: false, preferPrevious: false });
  });

  it("treats a finished container's logs as its only run", () => {
    expect(containerRun({ name: "job", state: { terminated: { reason: "Completed", exitCode: 0 } } }, now))
      .toMatchObject({ currentIsStopped: true, waiting: false, preferPrevious: false });
  });

  it("has nothing to say about a container that never stopped", () => {
    expect(containerRun({ name: "app", state: { running: {} } }, now)).toEqual({ currentIsStopped: false, waiting: false, preferPrevious: false });
    expect(containerRun(undefined, now)).toEqual({ currentIsStopped: false, waiting: false, preferPrevious: false });
  });
});

describe("leading times", () => {
  it("finds and drops the time a program wrote at the start of a line", () => {
    expect(leadingTime("2026-10-04T10:00:01.123Z INFO up")?.toISOString()).toBe("2026-10-04T10:00:01.123Z");
    expect(leadingTime("2026-10-04 10:00:01,500 INFO up")).toBeInstanceOf(Date);
    expect(withoutLeadingTime("[2026-10-04T10:00:01+02:00] INFO up")).toBe("INFO up");
    expect(leadingTime("INFO up")).toBeUndefined();
    expect(withoutLeadingTime("INFO 2026-10-04T10:00:01Z")).toBe("INFO 2026-10-04T10:00:01Z");
  });
});
