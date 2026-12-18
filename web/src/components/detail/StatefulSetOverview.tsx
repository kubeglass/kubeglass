// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { t } from "@/i18n";
import { usePendingRollout } from "@/lib/pending-rollouts";
import type { StatefulSet } from "@/types/kubernetes";

import { DrillableLink } from "./DrillableLink";
import { RolloutPendingBar } from "./RolloutPendingBar";
import { MetaRow } from "./shared";
/**
 * Renders StatefulSet details: replicas, update strategy, pod management
 * policy, and volume claim templates. With the OnDelete strategy it says
 * how many pods still run an older template.
 */
export const StatefulSetOverview = memo(function StatefulSetOverview({ data, namespace }: { data: StatefulSet; namespace?: string }) {
  const ns = namespace ?? data?.metadata?.namespace ?? "";
  const pending = usePendingRollout("StatefulSet", ns, data?.metadata?.name ?? "", data);
  // With OnDelete, a new template reaches a pod only when the pod is deleted.
  // The controller never moves currentRevision on for OnDelete, so the
  // revisions differ for good after a change: count the pods instead.
  const onDelete = data?.spec?.updateStrategy?.type === "OnDelete";
  const outdated = onDelete && !!data?.status?.updateRevision && data.status.updateRevision !== data.status.currentRevision
    && (data.status.updatedReplicas ?? 0) < (data.spec.replicas ?? 0);
  return (
    <div className="kg-card-flat p-4 space-y-4">
      <h2 className="kg-section-title">{t("statefulSetOverview.statefulsetInfo")}</h2>
      {pending && <RolloutPendingBar progress={pending} />}
      {outdated && (
        <p className="rounded-md bg-status-warning-muted px-3 py-2 text-xs text-content">
          {t("statefulSetOverview.onDeleteOutdated", { updated: data.status.updatedReplicas ?? 0, total: data.spec.replicas ?? 0 })}
        </p>
      )}
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("statefulSetOverview.replicas")} value={`${data?.status?.readyReplicas ?? 0} / ${data?.spec?.replicas ?? 0}`} />
        <MetaRow label={t("statefulSetOverview.current")} value={String(data?.status?.currentReplicas ?? 0)} />
        <MetaRow label={t("statefulSetOverview.updated")} value={String(data?.status?.updatedReplicas ?? 0)} />
        <MetaRow label={t("statefulSetOverview.updateStrategy")} value={data?.spec?.updateStrategy?.type ?? "RollingUpdate"} />
        <MetaRow label={t("statefulSetOverview.podManagement")} value={data?.spec?.podManagementPolicy ?? "OrderedReady"} />
        <MetaRow label={t("statefulSetOverview.serviceName")}>
          {data?.spec?.serviceName ? (
            <DrillableLink kind="service" name={data.spec.serviceName} namespace={ns} />
          ) : (
            <span className="text-content-tertiary">-</span>
          )}
        </MetaRow>
      </dl>
      {(data?.spec?.volumeClaimTemplates?.length ?? 0) > 0 && (
        <div className="mt-3">
          <h3 className="text-xs text-content-tertiary mb-2">{t("statefulSetOverview.volumeClaimTemplates")}</h3>
          <div className="space-y-2">
            {data.spec.volumeClaimTemplates?.map((vct: { metadata?: { name?: string }; spec?: { accessModes?: string[]; resources?: { requests?: { storage?: string } }; storageClassName?: string } }, i: number) => (
              <div key={i} className="p-3 rounded-lg bg-surface-inset border border-border text-xs">
                <div className="font-medium text-content">{vct.metadata?.name ?? /* i18n-ignore */ `claim-${i}`}</div>
                <div className="text-content-tertiary mt-1 flex items-center gap-1 flex-wrap">
                  <span>{(vct.spec?.accessModes ?? []).join(", ")} - {vct.spec?.resources?.requests?.storage ?? "-"}</span>
                  {vct.spec?.storageClassName && (
                    <span className="inline-flex items-center gap-1">
                      (<DrillableLink kind="storageclass" name={vct.spec.storageClassName} namespace="_" />)
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});