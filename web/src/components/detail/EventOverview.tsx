// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An Event: what happened (type, reason, message), to which object, how
 * often and when, and what reported it. It reads core/v1 Events, the only
 * Event kind the registry lists (it leaves events.k8s.io out), including
 * those written the new way: a series instead of a count, eventTime
 * instead of the timestamps, reportingComponent instead of source.
 */
import { memo, useId } from "react";

import { t } from "@/i18n";
import { eventCount, eventLastSeen, involvedNamespace } from "@/kinds/columns/cluster";
import { eventTypeText } from "@/kinds/status";
import type { KubeObject } from "@/kinds/types";
import { formatDateTime } from "@/lib/date-format";
import { cn, formatAge } from "@/lib/utils";

import { ObjectRefLink } from "./ObjectRefLink";
import { MetaRow } from "./shared";

interface EventFields {
  type?: string;
  reason?: string;
  message?: string;
  action?: string;
  firstTimestamp?: string;
  eventTime?: string;
  involvedObject?: ObjectRef;
  source?: { component?: string; host?: string };
  reportingComponent?: string;
  reportingInstance?: string;
}

interface ObjectRef {
  apiVersion?: string;
  kind?: string;
  name?: string;
  namespace?: string;
  fieldPath?: string;
}

function When({ at }: { at: string | undefined }) {
  if (!at) return <span className="text-content-tertiary">-</span>;
  return <time dateTime={at} title={formatDateTime(at, { seconds: true })}>{t("overviewTab.ago", { age: formatAge(at) })}</time>;
}

export const EventOverview = memo(function EventOverview({ data }: { data: KubeObject }) {
  const id = useId();
  const e = data as unknown as EventFields;
  const type = e.type || "Normal";
  const message = e.message;
  const object = e.involvedObject;
  const first = e.firstTimestamp || e.eventTime;
  const reporter = e.reportingComponent || e.source?.component;
  const host = e.source?.host || e.reportingInstance;
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("eventOverview.title")}</h2>
      {message && <p className="whitespace-pre-wrap break-words text-sm text-content">{message}</p>}
      <dl className="text-sm">
        <MetaRow label={t("eventOverview.type")}>
          <span className={cn(type === "Warning" ? "font-medium text-status-warning" : "text-content-secondary")}>{eventTypeText(type)}</span>
        </MetaRow>
        <MetaRow label={t("eventOverview.reason")} value={e.reason || "-"} mono />
        {e.action && <MetaRow label={t("eventOverview.action")} value={e.action} mono />}
        <MetaRow label={t("eventOverview.object")}>
          {object?.kind && object.name ? (
            <span className="flex flex-col items-end gap-0.5">
              <ObjectRefLink kind={object.kind} apiVersion={object.apiVersion} namespace={involvedNamespace(data)} name={object.name} />
              {object.fieldPath && <span className="font-mono text-xs text-content-tertiary">{object.fieldPath}</span>}
            </span>
          ) : "-"}
        </MetaRow>
        <MetaRow label={t("eventOverview.count")} value={String(eventCount(data))} />
        <MetaRow label={t("eventOverview.firstSeen")}><When at={first} /></MetaRow>
        <MetaRow label={t("eventOverview.lastSeen")}><When at={eventLastSeen(data)} /></MetaRow>
        <MetaRow label={t("eventOverview.reportedBy")} value={reporter ? (host ? t("eventOverview.reporterOn", { reporter, host }) : reporter) : "-"} />
      </dl>
    </section>
  );
});
