// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A HorizontalPodAutoscaler's Overview: what it scales and where the
 * replica count sits between min and max, each metric's reading against
 * its target and the count it asks for, how fast it may scale (its
 * behavior, or Kubernetes' defaults), and its conditions in words.
 */
import { Gauge, Scaling, Timer } from "lucide-react";
import { memo, useId, useMemo } from "react";

import { hasMessage, t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import {
  DEFAULT_TOLERANCE,
  formatMetricValue,
  type Hpa,
  hpaBehavior,
  hpaConditionOk,
  hpaConditions,
  type HpaMetric,
  hpaMetrics,
  proposedReplicas,
  type ScalingDirection,
} from "@/lib/hpa";
import { selectorString } from "@/lib/selector";
import { cn, formatAge, formatDuration } from "@/lib/utils";

import { ConditionList, type ExplainedCondition } from "./ConditionList";
import { ObjectRefLink } from "./ObjectRefLink";
import { MetaRow } from "./shared";

/** Up to this many replicas the meter draws one segment each; past it, one bar. */
const MAX_SEGMENTS = 40;

/**
 * Min, current, desired and max on one track: a segment per replica the
 * autoscaler may run, the current ones filled, the ones it is adding or
 * removing lighter, and a line where the minimum ends. The numbers are
 * under it, for screen readers and for reading exactly.
 */
export function ReplicaMeter({ min, current, desired, max, limited = false }: {
  min: number;
  current: number;
  desired: number;
  max: number;
  /** Held at the maximum while its metrics want more: drawn in the warning color. */
  limited?: boolean;
}) {
  const slots = Math.max(1, max, current, desired);
  const solid = limited ? "bg-status-warning" : "bg-accent";
  const fill = (i: number) => (i < Math.min(current, desired) ? solid : i < Math.max(current, desired) ? "bg-accent/35" : "bg-surface-inset");
  const minAt = `${(Math.min(min, slots) / slots) * 100}%`;
  return (
    <div className="space-y-2">
      <div className="relative" aria-hidden="true">
        {slots <= MAX_SEGMENTS ? (
          <div className="flex h-2.5 gap-0.5">
            {Array.from({ length: slots }, (_, i) => <div key={i} className={cn("flex-1 first:rounded-l-full last:rounded-r-full", fill(i))} />)}
          </div>
        ) : (
          <div className="relative h-2.5 overflow-hidden rounded-full bg-surface-inset">
            <div className="absolute inset-y-0 left-0 bg-accent/35" style={{ width: `${(Math.max(current, desired) / slots) * 100}%` }} />
            <div className={cn("absolute inset-y-0 left-0", solid)} style={{ width: `${(Math.min(current, desired) / slots) * 100}%` }} />
          </div>
        )}
        {min > 0 && min < slots && <div className="absolute -inset-y-1 w-0.5 rounded-full bg-content-secondary" style={{ left: `calc(${minAt} - 1px)` }} />}
      </div>
      <dl className="grid grid-cols-4 gap-2 text-xs">
        {([
          ["min", min],
          ["current", current],
          ["desired", desired],
          ["max", max],
        ] as const).map(([key, n]) => (
          <div key={key} className="min-w-0">
            <dt className="text-content-tertiary">{t(`hpaOverview.${key}`)}</dt>
            <dd className={cn("font-mono text-sm tabular-nums", key === "current" ? "font-semibold text-content" : "text-content-secondary")}>{n}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** What the autoscaler is doing now, in a few words. */
function stateText(hpa: Hpa, metrics: HpaMetric[], proposed: number | undefined): { text: string; tone: "ok" | "warn" | "neutral" } {
  const current = hpa.status?.currentReplicas ?? 0;
  const desired = hpa.status?.desiredReplicas ?? current;
  const min = hpa.spec?.minReplicas ?? 1;
  const max = hpa.spec?.maxReplicas ?? 0;
  if (current === 0 && desired === 0) return { text: t("hpaOverview.state.zero"), tone: "neutral" };
  if (desired > current) return { text: t("hpaOverview.state.up", { count: desired }), tone: "neutral" };
  if (desired < current) return { text: t("hpaOverview.state.down", { count: desired }), tone: "neutral" };
  if (current >= max && max > 0 && metrics.some((m) => (m.wants ?? 0) > max)) return { text: t("hpaOverview.state.atMax", { count: max }), tone: "warn" };
  // Its metrics want another count, but a stabilization window holds this one for now.
  const held = hpa.status?.conditions?.find((c) => c.type === "AbleToScale" && c.status === "True")?.reason;
  if (held === "ScaleDownStabilized" || held === "ScaleUpStabilized") {
    return { text: t(held === "ScaleDownStabilized" ? "hpaOverview.state.holdDown" : "hpaOverview.state.holdUp", { count: current }), tone: "neutral" };
  }
  if (current <= min && proposed !== undefined && proposed <= min) return { text: t("hpaOverview.state.atMin", { count: min }), tone: "ok" };
  return { text: t("hpaOverview.state.steady", { count: current }), tone: "ok" };
}

/** What a metric measures, under its name. */
function MetricSource({ m, namespace }: { m: HpaMetric; namespace: string }) {
  const per = m.targetType === "Utilization" ? "utilization" : m.targetType === "AverageValue" ? "average" : "total";
  const selector = selectorString(m.selector);
  switch (m.type) {
    case "Resource":
      return <>{t(`hpaOverview.source.resource.${per}`)}</>;
    case "ContainerResource":
      return <>{t(`hpaOverview.source.container.${per}`, { container: m.container ?? "" })}</>;
    case "Pods":
      return <>{t("hpaOverview.source.pods")}{selector && <span className="font-mono"> {selector}</span>}</>;
    case "Object":
      return (
        <>
          {t(`hpaOverview.source.object.${per}`)}{" "}
          <ObjectRefLink kind={m.object?.kind ?? ""} apiVersion={m.object?.apiVersion} namespace={namespace} name={m.object?.name ?? ""} />
        </>
      );
    case "External":
      return <>{t(`hpaOverview.source.external.${per}`)}{selector && <span className="font-mono"> {selector}</span>}</>;
    default:
      return <>{m.type}</>;
  }
}

/** One metric: its reading against its target on a bar, and the count it asks for. */
function MetricRow({ m, namespace, limitedAt }: { m: HpaMetric; namespace: string; limitedAt?: number }) {
  const target = formatMetricValue(m, m.target);
  const current = formatMetricValue(m, m.current, "current");
  // The target sits at 80% of the bar, so a reading up to a quarter over it still fits.
  const scale = Math.max(1.25, (m.ratio ?? 0) * 1.05);
  const held = limitedAt !== undefined && m.wants !== undefined && m.wants > limitedAt;
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <div className="min-w-0">
          <span className="font-mono text-sm text-content">{m.name || m.type}</span>
          <span className="ml-2 text-xs text-content-tertiary"><MetricSource m={m} namespace={namespace} /></span>
        </div>
        <div className="flex items-baseline gap-2 text-xs">
          {current ? (
            <span className="font-mono text-sm font-semibold tabular-nums text-content">{current}</span>
          ) : (
            <span className="text-status-warning">{t("hpaOverview.noReading")}</span>
          )}
          <span className="font-mono tabular-nums text-content-tertiary">{t("hpaOverview.targetIs", { value: target })}</span>
        </div>
      </div>
      <div className="relative h-1.5 rounded-full bg-surface-inset" aria-hidden="true">
        {m.ratio !== undefined && (
          <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${Math.min(100, (m.ratio / scale) * 100)}%` }} />
        )}
        <div className="absolute -inset-y-1 w-0.5 rounded-full bg-content-secondary" style={{ left: `calc(${(1 / scale) * 100}% - 1px)` }} />
      </div>
      {m.wants !== undefined && (
        <p className={cn("text-xs", held ? "text-status-warning" : "text-content-tertiary")}>
          {held ? t("hpaOverview.wantsOverMax", { count: m.wants, max: limitedAt }) : t("hpaOverview.wants", { count: m.wants })}
        </p>
      )}
    </li>
  );
}

function policyText(p: ScalingDirection["policies"][number]): string {
  const period = formatDuration(p.periodSeconds);
  return p.type === "Percent" ? t("hpaOverview.policy.percent", { value: p.value, period }) : t("hpaOverview.policy.pods", { count: p.value, period });
}

/** How fast it may scale one way: how far back it looks, and by how much it may change per period. */
function Direction({ dir, way }: { dir: ScalingDirection; way: "up" | "down" }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5" role="group" aria-labelledby={id}>
      <h3 id={id} className="flex flex-wrap items-center gap-2 text-xs font-medium text-content-secondary">
        {t(`hpaOverview.behavior.${way}`)}
        {dir.isDefault && <span className="rounded-md border border-border px-1.5 py-px font-normal text-content-tertiary">{t("hpaOverview.behavior.defaults")}</span>}
      </h3>
      {dir.select === "Disabled" ? (
        <p className="text-xs text-status-warning">{t(`hpaOverview.behavior.disabled.${way}`)}</p>
      ) : (
        <>
          <p className="text-xs text-content-secondary">
            {dir.window > 0
              ? t(`hpaOverview.behavior.window.${way}`, { window: formatDuration(dir.window) })
              : t(`hpaOverview.behavior.noWindow.${way}`)}
          </p>
          <p className="text-xs text-content-secondary">
            {dir.policies.length > 1 ? t(`hpaOverview.behavior.select.${dir.select === "Min" ? "min" : "max"}`) : t("hpaOverview.behavior.atMost")}
          </p>
          <ul className="flex flex-wrap gap-1.5">
            {dir.policies.map((p, i) => (
              <li key={i} className="rounded-md border border-border bg-surface-inset px-2 py-0.5 font-mono text-xs text-content-secondary">{policyText(p)}</li>
            ))}
          </ul>
        </>
      )}
      {dir.tolerance !== DEFAULT_TOLERANCE && (
        <p className="text-xs text-content-tertiary">{t("hpaOverview.behavior.tolerance", { pct: Math.round(dir.tolerance * 1000) / 10 })}</p>
      )}
    </div>
  );
}

/** The conditions in words, with what to check when one is wrong. */
export function explainHpaConditions(hpa: Hpa): ExplainedCondition[] {
  const min = hpa.spec?.minReplicas ?? 1;
  const max = hpa.spec?.maxReplicas ?? 0;
  return hpaConditions(hpa).map((c) => {
    const type = c.type ?? "";
    const ok = hpaConditionOk(c);
    const state = c.status === "True" ? "true" : "false";
    const known = ["AbleToScale", "ScalingActive", "ScalingLimited"].includes(type);
    const reasonKey = `hpaOverview.reason.${c.reason ?? ""}`;
    const titleKey = c.reason === "ScalingDisabled" ? "hpaOverview.condition.ScalingDisabled" : `hpaOverview.condition.${type}.${state}`;
    const explanation = c.reason && hasMessage(reasonKey)
      ? t(reasonKey, { min, max })
      : known ? t(`hpaOverview.explain.${type}.${state}`) : undefined;
    return {
      type,
      status: c.status,
      reason: c.reason,
      message: c.message,
      lastTransitionTime: c.lastTransitionTime,
      tone: ok ? "ok" : type === "ScalingLimited" ? "warn" : "error",
      title: known ? t(titleKey) : type,
      explanation,
    };
  });
}

export const HpaOverview = memo(function HpaOverview({ data, namespace }: { data: Hpa; namespace: string }) {
  const id = useId();
  const metrics = useMemo(() => hpaMetrics(data), [data]);
  const proposed = proposedReplicas(data, metrics);
  const behavior = useMemo(() => hpaBehavior(data), [data]);
  const conditions = useMemo(() => explainHpaConditions(data), [data]);
  const ref = data.spec?.scaleTargetRef;
  const min = data.spec?.minReplicas ?? 1;
  const max = data.spec?.maxReplicas ?? 0;
  const current = data.status?.currentReplicas ?? 0;
  const desired = data.status?.desiredReplicas ?? current;
  const lastScale = data.status?.lastScaleTime;
  const state = stateText(data, metrics, proposed);
  const tolerance = Math.round(behavior.up.tolerance * 100);

  return (
    <>
      <section className="kg-card-flat space-y-4 p-4" aria-labelledby={id}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id={id} className="kg-section-title">
            <Scaling aria-hidden="true" />
            {t("hpaOverview.title")}
          </h2>
          <span className={cn("text-xs", state.tone === "warn" ? "text-status-warning" : "text-content-secondary")}>{state.text}</span>
        </div>
        <dl className="text-sm">
          <MetaRow label={t("hpaOverview.target")}>
            {ref?.kind && ref.name
              ? <ObjectRefLink kind={ref.kind} apiVersion={ref.apiVersion} namespace={namespace} name={ref.name} />
              : <span className="text-content-tertiary">-</span>}
          </MetaRow>
          <MetaRow label={t("hpaOverview.lastScaled")}>
            {lastScale ? (
              <time dateTime={lastScale} title={formatDateTime(lastScale, { seconds: true })}>{t("overviewTab.ago", { age: formatAge(lastScale) })}</time>
            ) : (
              <span className="text-content-tertiary">{t("hpaOverview.neverScaled")}</span>
            )}
          </MetaRow>
        </dl>
        <ReplicaMeter min={min} current={current} desired={desired} max={max} limited={state.tone === "warn"} />
      </section>

      <section className="kg-card-flat space-y-3 p-4" aria-labelledby={`${id}-metrics`}>
        <h2 id={`${id}-metrics`} className="kg-section-title">
          <Gauge aria-hidden="true" />
          {t("hpaOverview.metrics")}
        </h2>
        {metrics[0]?.isDefault && <p className="text-xs text-content-tertiary">{t("hpaOverview.defaultMetric")}</p>}
        <ul className="space-y-4">
          {metrics.map((m) => <MetricRow key={m.key} m={m} namespace={namespace} limitedAt={max || undefined} />)}
        </ul>
        <p className="border-t border-border pt-3 text-xs text-content-tertiary">{t("hpaOverview.howItCounts", { tolerance })}</p>
      </section>

      <section className="@container kg-card-flat space-y-3 p-4" aria-labelledby={`${id}-behavior`}>
        <h2 id={`${id}-behavior`} className="kg-section-title">
          <Timer aria-hidden="true" />
          {t("hpaOverview.behavior.title")}
        </h2>
        <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2">
          <Direction dir={behavior.up} way="up" />
          <Direction dir={behavior.down} way="down" />
        </div>
      </section>

      <ConditionList conditions={conditions} />
    </>
  );
});
