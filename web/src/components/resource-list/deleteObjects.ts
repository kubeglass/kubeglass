// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { confirmDelete } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import type { KindDef, Row } from "@/kinds/types";
import { apiClient, P } from "@/lib/api";
import { runBulk } from "@/lib/bulk";
import { type OwnerTarget, ownsObjects } from "@/lib/dependents";
import { holdingFinalizers } from "@/lib/kube-objects";
import { UNDO_WINDOW_MS } from "@/stores/workspaceStore";

import { clustersAsked, displayName, namesList, objectApiPath } from "./objectNames";

/**
 * Runs fn for every row, a few at a time (runBulk), and reports how it
 * went in one toast, with done or failed: plural keys whose _one form
 * names the object ({{name}}) and whose _other form counts them. progress,
 * a plural key with {{done}} of {{count}}, says how far it has got while
 * it takes more than a moment.
 */
export async function runAll(rows: Row[], fn: (row: Row, i: number) => Promise<unknown>, done: string, failed: string, { toast = true, progress }: { toast?: boolean; progress?: string } = {}): Promise<boolean> {
  const results = await runBulk(rows, fn, { progress: progress ? (n, count) => t(progress, { done: n, count }) : undefined });
  const failures = results.flatMap((r, i) => (r.status === "rejected" ? [{ row: rows[i]!, reason: r.reason as unknown }] : []));
  const say = (key: string, list: Row[]) => t(key, { count: list.length, name: displayName(list[0]!) });
  if (failures.length === 0) {
    if (toast) kubeToast.success(say(done, rows));
    return true;
  }
  kubeToast.apiError(say(failed, failures.map((f) => f.row)), failures[0]!.reason);
  return false;
}

/** From this many objects, a delete asks to type how many. */
const TYPE_COUNT_FROM = 20;

/** One object of a kind that owns others, for the dialog to list what goes with it. */
function ownerOf(kind: KindDef, rows: Row[]): OwnerTarget | undefined {
  const obj = rows.length === 1 ? rows[0]!.obj : undefined;
  if (!obj?.metadata.uid || !ownsObjects(kind.kind, kind.group)) return undefined;
  const selector = (obj.spec as { selector?: { matchLabels?: Record<string, string> } } | undefined)?.selector?.matchLabels;
  return { kind: kind.kind, group: kind.group, namespace: obj.metadata.namespace ?? "", name: obj.metadata.name, uid: obj.metadata.uid, selector, cluster: rows[0]!.cluster };
}

/** The controllers that start a new pod in place of one deleted; what a Job does is jobNote's to say. */
const REPLACES_PODS = new Set(["ReplicaSet", "StatefulSet", "DaemonSet", "ReplicationController"]);

/** The controller that starts a new pod in place of a deleted pod row, if one does. */
function replacerOf(row: Row): { kind: string; name: string } | undefined {
  return row.obj.metadata.ownerReferences?.find((o) => o.controller && REPLACES_PODS.has(o.kind));
}

/** What the delete dialog says of pods a controller replaces: a new one starts in place of each. */
function replacedNote(rows: Row[], body: string): string {
  const replaced = rows.filter((r) => replacerOf(r));
  if (replaced.length === 0) return body;
  if (rows.length === 1) {
    const owner = replacerOf(rows[0]!)!;
    return t("resourceList.deleteBodyReplaced", { names: namesList(rows), owner: `${owner.kind} ${owner.name}` });
  }
  return `${body} ${t("resourceList.deleteBodySomeReplaced")}`;
}

/** The Job that owns a pod row, when the pod hasn't finished or been deleted: the Job counts deleting it as a failed try. */
function jobOf(row: Row): string | undefined {
  const { metadata, status } = row.obj as Row["obj"] & { status?: { phase?: string } };
  if (metadata.deletionTimestamp || status?.phase === "Succeeded" || status?.phase === "Failed") return undefined;
  return metadata.ownerReferences?.find((o) => o.controller && o.kind === "Job" && o.apiVersion.startsWith("batch/"))?.name;
}

/** What jobNote reads of a Job. */
interface JobState {
  spec?: { backoffLimit?: number; backoffLimitPerIndex?: number; podFailurePolicy?: unknown; podReplacementPolicy?: string };
  status?: { failed?: number; uncountedTerminatedPods?: { failed?: string[] }; conditions?: { type: string; status: string }[] };
}

/** How long the dialog waits for a pod's Jobs before it says what they may do. */
const JOB_READ_WAIT_MS = 1500;
/** The most Jobs a delete of several pods reads; past them it says what they may do. */
const JOBS_READ = 10;

/** A Job that has finished counts nothing more. */
const jobFinished = (s: JobState | undefined) => !!s?.status?.conditions?.some((c) => c.status === "True" && (c.type === "Complete" || c.type === "Failed"));
/** What a Job counts depends on how the pod ends, or the Job is unknown. */
const jobMayCount = (s: JobState | undefined) => !s || !!s.spec?.podFailurePolicy || s.spec?.backoffLimitPerIndex !== undefined || s.spec?.podReplacementPolicy === "Failed";

/**
 * What deleting pod rows does to the Jobs that own them, as a sentence for
 * the dialog, or "": GETTING_READY when another delete is getting ready.
 * The Job controller counts a deleted pod that hadn't finished as failed,
 * and a Job whose failed pods pass its backoffLimit (6 unless set) fails.
 * With a pod failure policy, a limit per index or podReplacementPolicy
 * Failed, what counts depends on how the pod ends, so it says the Job may
 * count it, as it does when the Job can't be read; for several pods, when
 * that is so of any of their Jobs.
 */
async function jobNote(rows: Row[], sendTo: (row: Row) => string | undefined): Promise<string | typeof GETTING_READY> {
  const jobs = new Map<string, { row: Row; job: string }>();
  for (const row of rows) {
    const job = jobOf(row);
    if (job) jobs.set(JSON.stringify([sendTo(row) ?? "", row.obj.metadata.namespace ?? "", job]), { row, job });
  }
  if (jobs.size === 0) return "";
  const owned = [...jobs.values()];
  const readJob = ({ row, job }: { row: Row; job: string }) =>
    apiClient.get<{ data?: JobState }>(`/api/v1/namespaces/${P(row.obj.metadata.namespace ?? "")}/jobs/${P(job)}?group=batch`, { cluster: sendTo(row), retries: 0 })
      .then((res) => res?.data, () => undefined);
  if (rows.length > 1) {
    const states = owned.length > JOBS_READ ? undefined : await readBeforeDialog(() => Promise.all(owned.map(readJob)), JOB_READ_WAIT_MS, namesList(rows));
    if (states === GETTING_READY) return GETTING_READY;
    const going = states?.filter((s) => !jobFinished(s));
    if (going?.length === 0) return "";
    return t(!going || going.some(jobMayCount) ? "resourceList.deleteJobPodsMay" : "resourceList.deleteJobPods");
  }
  const { job } = owned[0]!;
  const state = await readBeforeDialog(() => readJob(owned[0]!), JOB_READ_WAIT_MS, displayName(rows[0]!));
  if (state === GETTING_READY) return GETTING_READY;
  if (jobFinished(state)) return "";
  if (jobMayCount(state)) return t("resourceList.deleteJobPodMay", { job });
  const failed = (state?.status?.failed ?? 0) + (state?.status?.uncountedTerminatedPods?.failed?.length ?? 0) + 1;
  return t(failed > (state?.spec?.backoffLimit ?? 6) ? "resourceList.deleteJobPodFails" : "resourceList.deleteJobPodRetried", { job });
}

/** How long a read before a delete's dialog may take before the delete says it is getting ready. */
const BUSY_AFTER_MS = 300;

/** Says that a delete is getting ready, while one reads what its dialog needs. */
let sayGettingReady: (() => void) | null = null;

/** What readBeforeDialog answers while another delete is getting ready: the caller opens no dialog. */
export const GETTING_READY = Symbol("getting ready");

/**
 * Says so when another delete is reading what its dialog needs, and then
 * reports true: the caller opens no dialog of its own.
 */
function anotherGettingReady(): boolean {
  if (!sayGettingReady) return false;
  sayGettingReady();
  return true;
}

/**
 * Reads what a delete's dialog needs before it opens: read's answer,
 * undefined when it fails or takes more than waitMs. From BUSY_AFTER_MS
 * until it ends, a toast says the delete of name is getting ready. One
 * delete gets ready at a time: another one asked meanwhile reads nothing,
 * says at once that the first is getting ready and gets GETTING_READY.
 */
export async function readBeforeDialog<T>(read: () => Promise<T>, waitMs: number, name: string): Promise<T | undefined | typeof GETTING_READY> {
  if (anotherGettingReady()) return GETTING_READY;
  let busy: string | number | undefined;
  const say = () => {
    clearTimeout(busyTimer);
    busy ??= kubeToast.loading(t("resourceList.deleteGettingReady", { name }));
  };
  const busyTimer = setTimeout(say, BUSY_AFTER_MS);
  sayGettingReady = say;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, waitMs); });
  const answer = (async () => read())().catch(() => undefined);
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
    clearTimeout(busyTimer);
    if (busy !== undefined) kubeToast.dismiss(busy);
    sayGettingReady = null;
  }
}

/** What the delete dialog says of rows that finalizers hold: they stay until those are removed. */
function heldNote(rows: Row[], held: Row[], body: string): string {
  if (held.length === 0) return body;
  if (rows.length === 1) return t("resourceList.deleteBodyHeld", { names: namesList(rows), finalizers: holdingFinalizers(rows[0]!.obj).join(", ") });
  return `${body} ${t("resourceList.deleteBodySomeHeld", { count: held.length, name: displayName(held[0]!) })}`;
}

/**
 * Deletes rows after the delete dialog, with the grace period (pods) and
 * cascade (everything else) chosen there; for one object that owns others,
 * the dialog lists them. force starts the grace period at zero, as kubectl
 * delete --force does. Each row is deleted on its own cluster, which the
 * dialog names, and a row of the current cluster on the one it was when
 * the dialog opened. toast off leaves saying it went to the caller, which
 * offers undo instead; undoable has the dialog say so. Objects with
 * finalizers that may hold them for good (holdingFinalizers) stay,
 * Terminating, until those are removed, a force delete too: the dialog and
 * the toast say so, and the dialog promises no undo for them. For a Job's
 * pod that hasn't finished, it says what the Job does (jobNote). Resolves
 * to whether all went.
 */
export async function deleteObjects(kind: KindDef, rows: Row[], { force = false, toast = true, undoable = false }: { force?: boolean; toast?: boolean; undoable?: boolean } = {}): Promise<boolean> {
  if (rows.length === 0 || anotherGettingReady()) return false;
  const pods = kind.kind === "Pod" && !kind.group;
  const one = rows.length === 1 ? rows[0]!.obj.metadata.name : undefined;
  // Many at once (Select all on a long list) takes typing how many, so one
  // click can't delete thousands.
  const typeCount = rows.length >= TYPE_COUNT_FROM ? String(rows.length) : undefined;
  const { sendTo, clusters } = clustersAsked(rows);
  // Finalizers Kubernetes removes by itself (a Job's pod's job-tracking) don't hold it.
  const held = rows.filter((r) => holdingFinalizers(r.obj).length > 0);
  const job = pods ? await jobNote(rows, sendTo) : "";
  if (job === GETTING_READY) return false;
  const body = (text: string) => (job ? `${text} ${job}` : text);
  const choice = await confirmDelete({
    title: force
      ? one ? t("resourceList.forceDeleteOne", { kind: kind.kind, name: one }) : t("resourceList.forceDeleteMany", { count: rows.length, kinds: kind.label() })
      : one ? t("resourceList.deleteOne", { kind: kind.kind, name: one }) : t("resourceList.deleteMany", { count: rows.length, kinds: kind.label() }),
    description: body(force ? (held.length > 0
      ? `${t("resourceList.forceDeleteBodyHeld", { names: namesList(rows) })} ${rows.length === 1
        ? t("resourceList.heldStays", { finalizers: holdingFinalizers(rows[0]!.obj).join(", ") })
        : t("resourceList.deleteBodySomeHeld", { count: held.length, name: displayName(held[0]!) })}`
      : t("resourceList.forceDeleteBody", { names: namesList(rows) }))
      : undoable && held.length === 0 ? t("resourceList.deleteBodyUndoable", { names: namesList(rows), count: UNDO_WINDOW_MS / 1000 })
      : held.length > 0 ? heldNote(rows, held, t("resourceList.deleteBody", { names: namesList(rows) }))
      : pods ? replacedNote(rows, t("resourceList.deleteBody", { names: namesList(rows) }))
      : t("resourceList.deleteBody", { names: namesList(rows) })),
    confirmLabel: force ? t("resourceList.actions.forceDelete") : t("resourceList.delete"),
    variant: "danger",
    guard: { objects: rows.map((r) => r.obj), destructive: true, typeName: one, clusters },
    confirmText: typeCount,
    // What happens to owned objects matters only for kinds that own others.
    deleteOptions: { gracePeriod: pods, initialGrace: force ? 0 : undefined, cascade: !pods && ownsObjects(kind.kind, kind.group), owner: ownerOf(kind, rows) },
  });
  if (!choice) return false;
  const query: Record<string, string> = {};
  if (choice.gracePeriod !== undefined) query.gracePeriod = String(choice.gracePeriod);
  if (choice.propagation) query.propagation = choice.propagation;
  const done = await runAll(rows, (row) => apiClient.delete(objectApiPath(kind, row, "", query), { cluster: sendTo(row) }), "resourceList.deleted", "resourceList.deleteFailed", { toast: toast && held.length === 0, progress: "resourceList.deleting" });
  // The API server keeps what finalizers hold, so "Deleted" would be untrue.
  if (done && toast && held.length > 0) {
    kubeToast.success(held.length === rows.length
      ? t("resourceList.deletePending", { count: rows.length, name: displayName(rows[0]!) })
      : t("resourceList.deletedSomePending", { count: rows.length }));
  }
  return done;
}
