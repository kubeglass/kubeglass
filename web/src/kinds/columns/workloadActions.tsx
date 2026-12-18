// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What lists can do to workloads besides restart and delete: scale, set
 * the image (a pod's too), roll back, run, suspend and resume CronJobs, and
 * force-delete pods. On k9s's keys where it has them: s scales (and suspends a CronJob),
 * i sets the image, t runs a CronJob, Shift-K kills a pod.
 *
 * The dialogs load when an action first runs, so the kind registry stays small.
 * All but roll back run on each row's own cluster (anyCluster), so a list
 * that shows several clusters offers them for every row.
 */
import { ArrowUpCircle, ImageIcon, PauseCircle, Play, PlayCircle, RotateCcw, Zap } from "lucide-react";

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { runBulk } from "@/lib/bulk";
import { type StartedJob, toastJobStarted } from "@/lib/job-started";

import type { ActionContext, KindAction, Row } from "../types";
import { get } from "./helpers";

const nameOf = (r: Row) => r.obj.metadata.name;
const pathOf = (r: Row, ctx: ActionContext, suffix: string) => `/api/v1/namespaces/${P(r.obj.metadata.namespace ?? "")}/${P(ctx.kind.resource)}/${P(nameOf(r))}${suffix}`;

const refresh = (ctx: ActionContext) => void ctx.queryClient.invalidateQueries({ queryKey: ["objects", ctx.kind.group, ctx.kind.resource] });

/**
 * Runs fn for every row, a few at a time (runBulk), and says how it went
 * in one toast. done gives the toast's text, or shows a toast of its own
 * and gives nothing; progress, a plural key with {{done}} of {{count}},
 * says how far it has got while it takes more than a moment.
 */
async function each(rows: Row[], fn: (r: Row) => Promise<unknown>, done: (rows: Row[]) => string | undefined, failed: (rows: Row[]) => string, progress: string): Promise<void> {
  const results = await runBulk(rows, fn, { progress: (n, count) => t(progress, { done: n, count }) });
  const bad = rows.filter((_, i) => results[i]!.status === "rejected");
  if (bad.length === 0) {
    const text = done(rows);
    if (text) kubeToast.success(text);
    return;
  }
  const reason = (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as unknown;
  kubeToast.apiError(failed(bad), reason);
}

export const scaleAction: KindAction = {
  id: "scale", label: () => t("resourceList.actions.scale"), icon: ArrowUpCircle, key: "s", bulk: true, mutates: true, anyCluster: true,
  needs: { verb: "update", subresource: "scale", action: "scale" },
  run: async (rows, ctx) => {
    const { ScaleDialog } = await import("@/components/resource-list/ScaleDialog");
    ctx.dialog((close) => <ScaleDialog kind={ctx.kind} rows={rows} onClose={close} />);
  },
};

export const setImageAction: KindAction = {
  id: "setImage", label: () => t("resourceList.actions.setImage"), icon: ImageIcon, key: "i", mutates: true, anyCluster: true,
  needs: { verb: "patch", action: "update" },
  run: async ([row], ctx) => {
    if (!row) return;
    const { SetImageDialog } = await import("@/components/resource-list/SetImageDialog");
    ctx.dialog((close) => <SetImageDialog kind={ctx.kind} row={row} onClose={close} />);
  },
};

export const rollbackAction: KindAction = {
  id: "rollback", label: () => t("resourceList.actions.rollback"), icon: RotateCcw, key: "u", mutates: true,
  needs: { verb: "patch", action: "rollback" },
  run: async ([row], ctx) => {
    if (!row) return;
    const { RollbackDialog } = await import("@/components/detail/RollbackDialog");
    const revision = Number(row.obj.metadata.annotations?.["deployment.kubernetes.io/revision"] ?? 0) || undefined;
    ctx.dialog((close) => (
      <RollbackDialog open onClose={close} namespace={row.obj.metadata.namespace ?? ""} name={nameOf(row)} currentRevision={revision} metadata={row.obj.metadata} onDone={() => refresh(ctx)} />
    ));
  },
};

const suspended = (r: Row) => get(r.obj, "spec.suspend") === true;

/**
 * Asks before a CronJob change, naming the rows, and on production says so
 * (each row's cluster); suspend and resume change spec.suspend, which Argo
 * CD or Flux may put back.
 */
async function askFirst(rows: Row[], what: "trigger" | "suspend" | "resume"): Promise<boolean> {
  const [{ confirm }, { clustersOf, namesList }] = await Promise.all([import("@/components/dialogs/ConfirmDialog"), import("@/components/resource-list/objectNames")]);
  return confirm({
    title: t(`resourceList.actions.${what}Title`, { count: rows.length, name: nameOf(rows[0]!) }),
    description: t(`resourceList.actions.${what}Body`, { names: namesList(rows) }),
    confirmLabel: t(`resourceList.actions.${what}`),
    guard: { clusters: clustersOf(rows), objects: what === "trigger" ? undefined : rows.map((r) => r.obj) },
  });
}

/** Suspend and resume share s: each is offered only where it applies. They and t ask first. */
export const CRONJOB_ACTIONS: KindAction[] = [
  {
    id: "trigger", label: () => t("resourceList.actions.trigger"), icon: Play, key: "t", bulk: true, mutates: true, anyCluster: true,
    needs: { verb: "create", resource: "jobs", group: "batch", action: "cronjob:trigger" },
    run: async (rows, ctx) => {
      if (!(await askFirst(rows, "trigger"))) return;
      // One run names its Job, and Open goes to it.
      let started: StartedJob | undefined;
      await each(
        rows,
        async (r) => {
          const res = await apiClient.post<{ data?: { job?: string } }>(pathOf(r, ctx, "/trigger"), {}, { cluster: r.cluster });
          started = { cronJob: nameOf(r), namespace: r.obj.metadata.namespace ?? "", job: res?.data?.job, cluster: r.cluster };
        },
        (ok) => {
          if (ok.length > 1) return t("resourceList.actions.triggered", { count: ok.length });
          if (started) toastJobStarted(started, (href) => ctx.navigate(href));
          return undefined;
        },
        () => t("resourceDetail.cronRunFailed"),
        "resourceList.actions.triggering",
      );
    },
  },
  {
    id: "suspend", label: () => t("resourceList.actions.suspend"), icon: PauseCircle, key: "s", bulk: true, mutates: true, anyCluster: true,
    needs: { verb: "update", action: "cronjob:suspend" },
    when: (r) => !suspended(r),
    run: async (rows, ctx) => {
      if (!(await askFirst(rows, "suspend"))) return;
      await each(
        rows,
        (r) => apiClient.post(pathOf(r, ctx, "/suspend"), undefined, { cluster: r.cluster }),
        (ok) => (ok.length === 1 ? t("resourceDetail.cronSuspended", { name: nameOf(ok[0]!) }) : t("resourceList.actions.suspended", { count: ok.length })),
        () => t("resourceDetail.cronSuspendFailed"),
        "resourceList.actions.suspending",
      );
      refresh(ctx);
    },
  },
  {
    id: "resume", label: () => t("resourceList.actions.resume"), icon: PlayCircle, key: "s", bulk: true, mutates: true, anyCluster: true,
    needs: { verb: "update", action: "cronjob:suspend" },
    when: suspended,
    run: async (rows, ctx) => {
      if (!(await askFirst(rows, "resume"))) return;
      await each(
        rows,
        (r) => apiClient.post(pathOf(r, ctx, "/resume"), undefined, { cluster: r.cluster }),
        (ok) => (ok.length === 1 ? t("resourceDetail.cronResumed", { name: nameOf(ok[0]!) }) : t("resourceList.actions.resumed", { count: ok.length })),
        () => t("resourceDetail.cronResumeFailed"),
        "resourceList.actions.resuming",
      );
      refresh(ctx);
    },
  },
  setImageAction,
];

/** Shift-K, k9s's kill: delete with no grace period, after the delete dialog. */
export const forceDeleteAction: KindAction = {
  id: "forceDelete", label: () => t("resourceList.actions.forceDelete"), icon: Zap, key: "K", bulk: true, mutates: true, danger: true, anyCluster: true,
  needs: { verb: "delete", action: "pod:delete" },
  run: async (rows, ctx) => {
    const { deleteObjects } = await import("@/components/resource-list/deleteObjects");
    await deleteObjects(ctx.kind, rows, { force: true });
  },
};
