// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { History } from "lucide-react";
import { memo, useId, useMemo } from "react";
import { Link } from "react-router";

import { InlineError } from "@/components/ui/InlineError";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { listHref, objectHref } from "@/kinds/paths";
import { stateLabel, TONE_DOT, TONE_TEXT } from "@/kinds/status";
import type { Row } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { useObjects } from "@/kinds/useObjects";
import { ApiError } from "@/lib/api";
import { jobTiming } from "@/lib/job-timing";
import { cn, formatAge, formatSpan } from "@/lib/utils";
import type { CronJob } from "@/types/kubernetes";

/** Jobs shown; the rest are in the Jobs list. */
const MAX_ROWS = 20;

/** Narrow cards leave out Age, then Duration, then Completions (as PodsCard does). */
const COL = {
  completions: "kg-num hidden @min-[22rem]:table-cell",
  duration: "kg-num hidden @min-[28rem]:table-cell",
  age: "kg-num hidden @min-[34rem]:table-cell",
} as const;

const created = (r: Row) => Date.parse(r.obj.metadata.creationTimestamp ?? "") || 0;

/**
 * The Jobs a CronJob started, newest first, from the watched Job list of
 * its namespace. A Job is the CronJob's when any of its owner references
 * names the CronJob's uid, controller or not: a Job another tool started
 * from it may name it without the controller flag.
 */
export const CronJobJobs = memo(function CronJobJobs({ cronJob }: { cronJob: CronJob }) {
  const registry = useKindRegistry();
  const jobs = registry.resolve("jobs");
  const namespace = cronJob.metadata.namespace ?? "";
  const uid = cronJob.metadata.uid;
  const { data, isLoading, error, refetch } = useObjects(jobs, { namespace });
  const now = useNow();
  const titleId = useId();

  const rows = useMemo(() => (data?.rows ?? [])
    .filter((r) => !!uid && (r.obj.metadata.ownerReferences ?? []).some((o) => o.uid === uid))
    .sort((a, b) => created(b) - created(a) || a.obj.metadata.name.localeCompare(b.obj.metadata.name)), [data, uid]);
  const shown = rows.slice(0, MAX_ROWS);
  const more = rows.length - shown.length;

  let body;
  if (isLoading && !data) {
    body = (
      <div className="space-y-2" role="status" aria-label={t("cronJobJobs.loading")}>
        {[0, 1].map((i) => <div key={i} className="h-7 kg-skeleton" />)}
      </div>
    );
  } else if (error && !data) {
    body = error instanceof ApiError && error.status === 403
      ? <p className="text-xs text-content-secondary">{t("cronJobJobs.cantList", { namespace })}</p>
      : <InlineError compact message={t("cronJobJobs.loadFailed")} onRetry={() => refetch()} />;
  } else if (rows.length === 0) {
    body = <p className="text-xs text-content-tertiary">{t("cronJobJobs.none")}</p>;
  } else {
    body = (
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-border text-left text-content-tertiary">
              <th scope="col" className="w-full max-w-0 py-1.5 pr-3 font-medium">{t("common.name")}</th>
              <th scope="col" className="whitespace-nowrap py-1.5 pr-3 font-medium">{t("common.status")}</th>
              <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.completions)}>{t("jobOverview.completions")}</th>
              <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.duration)}>{t("jobOverview.duration")}</th>
              <th scope="col" className={cn("py-1.5 font-medium", COL.age)}>{t("common.age")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const { name, creationTimestamp } = r.obj.metadata;
              const timing = jobTiming(r.obj as Parameters<typeof jobTiming>[0], now);
              const tone = r.summary?.tone ?? "neutral";
              return (
                <tr key={r.obj.metadata.uid ?? name} className="border-b border-border/60 align-middle last:border-0">
                  <td className="w-full max-w-0 py-1.5 pr-3">
                    {jobs
                      ? <Link to={objectHref(jobs, namespace, name)} className="block truncate font-mono text-accent hover:underline" title={name}>{name}</Link>
                      : <span className="block truncate font-mono" title={name}>{name}</span>}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-3">
                    <span className={cn("inline-flex items-center gap-1.5", TONE_TEXT[tone])}>
                      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE_DOT[tone])} aria-hidden="true" />
                      {stateLabel(r.summary) || "-"}
                    </span>
                  </td>
                  <td className={cn("py-1.5 pr-3 font-mono", COL.completions)}>{r.summary?.ready ?? "-"}</td>
                  <td className={cn("py-1.5 pr-3 font-mono text-content-secondary", COL.duration)}>{timing ? formatSpan(timing.ms) : "-"}</td>
                  <td className={cn("py-1.5 text-content-tertiary", COL.age)}>{creationTimestamp ? formatAge(creationTimestamp) : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {more > 0 && (
          <Link to={listHref("jobs", { ns: namespace })} className="mt-2 inline-block text-xs text-accent hover:text-accent/80">
            {t("cronJobJobs.more", { count: more })}
          </Link>
        )}
      </div>
    );
  }

  return (
    <section className="@container kg-card-flat p-4 space-y-3" aria-labelledby={titleId}>
      <h2 id={titleId} className="kg-section-title">
        <History className="h-4 w-4" aria-hidden="true" />
        {data ? t("cronJobJobs.title", { n: rows.length }) : t("kinds.jobs")}
      </h2>
      {body}
    </section>
  );
});
