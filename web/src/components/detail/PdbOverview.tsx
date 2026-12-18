// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A PodDisruptionBudget's Overview: how many of its pods are healthy
 * against how many it keeps, how many may go now, and for each node its
 * pods run on whether a drain would get past it. The pods it covers are in
 * the Pods card under it.
 */
import { ArrowDownToLine, ShieldAlert } from "lucide-react";
import { memo, useId, useMemo } from "react";

import { useNodes, usePodDisruptionBudgets, usePods } from "@/hooks/kube-query";
import { hasMessage, t } from "@/i18n";
import { drainChecks, type NodeDrainCheck, type Pdb, pdbBudget, wantsEveryPod } from "@/lib/pdb";
import { selectorString } from "@/lib/selector";
import { cn, namesWithMore } from "@/lib/utils";

import { ConditionList, type ExplainedCondition } from "./ConditionList";
import { DrillableLabelSet } from "./DrillableLink";
import { ObjectRefLink } from "./ObjectRefLink";
import { MetaRow } from "./shared";

/** Up to this many pods the bar draws one segment each. */
const MAX_SEGMENTS = 40;

/**
 * The pods it expects, healthy ones filled, with a line where the budget's
 * minimum ends: the healthy pods past the line are the ones that may go.
 */
function HealthBar({ healthy, desired, expected }: { healthy: number; desired: number; expected: number }) {
  const slots = Math.max(1, expected, healthy);
  const line = `${(Math.min(desired, slots) / slots) * 100}%`;
  const short = healthy < desired;
  return (
    <div className="relative" aria-hidden="true">
      {slots <= MAX_SEGMENTS ? (
        <div className="flex h-2.5 gap-0.5">
          {Array.from({ length: slots }, (_, i) => (
            <div key={i} className={cn("flex-1 first:rounded-l-full last:rounded-r-full", i < healthy ? (short ? "bg-status-warning" : "bg-status-success") : "bg-surface-inset")} />
          ))}
        </div>
      ) : (
        <div className="relative h-2.5 overflow-hidden rounded-full bg-surface-inset">
          <div className={cn("absolute inset-y-0 left-0", short ? "bg-status-warning" : "bg-status-success")} style={{ width: `${(healthy / slots) * 100}%` }} />
        </div>
      )}
      {desired > 0 && <div className="absolute -inset-y-1 w-0.5 rounded-full bg-content" style={{ left: `calc(${line} - 1px)` }} />}
    </div>
  );
}

const VERDICT_STYLE = {
  blocked: "border-status-error/30 bg-status-error-muted text-status-error",
  waits: "border-status-warning/30 bg-status-warning-muted text-status-warning",
  free: "border-border text-content-secondary",
} as const;

const VERDICT_DOT = { blocked: "bg-status-error", waits: "bg-status-warning", free: "bg-status-success" } as const;

function verdictText(c: NodeDrainCheck): string {
  if (c.shared.length > 0) return t("pdbOverview.drain.shared", { pods: namesWithMore(c.shared, 3), count: c.shared.length });
  const n = c.pods.length;
  if (c.nowhere) return t("pdbOverview.drain.nowhere", { count: c.evictNow, total: n });
  if (c.verdict === "blocked") return c.evictNow > 0 ? t("pdbOverview.drain.blockedSome", { count: c.evictNow, total: n }) : t("pdbOverview.drain.blocked", { count: n });
  if (c.verdict === "waits") return t("pdbOverview.drain.waits", { count: c.evictNow, total: n });
  return t("pdbOverview.drain.free", { count: n });
}

/** For each node the covered pods run on, what draining it would do with them. */
function DrainCheck({ checks, loading }: { checks: NodeDrainCheck[]; loading: boolean }) {
  const id = useId();
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <div className="space-y-1">
        <h2 id={id} className="kg-section-title">
          <ArrowDownToLine aria-hidden="true" />
          {t("pdbOverview.drain.title")}
        </h2>
        <p className="text-xs text-content-tertiary">{t("pdbOverview.drain.hint")}</p>
      </div>
      {loading ? (
        <div className="space-y-2" role="status" aria-label={t("podsCard.loading")}>
          {[0, 1].map((i) => <div key={i} className="kg-skeleton h-10" />)}
        </div>
      ) : checks.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("pdbOverview.drain.none")}</p>
      ) : (
        <ul className="divide-y divide-border">
          {checks.map((c) => (
            <li key={c.node} className="space-y-1 py-2.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="min-w-0 text-xs text-content-tertiary">
                  {t("pdbOverview.drain.node")} <ObjectRefLink kind="Node" name={c.node} showKind={false} />
                </span>
                <span className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs", VERDICT_STYLE[c.verdict])}>
                  <span className={cn("size-1.5 rounded-full", VERDICT_DOT[c.verdict])} aria-hidden />
                  {t(`pdbOverview.drain.verdict.${c.verdict}`)}
                </span>
              </div>
              <p className="text-xs text-content-secondary">{verdictText(c)}</p>
              <p className="break-words font-mono text-xs text-content-tertiary">
                {c.pods.map((p) => (p.healthy ? p.name : t("pdbOverview.drain.notReady", { name: p.name }))).join(", ")}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function explainPdbConditions(pdb: Pdb): ExplainedCondition[] {
  return (pdb.status?.conditions ?? []).map((c) => {
    const type = c.type ?? "";
    const known = type === "DisruptionAllowed";
    const ok = c.status === "True";
    const reasonKey = `pdbOverview.reason.${c.reason ?? ""}`;
    return {
      type,
      status: c.status,
      reason: c.reason,
      message: c.message || undefined,
      lastTransitionTime: c.lastTransitionTime,
      tone: ok ? "ok" : c.reason === "SyncFailed" ? "error" : "warn",
      title: known ? t(`pdbOverview.condition.${ok ? "true" : "false"}`) : type,
      explanation: c.reason && hasMessage(reasonKey) ? t(reasonKey) : undefined,
    };
  });
}

export const PdbOverview = memo(function PdbOverview({ data, namespace }: { data: Pdb; namespace: string }) {
  const id = useId();
  const { data: pods, isLoading } = usePods(namespace);
  const { data: budgets } = usePodDisruptionBudgets(namespace);
  // Where evicted pods could start again; without them (nodes not allowed) a drain that needs that waits.
  const { data: nodes } = useNodes();
  const st = data.status ?? {};
  const healthy = st.currentHealthy ?? 0;
  const desired = st.desiredHealthy ?? 0;
  const expected = st.expectedPods ?? 0;
  const allowed = st.disruptionsAllowed ?? 0;
  const budget = pdbBudget(data);
  const selector = data.spec?.selector;
  const selectsAll = !!selector && !selector.matchLabels && !selector.matchExpressions?.length;
  const checks = useMemo(
    () => drainChecks(data, pods ?? [], budgets ?? [], nodes),
    [data, pods, budgets, nodes],
  );
  const conditions = useMemo(() => explainPdbConditions(data), [data]);
  const disrupted = Object.keys(st.disruptedPods ?? {});
  const policy = data.spec?.unhealthyPodEvictionPolicy === "AlwaysAllow" ? "AlwaysAllow" : "IfHealthyBudget";

  return (
    <>
      <section className="kg-card-flat space-y-4 p-4" aria-labelledby={id}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id={id} className="kg-section-title">
            <ShieldAlert aria-hidden="true" />
            {t("pdbOverview.title")}
          </h2>
          <span className={cn("text-xs", expected > 0 && allowed === 0 ? "text-status-warning" : "text-content-secondary")}>
            {expected === 0 ? t("pdbOverview.state.noPods") : allowed === 0 ? t("pdbOverview.state.none") : t("pdbOverview.state.allows", { count: allowed })}
          </span>
        </div>

        {expected > 0 && (
          <div className="space-y-2">
            <HealthBar healthy={healthy} desired={desired} expected={expected} />
            <dl className="grid grid-cols-2 gap-2 text-xs @md:grid-cols-4">
              {([
                ["healthy", healthy],
                ["desired", desired],
                ["expected", expected],
                ["allowed", allowed],
              ] as const).map(([key, n]) => (
                <div key={key} className="min-w-0">
                  <dt className="text-content-tertiary">{t(`pdbOverview.${key}`)}</dt>
                  <dd className={cn("font-mono text-sm tabular-nums", key === "allowed" ? (n === 0 ? "font-semibold text-status-warning" : "font-semibold text-content") : "text-content-secondary")}>{n}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {wantsEveryPod(data) && (
          <p className="rounded-md border border-status-warning/30 bg-status-warning-muted px-3 py-2 text-xs text-content">
            {t("pdbOverview.wantsEvery", { count: expected })}
          </p>
        )}

        <dl className="text-sm">
          <MetaRow label={t("pdbOverview.budget")}>
            {budget ? (
              <span>
                {t(`pdbOverview.rule.${budget.rule}`, { value: budget.value })}
                <span className="ml-1.5 font-mono text-content-tertiary">{`${budget.rule}: ${budget.value}`}</span>
              </span>
            ) : <span className="text-content-tertiary">-</span>}
          </MetaRow>
          <MetaRow label={t("pdbOverview.selector")}>
            {selectsAll ? t("pdbOverview.selectsAll") : selector ? (
              <span className="flex flex-col items-end gap-1">
                {selector.matchLabels && <DrillableLabelSet labels={selector.matchLabels} className="justify-end" />}
                {(selector.matchExpressions?.length ?? 0) > 0 && (
                  <span className="break-all font-mono text-xs">{selectorString({ matchExpressions: selector.matchExpressions })}</span>
                )}
              </span>
            ) : <span className="text-content-tertiary">-</span>}
          </MetaRow>
          <MetaRow label={t("pdbOverview.unhealthy")} value={t(`pdbOverview.policy.${policy}`)} />
          {disrupted.length > 0 && <MetaRow label={t("pdbOverview.disrupted")} value={namesWithMore(disrupted, 3)} mono />}
        </dl>
      </section>

      <DrainCheck checks={checks} loading={isLoading && !pods} />
      <ConditionList conditions={conditions} />
    </>
  );
});
