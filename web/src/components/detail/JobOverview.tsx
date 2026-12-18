// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { t } from "@/i18n";
import { jobTiming } from "@/lib/job-timing";
import { formatAge, formatSpan } from "@/lib/utils";
import type { Job } from "@/types/kubernetes";

import { MetaRow } from "./shared";
/** Shows Job execution details: completions, parallelism, active/failed counts, and timing. */
export const JobOverview = memo(function JobOverview({ data }: { data: Job }) {
  const started = data?.status?.startTime;
  const timing = jobTiming(data);
  return (
    <div className="kg-card-flat p-4 space-y-4">
      <h2 className="kg-section-title">{t("jobOverview.jobInfo")}</h2>
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("jobOverview.completions")} value={`${data?.status?.succeeded ?? 0} / ${data?.spec?.completions ?? 1}`} />
        <MetaRow label={t("jobOverview.parallelism")} value={String(data?.spec?.parallelism ?? 1)} />
        <MetaRow label={t("jobOverview.active")} value={String(data?.status?.active ?? 0)} />
        <MetaRow label={t("common.failed")} value={String(data?.status?.failed ?? 0)} />
        <MetaRow label={t("jobOverview.backoffLimit")} value={String(data?.spec?.backoffLimit ?? 6)} />
        {started && <MetaRow label={t("jobOverview.started")} value={t("common.ago", { age: formatAge(started) })} />}
        {timing && <MetaRow label={t("jobOverview.duration")} value={t(`jobOverview.durationState.${timing.state}`, { duration: formatSpan(timing.ms) })} />}
      </dl>
    </div>
  );
});