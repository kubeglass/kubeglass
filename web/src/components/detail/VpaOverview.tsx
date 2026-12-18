// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A VerticalPodAutoscaler's Overview: what it targets and how it applies
 * its advice (the update mode), then per container and resource the
 * requests the pods use now against the recommendation and its bounds, and
 * its conditions in words.
 */
import { useQuery } from "@tanstack/react-query";
import { UnfoldVertical } from "lucide-react";
import { memo, useId, useMemo } from "react";

import { kubeRetry, usePods } from "@/hooks/kube-query";
import { hasMessage, t } from "@/i18n";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { apiClient, P } from "@/lib/api";
import { quantityValue } from "@/lib/quantity";
import {
  type ContainerPolicy,
  containerPolicy,
  currentRequests,
  type Fit,
  formatResource,
  type PodLikeForVpa,
  type RecommendationRow,
  recommendationRows,
  type Vpa,
  vpaConditionOk,
  vpaMode,
  type VpaTarget,
} from "@/lib/vpa";

import { ConditionList, type ExplainedCondition } from "./ConditionList";
import { ObjectRefLink } from "./ObjectRefLink";
import { MetaRow } from "./shared";

const FIT_TEXT: Record<Fit, string> = { under: "text-status-warning", over: "text-status-warning", unset: "text-status-warning", within: "text-content-tertiary", unknown: "text-content-tertiary" };

/**
 * Where the request sits against the recommendation: the band from the
 * lower to the upper bound, a mark at the target, a dot at the request.
 */
function RangeBar({ row }: { row: RecommendationRow }) {
  const lo = quantityValue(row.lower);
  const hi = quantityValue(row.upper);
  const target = quantityValue(row.target);
  const now = quantityValue(row.current);
  const scale = Math.max(hi ?? 0, target ?? 0, now ?? 0) * 1.1 || 1;
  const pct = (n: number) => `${Math.min(100, (n / scale) * 100)}%`;
  return (
    <div className="relative h-2.5" aria-hidden="true">
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-surface-inset" />
      {lo !== undefined && hi !== undefined && (
        <div className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-accent/30" style={{ left: pct(lo), width: `calc(${pct(hi)} - ${pct(lo)})` }} />
      )}
      {target !== undefined && <div className="absolute -inset-y-0.5 w-0.5 rounded-full bg-accent" style={{ left: `calc(${pct(target)} - 1px)` }} />}
      {now !== undefined && (
        <div className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface-elevated bg-content" style={{ left: pct(now) }} />
      )}
    </div>
  );
}

/** A container's policy as chips: not managed, min and max allowed, what it controls. */
function PolicyChips({ policy }: { policy: ContainerPolicy | undefined }) {
  if (!policy) return null;
  const amounts = (r: Record<string, string>) => Object.entries(r).map(([k, v]) => `${k} ${formatResource(k, v)}`).join(", ");
  const chips = [
    policy.mode === "Off" && t("vpaOverview.policy.off"),
    policy.minAllowed && t("vpaOverview.policy.min", { value: amounts(policy.minAllowed) }),
    policy.maxAllowed && t("vpaOverview.policy.max", { value: amounts(policy.maxAllowed) }),
    policy.controlledResources && t("vpaOverview.policy.controls", { value: policy.controlledResources.join(", ") }),
    policy.controlledValues === "RequestsOnly" && t("vpaOverview.policy.requestsOnly"),
  ].filter((c): c is string => !!c);
  if (chips.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label={t("vpaOverview.policy.label")}>
      {chips.map((c) => <li key={c} className="rounded-md border border-border bg-surface-inset px-2 py-0.5 font-mono text-xs text-content-secondary">{c}</li>)}
    </ul>
  );
}

function ResourceRow({ row }: { row: RecommendationRow }) {
  const fmt = (q: string | undefined) => formatResource(row.resource, q);
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="font-mono text-sm text-content">{row.resource}</span>
        <span className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="text-content-tertiary">{t("vpaOverview.now")}</span>
          <span className="font-mono tabular-nums text-content">{row.current !== undefined ? fmt(row.current) : t("vpaOverview.notSet")}</span>
          <span className="text-content-tertiary">{t("vpaOverview.target")}</span>
          <span className="font-mono font-semibold tabular-nums text-accent">{fmt(row.target) || "-"}</span>
        </span>
      </div>
      <RangeBar row={row} />
      <p className="flex flex-wrap gap-x-3 text-xs">
        <span className="text-content-tertiary">{t("vpaOverview.bounds", { lower: fmt(row.lower) || "-", upper: fmt(row.upper) || "-" })}</span>
        {row.fit !== "unknown" && <span className={FIT_TEXT[row.fit]}>{t(`vpaOverview.fit.${row.fit}`)}</span>}
      </p>
      {row.uncapped !== undefined && <p className="text-xs text-content-tertiary">{t("vpaOverview.capped", { value: fmt(row.uncapped) })}</p>}
    </li>
  );
}

function explainVpaConditions(vpa: Vpa): ExplainedCondition[] {
  return (vpa.status?.conditions ?? []).map((c) => {
    const type = c.type ?? "";
    const state = c.status === "True" ? "true" : "false";
    const titleKey = `vpaOverview.condition.${type}.${state}`;
    const explainKey = `vpaOverview.explain.${type}.${state}`;
    const ok = vpaConditionOk(c);
    return {
      type,
      status: c.status,
      reason: c.reason,
      message: c.message,
      lastTransitionTime: c.lastTransitionTime,
      tone: ok ? "ok" : type === "ConfigUnsupported" ? "error" : "warn",
      title: hasMessage(titleKey) ? t(titleKey) : type,
      explanation: hasMessage(explainKey) ? t(explainKey) : undefined,
    };
  });
}

export const VpaOverview = memo(function VpaOverview({ data, namespace }: { data: Vpa; namespace: string }) {
  const id = useId();
  const registry = useKindRegistry();
  const ref = data.spec?.targetRef;
  const targetKind = ref?.kind ? registry.forObject(ref.apiVersion, ref.kind) : undefined;
  const path = targetKind && ref?.name
    ? `/api/v1/namespaces/${P(namespace)}/${P(targetKind.resource)}/${P(ref.name)}${targetKind.group ? `?group=${encodeURIComponent(targetKind.group)}` : ""}`
    : "";
  const { data: target, isError: targetMissing } = useQuery<VpaTarget | undefined>({
    queryKey: ["vpa-target", targetKind?.group, targetKind?.resource, namespace, ref?.name],
    queryFn: async ({ signal }) => (await apiClient.get<{ data?: VpaTarget }>(path, { signal }))?.data,
    enabled: !!path,
    staleTime: 30_000,
    retry: kubeRetry,
  });
  const { data: pods } = usePods(namespace);
  const current = useMemo(() => currentRequests(target, (pods ?? []) as PodLikeForVpa[], namespace), [target, pods, namespace]);
  const rows = useMemo(() => recommendationRows(data, current), [data, current]);
  const containers = [...new Set(rows.map((r) => r.container))];
  const conditions = useMemo(() => explainVpaConditions(data), [data]);
  const mode = vpaMode(data);
  const minReplicas = data.spec?.updatePolicy?.minReplicas;
  const recommenders = (data.spec?.recommenders ?? []).map((r) => r.name).filter(Boolean);
  const modeKey = `vpaOverview.mode.${mode}`;

  return (
    <>
      <section className="kg-card-flat space-y-4 p-4" aria-labelledby={id}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id={id} className="kg-section-title">
            <UnfoldVertical aria-hidden="true" />
            {t("vpaOverview.title")}
          </h2>
          <span className="text-xs text-content-secondary">{t("vpaOverview.modeIs", { mode })}</span>
        </div>
        <dl className="text-sm">
          <MetaRow label={t("vpaOverview.targetRef")}>
            {ref?.kind && ref.name
              ? <ObjectRefLink kind={ref.kind} apiVersion={ref.apiVersion} namespace={namespace} name={ref.name} />
              : <span className="text-content-tertiary">-</span>}
          </MetaRow>
          <MetaRow label={t("vpaOverview.updateMode")}>
            <span>{hasMessage(modeKey) ? t(modeKey) : mode}</span>
          </MetaRow>
          {minReplicas !== undefined && <MetaRow label={t("vpaOverview.minReplicas")} value={t("vpaOverview.minReplicasValue", { count: minReplicas })} />}
          {recommenders.length > 0 && <MetaRow label={t("vpaOverview.recommenders")} value={recommenders.join(", ")} mono />}
        </dl>

        {rows.length === 0 ? (
          <p className="text-xs text-content-tertiary">{t("vpaOverview.noRecommendation")}</p>
        ) : (
          <>
            <p className="text-xs text-content-tertiary">
              {current.from === "pods"
                ? t("vpaOverview.from.pods")
                : current.from === "template"
                  ? t("vpaOverview.from.template", { kind: ref?.kind ?? "" })
                  : targetMissing ? t("vpaOverview.from.missing") : t("vpaOverview.from.none")}
            </p>
            {containers.map((c) => (
              <div key={c} className="space-y-3 border-t border-border pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs text-content-tertiary">
                    {t("vpaOverview.container")} <span className="font-mono text-sm text-content">{c}</span>
                  </h3>
                  <PolicyChips policy={containerPolicy(data, c)} />
                </div>
                {current.varies.includes(c) && <p className="text-xs text-content-tertiary">{t("vpaOverview.varies")}</p>}
                <ul className="space-y-4">
                  {rows.filter((r) => r.container === c).map((r) => <ResourceRow key={r.resource} row={r} />)}
                </ul>
              </div>
            ))}
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-3 text-xs text-content-tertiary">
              <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-full bg-content" aria-hidden />{t("vpaOverview.legend.now")}</span>
              <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-0.5 rounded-full bg-accent" aria-hidden />{t("vpaOverview.legend.target")}</span>
              <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-4 rounded-full bg-accent/30" aria-hidden />{t("vpaOverview.legend.bounds")}</span>
            </p>
          </>
        )}
      </section>
      <ConditionList conditions={conditions} />
    </>
  );
});
