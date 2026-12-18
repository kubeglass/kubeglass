// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Job, StatefulSet or DaemonSet got one check, its own warning events,
 * which passed once they had expired (an hour by default): a failed Job
 * read "1 passed" under its "Job failed" banner.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, getText: vi.fn(async () => ""), post: vi.fn() } }));
vi.mock("../types", async (orig) => ({ ...(await orig<Record<string, unknown>>()), delay: async () => {} }));

import { TroubleshootPanel } from "../TroubleshootPanel";
import { jobState } from "../workload-steps";

let pods: unknown[] = [];
const owned = (kind: string, owner: string, name: string, status: Record<string, unknown>) => ({
  metadata: { name, namespace: "shop", ownerReferences: [{ kind, name: owner, uid: "u" }] },
  spec: { containers: [{ name: "app" }] },
  status,
});
const crashLooping = { phase: "Running", containerStatuses: [{ name: "app", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container" } } }] };
const running = { phase: "Running", conditions: [{ type: "Ready", status: "True" }], containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] };
const failedPod = { phase: "Failed", containerStatuses: [{ name: "app", ready: false, restartCount: 0, state: { terminated: { reason: "Error", exitCode: 1 } } }] };
const succeededPod = { phase: "Succeeded", containerStatuses: [{ name: "app", ready: false, restartCount: 0, state: { terminated: { reason: "Completed", exitCode: 0 } } }] };

/** The steps once the run has ended, by title. */
async function checks(kind: string, name: string, resource: Record<string, unknown>) {
  render(<TroubleshootPanel resourceKind={kind} resourceName={name} namespace="shop" resource={resource} />);
  const list = await screen.findByRole("list", { name: "Diagnostic steps" });
  await waitFor(() => expect(screen.getByRole("button", { name: "Run the checks again" })).toBeEnabled());
  // Passed checks fold away once the run ends.
  const more = screen.queryByRole("button", { name: /Show \d+ passed check/ });
  if (more) fireEvent.click(more);
  // A step's name is its icon's label, its title and its description.
  const button = (title: string) => within(list).getByRole("button", { name: new RegExp(` ${title} `) });
  return {
    status: (title: string) => button(title).querySelector("svg")?.getAttribute("aria-label"),
    /** Every step's detail, opened. */
    text: () => {
      for (const b of within(list).queryAllByRole("button", { expanded: false })) fireEvent.click(b);
      return list.textContent ?? "";
    },
  };
}

const failedJob = {
  kind: "Job",
  metadata: { name: "failing-job", namespace: "shop" },
  spec: { backoffLimit: 1, completions: 1, selector: { matchLabels: { "job-name": "failing-job" } } },
  status: { failed: 2, conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", message: "Job has reached the specified backoff limit" }] },
};

describe("the Checks of a Job, StatefulSet and DaemonSet", () => {
  beforeEach(() => {
    pods = [];
    get.mockReset();
    get.mockImplementation((path: string) => Promise.resolve({ data: path.endsWith("/pods") ? pods : [] }));
  });

  it("fail a failed Job with its reason, and say its pods are gone", async () => {
    const c = await checks("job", "failing-job", failedJob);
    expect(c.status("Job status")).toBe("Failed");
    expect(c.text()).toContain("The Job failed (BackoffLimitExceeded): Job has reached the specified backoff limit");
    expect(c.text()).toContain("0 running, 0 succeeded, 2 failed; the backoff limit is 1.");
    expect(c.status("Pod status")).toBe("Warning");
    expect(c.text()).toContain("The Job counted 2 finished pods, but none is left: they were removed, and their logs with them.");
    expect(c.status("Events")).toBe("Passed");
    expect(screen.getByText("1 failed")).toBeInTheDocument();
  });

  // The page's Pods card has the namespace's pods already.
  it("read the pods the page gives them, without listing them again", async () => {
    const readPods = vi.fn(async () => [owned("StatefulSet", "db", "db-0", running)]);
    render(<TroubleshootPanel resourceKind="statefulset" resourceName="db" namespace="shop" readPods={readPods} resource={{ kind: "StatefulSet", metadata: { name: "db" }, spec: { replicas: 1 }, status: { readyReplicas: 1 } }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Run the checks again" })).toBeEnabled());
    expect(readPods).toHaveBeenCalled();
    expect(get.mock.calls.some(([path]) => String(path).endsWith("/pods"))).toBe(false);
  });

  it("name a Job's failed pod and how it ended", async () => {
    pods = [owned("Job", "failing-job", "failing-job-x7k2p", failedPod)];
    const c = await checks("job", "failing-job", failedJob);
    expect(c.status("Pod status")).toBe("Failed");
    expect(c.text()).toContain("failing-job-x7k2p: Error (exit code 1)");
  });

  it("pass a Job that completed", async () => {
    const done = { kind: "Job", metadata: { name: "once" }, spec: { completions: 1 }, status: { succeeded: 1, conditions: [{ type: "Complete", status: "True" }] } };
    pods = [owned("Job", "once", "once-abc", { phase: "Succeeded", containerStatuses: [{ name: "app", ready: false, restartCount: 0, state: { terminated: { reason: "Completed", exitCode: 0 } } }] })];
    const c = await checks("job", "once", done);
    expect(c.status("Job status")).toBe("Passed");
    expect(c.status("Pod status")).toBe("Passed");
  });

  // Under its backoff limit a failed pod is a retry: the card failed a Job that completed on its second try.
  it("pass a Job that completed after a retry, saying a pod failed first", async () => {
    pods = [owned("Job", "flaky", "flaky-a", failedPod), owned("Job", "flaky", "flaky-b", succeededPod)];
    const c = await checks("job", "flaky", { kind: "Job", metadata: { name: "flaky" }, spec: { backoffLimit: 6, completions: 1 }, status: { succeeded: 1, failed: 1, conditions: [{ type: "Complete", status: "True" }] } });
    expect(c.status("Job status")).toBe("Passed");
    expect(c.status("Pod status")).toBe("Passed");
    expect(c.text()).toContain("2 pods: 0 running, 1 succeeded, 1 failed:");
    expect(c.text()).toContain("1 pod failed and was retried before the Job completed.");
    expect(c.text()).not.toContain("0 ready");
  });

  // The Overview runs the Checks at once for a Job that looks unwell, which a retry that completed isn't.
  it("tell a Job that completed after a retry from one that failed or is retrying", () => {
    const job = (status: Record<string, unknown>) => ({ kind: "Job", spec: {}, status });
    expect(jobState(job({ failed: 1, succeeded: 1, conditions: [{ type: "Complete", status: "True" }] })).state).toBe("complete");
    expect(jobState(job({ failed: 2, conditions: [{ type: "Failed", status: "True" }] })).state).toBe("failed");
    expect(jobState(job({ failed: 1, active: 1 })).state).toBe("retrying");
    expect(jobState(job({ active: 1 })).state).toBe("running");
  });

  it("warn while a Job retries under its backoff limit", async () => {
    pods = [owned("Job", "flaky", "flaky-a", failedPod), owned("Job", "flaky", "flaky-b", running)];
    const c = await checks("job", "flaky", { kind: "Job", metadata: { name: "flaky" }, spec: { backoffLimit: 6 }, status: { active: 1, failed: 1 } });
    expect(c.status("Job status")).toBe("Warning");
    expect(c.status("Pod status")).toBe("Warning");
  });

  // Kubernetes 1.31 sets these before Failed and Complete, while the Job's pods stop.
  it("read FailureTarget and SuccessCriteriaMet as failed and completed", async () => {
    let c = await checks("job", "j", { kind: "Job", metadata: { name: "j" }, spec: {}, status: { failed: 2, conditions: [{ type: "FailureTarget", status: "True", reason: "BackoffLimitExceeded" }] } });
    expect(c.status("Job status")).toBe("Failed");
    // No message: no colon after the reason.
    expect(c.text()).toContain("The Job failed (BackoffLimitExceeded).");
    document.body.innerHTML = "";
    c = await checks("job", "j", { kind: "Job", metadata: { name: "j" }, spec: {}, status: { succeeded: 1, conditions: [{ type: "SuccessCriteriaMet", status: "True" }] } });
    expect(c.status("Job status")).toBe("Passed");
  });

  // With a limit per index the Job-wide backoffLimit is the API's default, 2147483647.
  it("give a Job's backoff limit per index", async () => {
    const c = await checks("job", "j", { kind: "Job", metadata: { name: "j" }, spec: { backoffLimit: 2147483647, backoffLimitPerIndex: 2, completionMode: "Indexed" }, status: { active: 1 } });
    expect(c.text()).toContain("the backoff limit is 2 per index.");
    expect(c.text()).not.toContain("2147483647");
  });

  // A quota, an admission webhook or a missing ServiceAccount stops a Job from making pods; that passed.
  it("warn when a Job that hasn't finished has no pods, and pass a suspended one", async () => {
    let c = await checks("job", "stuck", { kind: "Job", metadata: { name: "stuck" }, spec: { completions: 1 }, status: {} });
    expect(c.status("Pod status")).toBe("Warning");
    expect(c.text()).toContain("The Job has no pods yet. Its events say why, such as a ResourceQuota or an admission webhook that refused them.");
    document.body.innerHTML = "";
    c = await checks("job", "stuck", { kind: "Job", metadata: { name: "stuck" }, spec: { suspend: true }, status: {} });
    expect(c.status("Pod status")).toBe("Passed");
  });

  // A Job that runs a pod the cached list doesn't have yet warned that it had none.
  it("not warn about a Job with an active pod that isn't listed yet", async () => {
    const c = await checks("job", "report", { kind: "Job", metadata: { name: "report" }, spec: { completions: 1 }, status: { active: 1, ready: 0 } });
    expect(c.status("Pod status")).toBe("Passed");
    expect(c.text()).toContain("The Job counts 1 active pod that isn't listed yet.");
    expect(c.text()).not.toContain("has no pods yet");
  });

  it("fail a StatefulSet short of ready pods, naming the pod that crash-loops", async () => {
    pods = [owned("StatefulSet", "db", "db-0", crashLooping), owned("StatefulSet", "other", "other-0", running)];
    const c = await checks("statefulset", "db", { kind: "StatefulSet", metadata: { name: "db" }, spec: { replicas: 3 }, status: { replicas: 1, readyReplicas: 0 } });
    expect(c.status("Ready pods")).toBe("Failed");
    expect(c.text()).toContain("0 of 3 pods ready.");
    expect(c.status("Pod status")).toBe("Failed");
    expect(c.text()).toContain("db-0: CrashLoopBackOff");
    expect(c.text()).not.toContain("other-0");
  });

  it("warn while a StatefulSet's update rolls out", async () => {
    pods = [owned("StatefulSet", "db", "db-0", running), owned("StatefulSet", "db", "db-1", running)];
    const c = await checks("statefulset", "db", { kind: "StatefulSet", metadata: { name: "db" }, spec: { replicas: 2 }, status: { replicas: 2, readyReplicas: 2, updatedReplicas: 1, currentRevision: "db-1", updateRevision: "db-2" } });
    expect(c.status("Ready pods")).toBe("Warning");
    expect(c.text()).toContain("An update is rolling out: 1 of 2 pods run the new revision.");
    expect(c.status("Pod status")).toBe("Passed");
  });

  // kubectl rollout status (polymorphichelpers/rollout_status.go): these warned "rolling out" for good.
  describe("read a rollout as kubectl rollout status does", () => {
    const sts = (spec: Record<string, unknown>, status: Record<string, unknown>, generation = 2) =>
      ({ kind: "StatefulSet", metadata: { name: "db", generation }, spec: { replicas: 3, ...spec }, status: { observedGeneration: 2, replicas: 3, readyReplicas: 3, currentRevision: "db-1", updateRevision: "db-2", ...status } });
    beforeEach(() => { pods = ["db-0", "db-1", "db-2"].map((n) => owned("StatefulSet", "db", n, running)); });

    it("an OnDelete StatefulSet has no rollout, only pods that update when deleted", async () => {
      let c = await checks("statefulset", "db", sts({ updateStrategy: { type: "OnDelete" } }, { updatedReplicas: 3 }));
      expect(c.status("Ready pods")).toBe("Passed");
      expect(c.text()).not.toContain("An update is rolling out");
      document.body.innerHTML = "";
      c = await checks("statefulset", "db", sts({ updateStrategy: { type: "OnDelete" } }, { updatedReplicas: 1 }));
      expect(c.status("Ready pods")).toBe("Passed");
      expect(c.text()).toContain("2 pods run an older template. With the OnDelete strategy a pod is updated only when it is deleted.");
    });

    it("a partitioned StatefulSet is done once the pods above its partition are updated", async () => {
      let c = await checks("statefulset", "db", sts({ updateStrategy: { type: "RollingUpdate", rollingUpdate: { partition: 2 } } }, { updatedReplicas: 1 }));
      expect(c.status("Ready pods")).toBe("Passed");
      expect(c.text()).toContain("Rolled out up to partition 2: 1 of 3 pods run the new revision.");
      document.body.innerHTML = "";
      c = await checks("statefulset", "db", sts({ updateStrategy: { type: "RollingUpdate", rollingUpdate: { partition: 1 } } }, { updatedReplicas: 1 }));
      expect(c.status("Ready pods")).toBe("Warning");
      expect(c.text()).toContain("An update is rolling out: 1 of the 2 pods above partition 1 run the new revision.");
    });

    // With no update pending there is no new revision to count.
    it("says nothing of a partition with no update pending", async () => {
      const c = await checks("statefulset", "db", sts({ updateStrategy: { type: "RollingUpdate", rollingUpdate: { partition: 1 } } }, { updatedReplicas: 3, currentRevision: "db-2", updateRevision: "db-2" }));
      expect(c.status("Ready pods")).toBe("Passed");
      expect(c.text()).not.toContain("partition");
    });

    it("waits for the controller to see the latest change", async () => {
      const c = await checks("statefulset", "db", sts({}, { updatedReplicas: 3, currentRevision: "db-2" }, 3));
      expect(c.status("Ready pods")).toBe("Warning");
      expect(c.text()).toContain("The controller hasn't acted on the latest change yet.");
    });

    it("an OnDelete DaemonSet has no rollout either", async () => {
      pods = [owned("DaemonSet", "agent", "agent-a", running), owned("DaemonSet", "agent", "agent-b", running)];
      const c = await checks("daemonset", "agent", { kind: "DaemonSet", metadata: { name: "agent", generation: 2 }, spec: { updateStrategy: { type: "OnDelete" } }, status: { observedGeneration: 2, desiredNumberScheduled: 2, numberReady: 2, numberAvailable: 2, updatedNumberScheduled: 0 } });
      expect(c.status("Ready pods")).toBe("Passed");
      expect(c.text()).toContain("2 pods run an older template. With the OnDelete strategy a pod is updated only when it is deleted.");
    });
  });

  it("pass a DaemonSet with every pod ready, and fail one with none", async () => {
    pods = [owned("DaemonSet", "agent", "agent-a", running)];
    let c = await checks("daemonset", "agent", { kind: "DaemonSet", metadata: { name: "agent" }, status: { desiredNumberScheduled: 1, numberReady: 1, updatedNumberScheduled: 1 } });
    expect(c.status("Ready pods")).toBe("Passed");
    expect(c.status("Pod status")).toBe("Passed");
    document.body.innerHTML = "";
    pods = [];
    c = await checks("daemonset", "agent", { kind: "DaemonSet", metadata: { name: "agent" }, status: { desiredNumberScheduled: 2, numberReady: 0, numberUnavailable: 2 } });
    expect(c.status("Ready pods")).toBe("Failed");
    expect(c.status("Pod status")).toBe("Failed");
    expect(c.text()).toContain("The DaemonSet has no pods.");
  });

  // A CronJob had only the events check, as the other kinds did.
  describe("of a CronJob", () => {
    const cron = (spec: Record<string, unknown>, status: Record<string, unknown>) => ({ kind: "CronJob", metadata: { name: "backup", uid: "uid-backup" }, spec: { schedule: "*/5 * * * *", ...spec }, status });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

    it("pass one whose last run succeeded, with its schedule and when it ran", async () => {
      const c = await checks("cronjob", "backup", cron({ timeZone: "Europe/Berlin" }, { lastScheduleTime: ago(20), lastSuccessfulTime: ago(15) }));
      expect(c.status("CronJob status")).toBe("Passed");
      expect(c.text()).toContain("Schedule: */5 * * * * (Europe/Berlin)");
      expect(c.text()).toContain("No Job running.");
      expect(c.text()).toContain("Last scheduled 20m ago.");
      expect(c.text()).toContain("Last succeeded 15m ago.");
      // The schedule and suspension are in the spec, the rest in the status.
      expect(c.text()).toContain("Its schedule and whether it is suspended, from its spec; the Jobs it runs now and when it last ran and succeeded, from its status; then how its newest Jobs ended.");
    });

    // Its newest Job's conditions say how the last run went; the two times can't (concurrencyPolicy Allow).
    const job = (name: string, minutes: number, condition?: Record<string, unknown>, owner = "backup", status: Record<string, unknown> = {}, uid = `uid-${owner}`) => ({
      metadata: { name, namespace: "shop", creationTimestamp: ago(minutes), ownerReferences: [{ kind: "CronJob", name: owner, uid }] },
      status: { conditions: condition ? [condition] : [], ...status },
    });
    const withJobs = (list: unknown[]) => get.mockImplementation((path: string) => Promise.resolve({ data: path.includes("/jobs") ? list : [] }));

    it("warn when its newest Job failed, naming it, though an older one succeeded later", async () => {
      // Listed oldest first, as the API may list them.
      withJobs([job("backup-2902", 15, { type: "Complete", status: "True" }), job("other-1", 1, { type: "Complete", status: "True" }, "other"), job("backup-2903", 10, { type: "Failed", status: "True", reason: "BackoffLimitExceeded" })]);
      const c = await checks("cronjob", "backup", cron({ concurrencyPolicy: "Allow" }, { lastScheduleTime: ago(10), lastSuccessfulTime: ago(5) }));
      expect(c.status("CronJob status")).toBe("Warning");
      expect(c.text()).toContain("Its newest Job, backup-2903, failed (BackoffLimitExceeded).");
    });

    it("pass when its newest Job completed, and not guess a failure from its times", async () => {
      withJobs([job("backup-2902", 15, { type: "Complete", status: "True" })]);
      let c = await checks("cronjob", "backup", cron({}, { lastScheduleTime: ago(20), lastSuccessfulTime: ago(30) }));
      expect(c.status("CronJob status")).toBe("Passed");
      expect(c.text()).toContain("Its newest Job, backup-2902, completed.");
      document.body.innerHTML = "";
      // Its Jobs removed at once (successfulJobsHistoryLimit 0): nothing to say how it went.
      withJobs([]);
      c = await checks("cronjob", "backup", cron({ successfulJobsHistoryLimit: 0 }, { lastScheduleTime: ago(10), lastSuccessfulTime: ago(3000) }));
      expect(c.status("CronJob status")).toBe("Passed");
      expect(c.text()).not.toContain("didn't succeed");
      expect(c.text()).toContain("The Job of its last run, scheduled 10m ago, is gone, so how that run ended is unknown.");
    });

    // A CronJob deleted and made again under the same name doesn't own the old one's Jobs.
    it("read only the Jobs that name its uid, as its Jobs card does", async () => {
      withJobs([job("backup-2901", 30, { type: "Complete", status: "True" }), job("backup-2905", 2, { type: "Failed", status: "True", reason: "BackoffLimitExceeded" }, "backup", {}, "uid-old")]);
      const c = await checks("cronjob", "backup", cron({}, { lastScheduleTime: ago(30), lastSuccessfulTime: ago(28) }));
      expect(c.status("CronJob status")).toBe("Passed");
      expect(c.text()).toContain("Its newest Job, backup-2901, completed.");
    });

    // A failed run's Job removed at once left an older completed one as the newest, which passed.
    it("say the last run's Job is gone, not judge an older one, when its spec removes Jobs once they end", async () => {
      withJobs([job("backup-2902", 7, { type: "Complete", status: "True" })]);
      let c = await checks("cronjob", "backup", cron({ failedJobsHistoryLimit: 0 }, { lastScheduleTime: ago(2), lastSuccessfulTime: ago(6) }));
      expect(c.text()).toContain("The Job of its last run, scheduled 2m ago, is gone, so how that run ended is unknown.");
      expect(c.text()).toContain("Its spec removes Jobs once they end (failedJobsHistoryLimit: 0).");
      expect(c.text()).not.toContain("backup-2902");
      document.body.innerHTML = "";
      c = await checks("cronjob", "backup", cron({ jobTemplate: { spec: { ttlSecondsAfterFinished: 60 } } }, { lastScheduleTime: ago(2), lastSuccessfulTime: ago(6) }));
      expect(c.text()).toContain("The Job of its last run, scheduled 2m ago, is gone, so how that run ended is unknown.");
      expect(c.text()).toContain("Its spec removes Jobs once they end (ttlSecondsAfterFinished: 60).");
    });

    // With concurrencyPolicy Allow a run is nearly always under way, so a CronJob whose every run failed passed.
    it("warn when its newest Job is retrying, or the newest one that ended failed", async () => {
      const complete = { type: "Complete", status: "True" };
      withJobs([job("backup-2902", 10, complete), job("backup-2903", 5, undefined, "backup", { failed: 1, active: 1 })]);
      let c = await checks("cronjob", "backup", cron({}, { active: [{ name: "backup-2903" }], lastScheduleTime: ago(5), lastSuccessfulTime: ago(8) }));
      expect(c.status("CronJob status")).toBe("Warning");
      expect(c.text()).toContain("Its newest Job, backup-2903, hasn't finished, and has retried after failed pods.");
      expect(c.text()).toContain("The newest that ended, backup-2902, completed.");
      document.body.innerHTML = "";
      withJobs([job("backup-2901", 15, complete), job("backup-2903", 5, undefined, "backup", { active: 1 }), job("backup-2902", 10, { type: "Failed", status: "True", reason: "DeadlineExceeded" })]);
      c = await checks("cronjob", "backup", cron({}, { active: [{ name: "backup-2903" }], lastScheduleTime: ago(5), lastSuccessfulTime: ago(13) }));
      expect(c.status("CronJob status")).toBe("Warning");
      expect(c.text()).toContain("Its newest Job, backup-2903, hasn't finished.");
      expect(c.text()).toContain("The newest that ended, backup-2902, failed (DeadlineExceeded).");
    });

    it("pass while its newest Job runs and the newest one that ended completed", async () => {
      withJobs([job("backup-2903", 5, undefined, "backup", { active: 1 }), job("backup-2902", 10, { type: "Complete", status: "True" })]);
      const c = await checks("cronjob", "backup", cron({}, { active: [{ name: "backup-2903" }], lastScheduleTime: ago(5), lastSuccessfulTime: ago(8) }));
      expect(c.status("CronJob status")).toBe("Passed");
      expect(c.text()).toContain("Its newest Job, backup-2903, hasn't finished.");
      expect(c.text()).toContain("The newest that ended, backup-2902, completed.");
    });

    it("warn while suspended, and name its running Jobs", async () => {
      const c = await checks("cronjob", "backup", cron({ suspend: true }, { active: [{ name: "backup-29001" }] }));
      expect(c.status("CronJob status")).toBe("Warning");
      expect(c.text()).toContain("Suspended: it starts no Jobs until it is resumed.");
      expect(c.text()).toContain("1 Job running: backup-29001.");
      expect(c.text()).toContain("Not scheduled yet.");
    });
  });
});
