// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { t } from "@/i18n";
import type { DaemonSet } from "@/types/kubernetes";

import { MetaRow } from "./shared";
/** Shows DaemonSet scheduling info: desired/current/ready counts and update strategy. */
export const DaemonSetOverview = memo(function DaemonSetOverview({ data }: { data: DaemonSet }) {
  return (
    <div className="kg-card-flat p-4 space-y-4">
      <h2 className="kg-section-title">{t("daemonSetOverview.daemonsetInfo")}</h2>
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("daemonSetOverview.desired")} value={String(data?.status?.desiredNumberScheduled ?? 0)} />
        <MetaRow label={t("daemonSetOverview.current")} value={String(data?.status?.currentNumberScheduled ?? 0)} />
        <MetaRow label={t("common.ready")} value={String(data?.status?.numberReady ?? 0)} />
        <MetaRow label={t("daemonSetOverview.updated")} value={String(data?.status?.updatedNumberScheduled ?? 0)} />
        <MetaRow label={t("daemonSetOverview.available")} value={String(data?.status?.numberAvailable ?? 0)} />
        <MetaRow label={t("daemonSetOverview.misscheduled")} value={String(data?.status?.numberMisscheduled ?? 0)} />
        <MetaRow label={t("daemonSetOverview.updateStrategy")} value={data?.spec?.updateStrategy?.type ?? "RollingUpdate"} />
      </dl>
    </div>
  );
});