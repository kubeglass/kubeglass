// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The toast after Run now on a CronJob, from its page or a list: it names
 * the Job the run created, and Open goes to that Job's page.
 */
import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

export interface StartedJob {
  cronJob: string;
  namespace: string;
  /** The Job's name, as the trigger call answers it. */
  job?: string;
  /** The CronJob's cluster; the current one when unset. */
  cluster?: string;
}

/**
 * Says the run started. Open names the Job's cluster in the address when
 * the user is on another one by then, so it opens where the Job runs.
 * Without the Job's name it says only that a Job started.
 */
export function toastJobStarted(run: StartedJob, open: (href: string) => void): void {
  const jobs = currentRegistry().resolve("jobs");
  const job = run.job;
  if (!job || !jobs) {
    kubeToast.success(t("resourceDetail.cronStarted", { name: run.cronJob }));
    return;
  }
  const cluster = run.cluster || useAppStore.getState().currentContext;
  kubeToast.action(t("resourceDetail.cronStartedJob", { job }), t("resourceDetail.openJob"), () => {
    const other = cluster && cluster !== useAppStore.getState().currentContext ? cluster : undefined;
    open(objectHref(jobs, run.namespace, job, { ctx: other }));
  });
}
