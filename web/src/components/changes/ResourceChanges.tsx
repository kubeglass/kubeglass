// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** An object's changes, newest first, for its detail page's History tab. */
import { Clock } from "lucide-react";
import { memo } from "react";

import { ActionPill, ChangeFields } from "@/components/changes/ChangeFields";
import { ChangeMeta } from "@/components/changes/ChangeMeta";
import { type HistoryState, RECORDED_KINDS, useChanges } from "@/hooks/observability/useChanges";
import { sentenceGap, t } from "@/i18n";
import { automaticSinceText, changeAgo, changeWhen, RECORDS_OF, recordsRead, unreadText, unrecordedText } from "@/lib/change-history";
import { formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/**
 * What the History tab says it holds: KubeGlass's record from when it
 * started, and for workloads and config, what the cluster's own records
 * say from before (internal/changes/history.go), once KubeGlass has read
 * them.
 */
function introText(resource: string, since: string, history: HistoryState | undefined): string {
  const ago = since ? formatAge(since) : "";
  const records = RECORDS_OF[resource];
  const read = records ? recordsRead(history, records) : "unknown";
  if (read === "unread") return ago ? t("changes.objectIntroUnread", { ago, records: unreadText(history, records) }) : t("changes.introStarting");
  if (!records || read === "unknown") return ago ? t("changes.objectIntro", { ago }) : t("changes.introStarting");
  const workload = resource !== "configmaps" && resource !== "secrets";
  if (read === "reading") return t(workload ? "changes.objectIntroWorkloadReading" : "changes.objectIntroConfigReading");
  if (workload) return ago ? t("changes.objectIntroWorkload", { ago }) : t("changes.introStartingWorkload");
  return ago ? t("changes.objectIntroConfig", { ago }) : t("changes.introStartingConfig");
}

/** What an empty History tab says, by whether the cluster's records were read. */
function emptyText(resource: string, history: HistoryState | undefined): string {
  const records = RECORDS_OF[resource];
  switch (records ? recordsRead(history, records) : "unknown") {
    case "read":
      return t("changes.objectEmptyHistory");
    case "reading":
      return t("changes.emptyReading");
  }
  return t("changes.objectEmpty");
}

export const ResourceChanges = memo(function ResourceChanges({ kind, namespace, name }: { kind: string; namespace?: string; name: string }) {
  const resource = RECORDED_KINDS[kind.toLowerCase()];
  const { data, isLoading } = useChanges({ resource, namespace, name, automatic: true }, { enabled: !!resource });
  const since = data?.since && !data.since.startsWith("0001") ? data.since : "";
  const hour12 = useAppStore((s) => s.timeFormat === "12h");

  if (isLoading) return null;
  const list = data?.changes ?? [];
  // KubeGlass doesn't record the kind in this namespace: its credentials may not list it here, or it is left out.
  const unrecorded = !!resource && !!data?.unrecorded?.includes(resource);
  return (
    <div className="space-y-3">
      <p className="text-xs text-content-tertiary">
        {unrecorded
          ? unrecordedText([resource], data, namespace) + sentenceGap() + t("changes.objectNotShown")
          : [introText(resource ?? "", since, data?.history), automaticSinceText(data?.automaticSince)].filter(Boolean).join(sentenceGap())}
      </p>
      {list.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-8 text-content-tertiary">
          <Clock className="mb-3 h-10 w-10 opacity-40" aria-hidden="true" />
          <p className="text-sm">{unrecorded ? t("changes.objectEmptyUnrecorded") : emptyText(resource ?? "", data?.history)}</p>
        </div>
      ) : (
        <ol className="space-y-3" aria-label={t("changes.objectList")}>
          {list.map((c) => (
            <li key={c.id} className="kg-card-flat space-y-2 p-3">
              <p className="flex flex-wrap items-center gap-2 text-xs">
                <ActionPill action={c.action} />
                <span className="text-content-secondary" title={changeWhen(c, hour12)}>{changeAgo(c)}</span>
                {c.automatic && <span className="text-content-tertiary">{t("changes.automatic")}</span>}
                {(c.count ?? 0) > 1 && <span className="tabular-nums text-content-tertiary">{t("changes.updates", { count: c.count })}</span>}
              </p>
              {c.action === "updated" && <ChangeFields change={c} />}
              <ChangeMeta change={c} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
});
