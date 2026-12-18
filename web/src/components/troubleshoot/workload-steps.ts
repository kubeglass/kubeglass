// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Checks of a Job, StatefulSet and DaemonSet, which run before the
 * events check every kind has: a Job's own status (failed, completed,
 * suspended) or a StatefulSet's and DaemonSet's ready pods against the
 * number wanted, then the state of the pods it owns. Events expire after
 * an hour by default, so without these a Job that failed earlier passed.
 */
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { lastTermination, type PodLike, podStatus, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";
import { formatAge } from "@/lib/utils";

import { getNestedValue, listObjectsIn, type StepStatus, type StepUpdater, type TroubleshootStep } from "./types";

interface KindSteps {
  build: () => TroubleshootStep[];
  /** readPods gives the namespace's pods as the page has them; without it they are listed here. */
  run: (resource: Record<string, unknown>, namespace: string, name: string, update: StepUpdater, signal: AbortSignal, readPods?: () => Promise<unknown[]>) => Promise<void>;
}

const step = (id: string, title: string, description: string): TroubleshootStep => ({ id, title, description, status: "pending", detail: "", expanded: false });

const num = (resource: Record<string, unknown>, path: string, fallback = 0): number => {
  const v = getNestedValue(resource, path);
  return typeof v === "number" ? v : fallback;
};

/** Shown pods at most; the rest are counted. */
const MAX_PODS = 10;

interface OwnedPod extends PodLike {
  metadata: NonNullable<PodLike["metadata"]> & { name: string; ownerReferences?: Array<{ kind: string; name: string }> };
}

/** One pod's line: its state as kubectl shows it, and how its container ended if it failed. */
function podLine(pod: OwnedPod): string {
  const s = podStatus(pod);
  const ended = (pod.status?.containerStatuses ?? []).map(lastTermination).find((x) => x && (x.exitCode ?? 0) !== 0);
  const exit = pod.status?.phase === "Failed" && ended?.exitCode !== undefined ? ` ${t("workloadSteps.exitCode", { code: ended.exitCode })}` : "";
  return `• ${pod.metadata.name}: ${s.reason}${exit}${s.message ? ` ${s.message}` : ""}`;
}

/** How a step reads its owned pods: what a failed one means, the line over them, what none means. */
interface PodsRules {
  /** A pod that failed: for a Job a retry, until the Job has failed. */
  failedPod: StepStatus;
  /** The line over the pods' lines. */
  summary: (pods: readonly OwnedPod[]) => string;
  /** A line under them, if any. */
  note?: string;
  /** What having no pod means here, or undefined when that's fine. */
  none: () => { status: StepStatus; detail: string } | undefined;
}

const RANK: Record<StepStatus, number> = { pending: 0, checking: 0, pass: 1, warn: 2, error: 3, fail: 4 };

/** One pod's status in the step: rules.failedPod for a failed one, fail for a serious problem (a crash loop, an image that won't pull), warn for a lesser one. */
function podSeverity(pod: OwnedPod, rules: PodsRules): StepStatus {
  if (pod.status?.phase === "Failed") return rules.failedPod;
  const problem = podStatus(pod).problem;
  return !problem ? "pass" : SEVERE_POD_PROBLEMS.has(problem) ? "fail" : "warn";
}

/** The pods kind/name owns, the worst of them first. */
async function runPodsStep(kind: string, namespace: string, name: string, update: StepUpdater, signal: AbortSignal, rules: PodsRules, readPods?: () => Promise<unknown[]>) {
  update("workload-pods", { status: "checking" });
  let all: OwnedPod[];
  try {
    all = readPods
      ? (await readPods()) as OwnedPod[]
      : (await apiClient.get<{ data?: OwnedPod[] }>(`/api/v1/namespaces/${namespace}/pods`, { signal }))?.data ?? [];
  } catch {
    if (!signal.aborted) update("workload-pods", { status: "error", detail: t("deploySteps.failedToFetchPods") });
    return;
  }
  const pods = all.filter((p) => p.metadata.ownerReferences?.some((o) => o.kind === kind && o.name === name));
  if (pods.length === 0) {
    update("workload-pods", rules.none() ?? { status: "pass", detail: t("workloadSteps.noPods", { kind }) });
    return;
  }
  const rated = pods.map((pod) => ({ pod, status: podSeverity(pod, rules) })).sort((a, b) => RANK[b.status] - RANK[a.status]);
  const status = rated[0]?.status ?? "pass";
  const lines = rated.slice(0, MAX_PODS).map((p) => podLine(p.pod));
  if (pods.length > MAX_PODS) lines.push(t("workloadSteps.morePods", { count: pods.length - MAX_PODS }));
  if (rules.note) lines.push(rules.note);
  update("workload-pods", { status, detail: `${rules.summary(pods)}\n${lines.join("\n")}` });
}

/** "3 pods, 2 ready:", for pods that keep running. */
const readySummary = (pods: readonly OwnedPod[]) =>
  t("workloadSteps.podsReady", { count: pods.length, ready: pods.filter((p) => { const s = podStatus(p); return s.total > 0 && s.ready === s.total; }).length });

/** "2 pods: 0 running, 1 succeeded, 1 failed:", for a Job's, which run to an end. */
const phaseSummary = (pods: readonly OwnedPod[]) => {
  const ended = (phase: string) => pods.filter((p) => p.status?.phase === phase).length;
  const succeeded = ended("Succeeded");
  const failed = ended("Failed");
  return t("workloadSteps.podsByPhase", { count: pods.length, active: pods.length - succeeded - failed, succeeded, failed });
};

const podsStep = (kind: string) => step("workload-pods", t("deploySteps.podStatusBreakdown"), t("workloadSteps.podsDescription", { kind }));

type Condition = { type: string; status: string; reason?: string; message?: string };

/**
 * A Job's state by its conditions, as kubectl describe reads it, with the
 * condition that says so: FailureTarget and SuccessCriteriaMet (Kubernetes
 * 1.31) come before Failed and Complete, while its pods stop. Under its
 * backoff limit a failed pod is a retry.
 */
export function jobState(job: unknown): { state: "failed" | "complete" | "suspended" | "retrying" | "running"; condition?: Condition } {
  const conditions = (getNestedValue(job, "status.conditions") as Condition[] | undefined) ?? [];
  const is = (type: string) => conditions.find((c) => c.type === type && c.status === "True");
  const failure = is("Failed") ?? is("FailureTarget");
  if (failure) return { state: "failed", condition: failure };
  const done = is("Complete") ?? is("SuccessCriteriaMet");
  if (done) return { state: "complete", condition: done };
  if (getNestedValue(job, "spec.suspend") === true) return { state: "suspended" };
  const failed = getNestedValue(job, "status.failed");
  return { state: typeof failed === "number" && failed > 0 ? "retrying" : "running" };
}

const job: KindSteps = {
  build: () => [step("job-status", t("workloadSteps.jobTitle"), t("workloadSteps.jobDescription")), podsStep("Job")],
  async run(resource, namespace, name, update, signal, readPods) {
    const failed = num(resource, "status.failed");
    const succeeded = num(resource, "status.succeeded");
    // Pending and running pods, as kubectl describe counts them under Active.
    const active = Math.max(num(resource, "status.active"), num(resource, "status.ready"));
    // With a limit per index (Indexed Jobs), backoffLimit is the API's default, 2147483647.
    const perIndex = getNestedValue(resource, "spec.backoffLimitPerIndex");
    const counts = { active: num(resource, "status.active"), succeeded, failed };
    const countsLine = typeof perIndex === "number"
      ? t("workloadSteps.jobCountsPerIndex", { ...counts, limit: perIndex })
      : t("workloadSteps.jobCounts", { ...counts, limit: num(resource, "spec.backoffLimit", 6) });
    const { state, condition } = jobState(resource);
    const failure = state === "failed";
    const done = state === "complete";
    const reason = condition?.reason ?? "Failed";
    const [status, line]: [StepStatus, string] = failure
      ? ["fail", condition?.message ? t("workloadSteps.jobFailed", { reason, message: condition.message }) : t("workloadSteps.jobFailedNoMessage", { reason })]
      : done ? ["pass", t("workloadSteps.jobComplete")]
      : state === "suspended" ? ["warn", t("workloadSteps.jobSuspended")]
      : state === "retrying" ? ["warn", t("workloadSteps.jobRetrying")]
      : ["pass", t("workloadSteps.jobRunning")];
    update("job-status", { status, detail: `${line}\n${countsLine}` });
    if (signal.aborted) return;
    await runPodsStep("Job", namespace, name, update, signal, {
      // Under its backoff limit a failed pod is a retry; it counts against the Job once the Job has failed.
      failedPod: failure ? "fail" : done ? "pass" : "warn",
      summary: phaseSummary,
      note: done && failed > 0 ? t("workloadSteps.retriedBeforeComplete", { count: failed }) : undefined,
      // A Job's finished pods can be removed (by hand, or with their node), and their logs with them.
      // One still to run that has none was refused them, which its events say.
      none: () => (failed + succeeded > 0 && (failure || done) ? { status: failure ? "warn" : "pass", detail: t("workloadSteps.podsGone", { count: failed + succeeded }) }
        // One it counts as active whose pod the list (perhaps the page's, a few seconds old) lacks isn't.
        : (state === "running" || state === "retrying") && active > 0 ? { status: "pass", detail: t("workloadSteps.jobPodsNotListed", { count: active }) }
        : state === "running" || state === "retrying" ? { status: "warn", detail: t("workloadSteps.jobNoPods") }
        : undefined),
    }, readPods);
  },
};

/**
 * A StatefulSet's or DaemonSet's ready pods against those wanted, and its
 * rollout as kubectl rollout status reads it (polymorphichelpers/
 * rollout_status.go): the counts only once the controller has seen the
 * latest spec; a partitioned StatefulSet done once the pods above its
 * partition are updated; no rollout at all with the OnDelete strategy,
 * whose pods are updated only when deleted.
 */
function replicated(kind: "StatefulSet" | "DaemonSet"): KindSteps {
  return {
    build: () => [step("workload-ready", t("workloadSteps.readyTitle"), t("workloadSteps.readyDescription")), podsStep(kind)],
    async run(resource, namespace, name, update, signal, readPods) {
      const sts = kind === "StatefulSet";
      const desired = sts ? num(resource, "spec.replicas", 1) : num(resource, "status.desiredNumberScheduled");
      const ready = num(resource, sts ? "status.readyReplicas" : "status.numberReady");
      const updated = num(resource, sts ? "status.updatedReplicas" : "status.updatedNumberScheduled");
      const lines = [t("workloadSteps.ready", { ready, desired })];
      let status: StepStatus = ready < desired ? "fail" : "pass";
      const warn = (line: string) => { lines.push(line); if (status === "pass") status = "warn"; };
      const generation = num(resource, "metadata.generation");
      const observed = num(resource, "status.observedGeneration");
      if (generation > observed) warn(t("workloadSteps.notObserved"));
      else if (getNestedValue(resource, "spec.updateStrategy.type") === "OnDelete") {
        if (updated < desired) lines.push(t("workloadSteps.onDelete", { count: desired - updated }));
      } else if (sts) {
        const partition = num(resource, "spec.updateStrategy.rollingUpdate.partition");
        const current = getNestedValue(resource, "status.currentRevision");
        const next = getNestedValue(resource, "status.updateRevision");
        // No update pending: no new revision to count.
        const pending = !!current && !!next && current !== next;
        if (partition > 0 && pending) {
          const wanted = Math.max(0, desired - partition);
          if (updated < wanted) warn(t("workloadSteps.rollingOutPartition", { updated, wanted, partition }));
          else lines.push(t("workloadSteps.partitionDone", { partition, updated, desired }));
        } else if (pending) warn(t("workloadSteps.rollingOut", { updated, desired }));
      } else if (updated < desired) warn(t("workloadSteps.rollingOut", { updated, desired }));
      update("workload-ready", { status, detail: lines.join("\n") });
      if (signal.aborted) return;
      await runPodsStep(kind, namespace, name, update, signal, {
        failedPod: "fail",
        summary: readySummary,
        none: () => (desired > 0 ? { status: "fail", detail: t("workloadSteps.noPods", { kind }) } : undefined),
      }, readPods);
    },
  };
}

/**
 * A CronJob's schedule and whether it is suspended, from its spec; the Jobs
 * it runs now and when it was last scheduled and last succeeded, from its
 * status (kubectl describe prints its Last Schedule Time and Active Jobs);
 * then how its newest Job ended, by that Job's conditions, and while that
 * one hasn't finished, how the newest one that ended did. The two times
 * can't say how the last run went: with concurrencyPolicy Allow an older
 * Job can succeed after a newer one failed, and a Job removed at once
 * leaves no success.
 * Its Jobs are those that name its uid, as on its Jobs card. When the last
 * run's Job is gone (its history limits, a ttlSecondsAfterFinished or a hand
 * removed it), it says so rather than judge an older one.
 */
const cronjob: KindSteps = {
  build: () => [step("cronjob-status", t("workloadSteps.cronTitle"), t("workloadSteps.cronDescription"))],
  async run(resource, namespace, name, update, signal) {
    const raw = getNestedValue(resource, "spec.schedule");
    const schedule = typeof raw === "string" ? raw : "";
    const timeZone = getNestedValue(resource, "spec.timeZone");
    const active = ((getNestedValue(resource, "status.active") as Array<{ name?: string }> | undefined) ?? []).map((j) => j.name ?? "").filter(Boolean);
    const scheduled = getNestedValue(resource, "status.lastScheduleTime") as string | undefined;
    const succeeded = getNestedValue(resource, "status.lastSuccessfulTime") as string | undefined;
    const suspended = getNestedValue(resource, "spec.suspend") === true;
    const lines = [typeof timeZone === "string" && timeZone ? t("workloadSteps.cronScheduleIn", { schedule, timeZone }) : t("workloadSteps.cronSchedule", { schedule })];
    if (suspended) lines.push(t("workloadSteps.cronSuspended"));
    lines.push(active.length > 0 ? t("workloadSteps.cronActive", { count: active.length, names: active.join(", ") }) : t("workloadSteps.cronNoneActive"));
    lines.push(scheduled ? t("workloadSteps.cronLastSchedule", { age: formatAge(scheduled) }) : t("workloadSteps.cronNeverScheduled"));
    if (succeeded) lines.push(t("workloadSteps.cronLastSuccess", { age: formatAge(succeeded) }));
    update("cronjob-status", { status: "checking" });
    let unwell = false;
    try {
      type OwnedJob = { metadata?: { name?: string; creationTimestamp?: string; annotations?: Record<string, string>; ownerReferences?: Array<{ kind: string; name: string; uid?: string }> } };
      const uid = (resource as { metadata?: { uid?: string } }).metadata?.uid;
      const created = (j: OwnedJob) => Date.parse(j.metadata?.creationTimestamp ?? "") || 0;
      // As the Jobs card on the same page: an owner reference with its uid, newest first.
      const jobs = (await listObjectsIn<OwnedJob>("batch", "v1", "jobs", namespace, signal))
        .filter((j) => j.metadata?.ownerReferences?.some((o) => (uid ? o.uid === uid : o.kind === "CronJob" && o.name === name)))
        .sort((a, b) => created(b) - created(a) || (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
        .map((j) => ({
          name: j.metadata?.name ?? "",
          // The time it was scheduled for, which the CronJob controller notes on it, else when it was made.
          at: Date.parse(j.metadata?.annotations?.["batch.kubernetes.io/cronjob-scheduled-timestamp"] ?? "") || created(j),
          ...jobState(j),
        }));
      const newest = jobs[0];
      // No Job from the last run: its history limits or a TTL, or a hand, removed it, and
      // an older one says nothing of it. Runs are a minute apart at least.
      const lastRun = scheduled ? Date.parse(scheduled) : NaN;
      if (scheduled && !Number.isNaN(lastRun) && (!newest || newest.at < lastRun - 30_000)) {
        lines.push(t("workloadSteps.cronRunGone", { age: formatAge(scheduled) }));
        const ttl = getNestedValue(resource, "spec.jobTemplate.spec.ttlSecondsAfterFinished");
        const removes = [
          getNestedValue(resource, "spec.failedJobsHistoryLimit") === 0 && "failedJobsHistoryLimit: 0",
          getNestedValue(resource, "spec.successfulJobsHistoryLimit") === 0 && "successfulJobsHistoryLimit: 0",
          typeof ttl === "number" && `ttlSecondsAfterFinished: ${ttl}`,
        ].filter(Boolean);
        if (removes.length > 0) lines.push(t("workloadSteps.cronRunGoneWhy", { settings: removes.join(", ") }));
      } else if (newest) {
        const { state, condition } = newest;
        // A Job retrying after failed pods warns, as on its own page.
        unwell = state === "failed" || state === "retrying";
        lines.push(state === "failed" ? t("workloadSteps.cronNewestFailed", { name: newest.name, reason: condition?.reason ?? "Failed" })
          : state === "complete" ? t("workloadSteps.cronNewestComplete", { name: newest.name })
          : state === "retrying" ? t("workloadSteps.cronNewestRetrying", { name: newest.name })
          : t("workloadSteps.cronNewestRunning", { name: newest.name }));
        // While it runs, how the newest one that ended went: with concurrencyPolicy
        // Allow a run is nearly always under way, and with Forbid it hides the last.
        const ended = state === "failed" || state === "complete" ? undefined : jobs.slice(1).find((j) => j.state === "failed" || j.state === "complete");
        if (ended?.state === "failed") unwell = true;
        if (ended) lines.push(ended.state === "failed" ? t("workloadSteps.cronEndedFailed", { name: ended.name, reason: ended.condition?.reason ?? "Failed" }) : t("workloadSteps.cronEndedComplete", { name: ended.name }));
      }
    } catch {
      if (signal.aborted) return;
      lines.push(t("workloadSteps.cronJobsUnread"));
    }
    update("cronjob-status", { status: suspended || unwell ? "warn" : "pass", detail: lines.join("\n") });
  },
};

/** The kinds with checks of their own before the events check, by the lowercase kind. */
export const KIND_STEPS: Partial<Record<string, KindSteps>> = {
  job,
  cronjob,
  statefulset: replicated("StatefulSet"),
  daemonset: replicated("DaemonSet"),
};
