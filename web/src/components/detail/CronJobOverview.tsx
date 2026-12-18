// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { t } from "@/i18n";
import { formatAge } from "@/lib/utils";
import type { CronJob } from "@/types/kubernetes";

import { MetaRow } from "./shared";
/** "5m ago", or Never for a time the CronJob hasn't had. */
const when = (time: string | undefined) => (time ? t("common.ago", { age: formatAge(time) }) : t("cronJobOverview.never"));

/** Displays CronJob schedule, concurrency policy, job history, and last execution times. */
export const CronJobOverview = memo(function CronJobOverview({ data }: { data: CronJob }) {
  return (
    <div className="kg-card-flat p-4 space-y-4">
      <h2 className="kg-section-title">{t("cronJobOverview.cronjobInfo")}</h2>
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("cronJobOverview.schedule")} value={data?.spec?.schedule ?? "-"} mono />
        <MetaRow label={t("cronJobOverview.suspend")} value={data?.spec?.suspend ? t("resourceList.yes") : t("resourceList.no")} />
        <MetaRow label={t("cronJobOverview.concurrencyPolicy")} value={data?.spec?.concurrencyPolicy ?? "Allow"} />
        <MetaRow label={t("cronJobOverview.activeJobs")} value={String(data?.status?.active?.length ?? 0)} />
        <MetaRow label={t("cronJobOverview.lastScheduled")} value={when(data?.status?.lastScheduleTime)} />
        <MetaRow label={t("cronJobOverview.lastSuccessful")} value={when(data?.status?.lastSuccessfulTime)} />
        {data?.spec?.startingDeadlineSeconds && (
          <MetaRow label={t("cronJobOverview.deadline")} value={`${data.spec.startingDeadlineSeconds}s`} />
        )}
        {data?.spec?.successfulJobsHistoryLimit != null && (
          <MetaRow label={t("cronJobOverview.historySuccess")} value={String(data.spec.successfulJobsHistoryLimit)} />
        )}
        {data?.spec?.failedJobsHistoryLimit != null && (
          <MetaRow label={t("cronJobOverview.historyFailed")} value={String(data.spec.failedJobsHistoryLimit)} />
        )}
      </dl>
    </div>
  );
});