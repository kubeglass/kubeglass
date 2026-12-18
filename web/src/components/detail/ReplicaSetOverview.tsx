// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { t } from "@/i18n";
import type { ReplicaSet } from "@/types/kubernetes";

import { MetaRow } from "./shared";
/** Displays ReplicaSet replica counts: desired, ready, available, and fully-labeled. */
export const ReplicaSetOverview = memo(function ReplicaSetOverview({ data }: { data: ReplicaSet }) {
  return (
    <div className="kg-card-flat p-4 space-y-4">
      <h2 className="kg-section-title">{t("replicaSetOverview.replicasetInfo")}</h2>
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("replicaSetOverview.replicas")} value={`${data?.status?.readyReplicas ?? 0} / ${data?.spec?.replicas ?? 0}`} />
        <MetaRow label={t("replicaSetOverview.available")} value={String(data?.status?.availableReplicas ?? 0)} />
        <MetaRow label={t("replicaSetOverview.fullyLabeled")} value={String(data?.status?.fullyLabeledReplicas ?? 0)} />
      </dl>
    </div>
  );
});