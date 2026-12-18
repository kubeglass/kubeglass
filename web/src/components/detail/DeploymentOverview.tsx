// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { GitBranch, Pause } from "lucide-react";
import { memo, useMemo } from "react";

import { useReplicaSets } from "@/hooks/kube-query";
import { revisionAge, useRevisionTimes } from "@/hooks/observability/useRevisionTimes";
import { t } from "@/i18n";
import { kubectlRollout, onContext } from "@/lib/kubectl";
import { usePendingRollout } from "@/lib/pending-rollouts";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { Deployment, ReplicaSet } from "@/types/kubernetes";

import { DrillableLabelSet, DrillableLink } from "./DrillableLink";
import { RolloutPendingBar } from "./RolloutPendingBar";
import { MetaRow } from "./shared";

/** Revisions listed under the rollout. */
const MAX_REVISIONS = 6;

const revisionOf = (o: { metadata?: { annotations?: Record<string, string> } }) =>
  Number(o.metadata?.annotations?.["deployment.kubernetes.io/revision"] ?? 0) || 0;

type Tone = "success" | "warning" | "error";
const BAR: Record<Tone, string> = { success: "bg-status-success", warning: "bg-status-warning", error: "bg-status-error" };
const SUMMARY: Record<Tone, string> = { success: "text-content-secondary", warning: "text-status-warning", error: "text-status-error" };

/**
 * How far the rollout is, as kubectl rollout status reads it: done once the
 * controller has seen the spec and every replica is updated and available
 * with no old pod left, failed when it passed its progress deadline. The
 * bar is the current revision's ready pods; the Deployment's readyReplicas
 * counts the old ReplicaSet's too, so a stuck surge rollout read as done.
 * Until the ReplicaSets load, the new revision's ready pods are estimated
 * from the status: the available ones that aren't old.
 */
function rolloutState(d: Deployment, desired: number, current: ReplicaSet | undefined): { tone: Tone; newReady: number; oldReady: number } {
  const st = (d?.status ?? {}) as { observedGeneration?: number; replicas?: number; readyReplicas?: number; updatedReplicas?: number; availableReplicas?: number; conditions?: Array<{ type?: string; status?: string; reason?: string }> };
  const updated = st.updatedReplicas ?? 0;
  const total = st.replicas ?? 0;
  const available = st.availableReplicas ?? 0;
  const seen = (st.observedGeneration ?? 0) >= ((d?.metadata as { generation?: number } | undefined)?.generation ?? 0);
  const stuck = !!st.conditions?.some((c) => c.type === "Progressing" && c.status === "False" && c.reason === "ProgressDeadlineExceeded");
  const done = seen && updated >= desired && total <= updated && available >= updated;
  const newReady = current ? (current.status?.readyReplicas ?? 0) : done ? desired : Math.max(0, available - (total - updated));
  const oldReady = Math.max(0, (st.readyReplicas ?? 0) - newReady);
  return { tone: stuck ? "error" : done ? "success" : "warning", newReady, oldReady };
}

/**
 * A Deployment's rollout: how many replicas are ready, updated and
 * available, its strategy, and the ReplicaSet behind each revision with the
 * images it runs, newest first. After a scale or a restart from KubeGlass it
 * says how far that has come until the status catches up, and it says when
 * the Deployment is paused, which holds every rollout back.
 */
export const DeploymentOverview = memo(function DeploymentOverview({ data, namespace: _ns }: { data: Deployment; namespace?: string }) {
  const ns = _ns ?? data?.metadata?.namespace ?? "";
  const context = useAppStore((s) => s.currentContext) || undefined;
  const name = data?.metadata?.name ?? "";
  const { data: replicaSets } = useReplicaSets(ns);

  const revisions = useMemo(() => (replicaSets ?? [])
    .filter((rs: ReplicaSet) => rs.metadata?.ownerReferences?.some((o: { kind: string; name: string }) => o.kind === "Deployment" && o.name === name))
    .sort((a, b) => revisionOf(b) - revisionOf(a)), [replicaSets, name]);
  const rolledOut = useRevisionTimes(ns, name, data?.metadata?.uid);

  const desired = data?.spec?.replicas ?? 1;
  const ready = data?.status?.readyReplicas ?? 0;
  const updated = data?.status?.updatedReplicas ?? 0;
  const available = data?.status?.availableReplicas ?? 0;
  const current = revisionOf(data);
  const rollout = rolloutState(data, desired, revisions.find((rs) => revisionOf(rs) === current));
  const strategy = data?.spec?.strategy?.type ?? "RollingUpdate";
  const ru = data?.spec?.strategy?.rollingUpdate;
  const minReady = (data?.spec as { minReadySeconds?: number } | undefined)?.minReadySeconds;
  const pending = usePendingRollout("Deployment", ns, name, data);
  const paused = data?.spec?.paused === true;

  return (
    <section className="kg-card-flat p-4 space-y-4" aria-label={t("deploymentOverview.rollout")}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-2 kg-section-title">
          {t("deploymentOverview.rollout")}
          {paused && <span className="rounded bg-status-warning-muted px-1.5 py-0.5 text-xs font-medium text-status-warning">{t("deploymentOverview.paused")}</span>}
        </h2>
        <span className={cn("text-xs", pending ? "text-content-tertiary" : SUMMARY[rollout.tone])}>
          {t("deploymentOverview.summary", { ready, desired, updated, available })}
        </span>
      </div>

      {pending ? <RolloutPendingBar progress={pending} /> : (
        <div className="space-y-1.5">
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-inset" aria-hidden="true">
            <div data-testid="rollout-bar" className={cn("h-full rounded-full", BAR[rollout.tone])} style={{ width: `${desired ? Math.min(100, (rollout.newReady / desired) * 100) : 100}%` }} />
          </div>
          {rollout.tone !== "success" && rollout.oldReady > 0 && (
            <p className="text-xs text-content-tertiary">{t("deploymentOverview.oldServes", { count: rollout.oldReady })}</p>
          )}
        </div>
      )}

      {paused && (
        <p className="flex items-start gap-2 rounded-md bg-status-warning-muted px-3 py-2 text-xs text-content">
          <Pause className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
          <span>{t("deploymentOverview.pausedNote", { command: onContext(kubectlRollout("resume", { word: "deployment", namespaced: true }, name, ns), context) })}</span>
        </p>
      )}

      <dl className="space-y-2 text-sm">
        <MetaRow label={t("deploymentOverview.strategy")} value={
          ru && strategy === "RollingUpdate"
            ? t("deploymentOverview.rollingUpdate", { surge: String(ru.maxSurge ?? "25%"), unavailable: String(ru.maxUnavailable ?? "25%") })
            : strategy
        } />
        {minReady != null && <MetaRow label={t("deploymentOverview.minReady")} value={`${minReady}s`} />}
        {data?.spec?.selector?.matchLabels && (
          <MetaRow label={t("deploymentOverview.selector")}>
            <DrillableLabelSet labels={data.spec.selector.matchLabels} />
          </MetaRow>
        )}
      </dl>

      {revisions.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="flex items-center gap-1.5 text-xs text-content-tertiary">
            <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
            {t("deploymentOverview.revisions")}
          </h3>
          <ul className="space-y-1">
            {revisions.slice(0, MAX_REVISIONS).map((rs) => {
              const rev = revisionOf(rs);
              const live = rev === current;
              const age = revisionAge(rolledOut.get(rev), rs.metadata?.creationTimestamp);
              const images = ((rs.spec as { template?: { spec?: { containers?: Array<{ image?: string }> } } })?.template?.spec?.containers ?? [])
                .map((c) => c.image).filter(Boolean).join(", ");
              return (
                <li key={rs.metadata?.uid ?? rs.metadata?.name} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-surface-inset/60">
                  <span className="w-10 shrink-0 font-mono text-content-tertiary">#{rev || "?"}</span>
                  <DrillableLink kind="replicaset" name={rs.metadata?.name ?? ""} namespace={ns} truncate />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-content-tertiary" title={images}>{images}</span>
                  <span className="shrink-0 font-mono text-content-secondary">{rs.status?.readyReplicas ?? 0}/{rs.spec?.replicas ?? 0}</span>
                  <span className="w-12 shrink-0 text-right text-content-tertiary" title={age.title}>{age.text}</span>
                  {live && <span className="shrink-0 rounded bg-accent-muted px-1.5 py-0.5 text-xs font-medium text-accent">{t("deploymentOverview.current")}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
});
