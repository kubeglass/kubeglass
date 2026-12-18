// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * CPU and memory over the last hour, six hours or day on a pod, workload or
 * node page: one usage line per chart against the request and the limit (a
 * node's requests and allocatable). Hover or arrow keys read exact values;
 * the table view lists them all.
 */
import { Activity, AlertTriangle, Check, Copy, ExternalLink, Table2 } from "lucide-react";
import { type KeyboardEvent, memo, type PointerEvent, type RefCallback, useCallback, useId, useMemo, useState } from "react";

import { StaleNotice } from "@/components/data-list/states";
import { Select, ViewSwitch } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { Skeleton } from "@/components/ui/Skeleton";
import { usePodMetrics } from "@/hooks/observability/useMetrics";
import {
  USAGE_RANGES,
  type UsageHistory,
  type UsageKind,
  type UsageRange,
  useUsageHistory,
} from "@/hooks/observability/useUsageHistory";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { ApiError } from "@/lib/api";
import { METRICS_SERVER_DOCS, metricsServerInstall } from "@/lib/metrics-server";
import {
  ALL_CONTAINERS,
  formatTick,
  formatUsage,
  linePaths,
  timeTicks,
  type UsageResource,
  usageStats,
  type UsageView,
  usageView,
  yMax,
} from "@/lib/usage-chart";
import { cn, formatClockTime } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

// Plot geometry, in px. The height includes the x-axis labels.
const HEIGHT = 136;
const PAD_TOP = 8;
const AXIS_BAND = 20;
const LEFT = 44;
const RIGHT = 4;

/** Where the pointer or the keyboard is: a step, and the chart it is on. */
interface Active {
  index: number;
  on: UsageResource;
}

/** A width that follows the element's size. */
function useWidth(): [RefCallback<HTMLDivElement>, number] {
  const [width, setWidth] = useState(0);
  const ref = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    setWidth(Math.round(el.getBoundingClientRect().width));
    const ro = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** "14:05", or "2:05 PM" with the 12-hour clock, in the UI language. */
function clock(ms: number, hour12: boolean): string {
  return formatClockTime(new Date(ms), hour12, false);
}

/** The time of a step: its start, or the span when a step is longer than a minute. */
function stepTime(view: UsageView, index: number, hour12: boolean): string {
  const start = view.times[index] ?? 0;
  if (view.stepMs <= 60_000) return clock(start, hour12);
  return t("usageChart.timeSpan", { from: clock(start, hour12), to: clock(start + view.stepMs, hour12) });
}

function resourceLabel(resource: UsageResource): string {
  return resource === "cpu" ? t("usageChart.cpu") : t("usageChart.memory");
}

/** "request" for one container, "requests" for a sum over several. */
function requestLabel(oneContainer: boolean): string {
  return oneContainer ? t("usageChart.request") : t("usageChart.requests");
}

function ceilingLabel(view: UsageView, oneContainer: boolean): string {
  if (view.ceilingKind === "allocatable") return t("usageChart.allocatable");
  return oneContainer ? t("usageChart.limit") : t("usageChart.limits");
}

/** A short stroke keying a line in the tooltip and the table. */
function LineKey({ kind }: { kind: "usage" | "request" | "ceiling" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block w-3 shrink-0",
        kind === "usage" && "border-t-2 border-chart-usage",
        kind === "request" && "border-t border-dashed border-content-tertiary",
        kind === "ceiling" && "border-t-2 border-dotted border-content-secondary",
      )}
    />
  );
}

interface PlotProps {
  resource: UsageResource;
  view: UsageView;
  /** Whether the lines are one container's, so its request and limit are singular. */
  oneContainer: boolean;
  range: UsageRange;
  active: Active | null;
  onActive: (a: Active | null) => void;
}

/** One chart: its title and figures, the plot, and the tooltip. */
const UsagePlot = memo(function UsagePlot({ resource, view, oneContainer, range, active, onActive }: PlotProps) {
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const [ref, width] = useWidth();
  const [focused, setFocused] = useState(false);
  const stats = useMemo(() => usageStats(view.values), [view.values]);
  const max = useMemo(() => yMax(view, resource), [view, resource]);
  const n = view.times.length;
  const plotW = Math.max(0, width - LEFT - RIGHT);
  const plotH = HEIGHT - PAD_TOP - AXIS_BAND;
  const x = useCallback((i: number) => LEFT + (n > 1 ? (i / (n - 1)) * plotW : plotW), [n, plotW]);
  const y = useCallback((v: number) => PAD_TOP + plotH * (1 - Math.min(v, max) / max), [plotH, max]);
  const paths = useMemo(() => (plotW > 0 ? linePaths(view.values, x, y, y(0)) : null), [plotW, view.values, x, y]);
  const xTicks = useMemo(() => (n > 0 ? timeTicks(view.times[0]!, view.times[n - 1]!, range, width) : []), [view.times, n, range, width]);

  const index = active?.index ?? null;
  const shown = index ?? stats.latest?.index;
  const shownValue = shown !== undefined && shown !== null ? view.values[shown] : undefined;
  const label = resourceLabel(resource);
  const reqLabel = requestLabel(oneContainer);
  const ceilLabel = ceilingLabel(view, oneContainer);
  const ceilingDrawn = view.ceiling !== undefined && view.ceiling <= max;
  const nearCeiling = stats.latest && view.ceiling ? stats.latest.value >= 0.9 * view.ceiling : false;

  const fmt = (v: number) => formatUsage(resource, v);
  const valueText = (i: number) => {
    const v = view.values[i];
    const parts = [v == null ? t("usageChart.noData") : fmt(v)];
    if (view.request !== undefined) parts.push(`${reqLabel} ${fmt(view.request)}`);
    if (view.ceiling !== undefined) parts.push(`${ceilLabel} ${fmt(view.ceiling)}`);
    return `${stepTime(view, i, hour12)}: ${parts.join(", ")}`;
  };

  const indexAt = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = plotW > 0 ? (e.clientX - rect.left - LEFT) / plotW : 1;
    return Math.round(Math.max(0, Math.min(1, ratio)) * (n - 1));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = index ?? stats.latest?.index ?? n - 1;
    const page = Math.max(1, Math.round(n / 12));
    const next = {
      ArrowLeft: from - 1, ArrowRight: from + 1, ArrowDown: from - 1, ArrowUp: from + 1,
      PageDown: from - page, PageUp: from + page, Home: 0, End: n - 1,
    }[e.key];
    if (e.key === "Escape") {
      // Hides the reading; Escape again leaves the page.
      if (index !== null) e.preventDefault();
      onActive(null);
      return;
    }
    if (next === undefined) return;
    e.preventDefault();
    onActive({ index: Math.max(0, Math.min(n - 1, next)), on: resource });
  };

  // The tooltip sits beside the crosshair, on the side with room.
  const tipLeft = index !== null && x(index) > width / 2;
  const facts = [
    stats.peak && t("usageChart.peak", { value: fmt(stats.peak.value) }),
    view.request !== undefined && `${reqLabel} ${fmt(view.request)}`,
    view.ceiling !== undefined && `${ceilLabel} ${fmt(view.ceiling)}`,
  ].filter(Boolean);

  return (
    <figure className="min-w-0 space-y-1">
      <figcaption className="flex items-baseline justify-between gap-2">
        <span className="kg-text-small font-medium text-content-secondary">{label}</span>
        <span className="kg-text-mono text-content tabular-nums">
          {shownValue != null ? fmt(shownValue) : "–"}
          {shown !== undefined && shown !== null && (
            <span className="ml-1 font-sans kg-text-small text-content-tertiary">
              {index === null && shown === n - 1 ? t("usageChart.now") : stepTime(view, shown, hour12)}
            </span>
          )}
        </span>
      </figcaption>
      <p className="flex flex-wrap items-center gap-x-2 kg-text-small text-content-tertiary">
        <span>{facts.join(" · ")}</span>
        {nearCeiling && (
          <span className="inline-flex items-center gap-1 text-status-warning">
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            {view.ceilingKind === "allocatable" ? t("usageChart.nearAllocatable") : t("usageChart.nearLimit")}
          </span>
        )}
      </p>
      <div
        ref={ref}
        role="slider"
        tabIndex={0}
        aria-label={t(`usageChart.over.${range}`, { what: label })}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, n - 1)}
        aria-valuenow={shown ?? 0}
        aria-valuetext={shown !== undefined && shown !== null ? valueText(shown) : t("usageChart.noData")}
        onKeyDown={onKeyDown}
        onFocus={() => {
          setFocused(true);
          if (index === null && stats.latest) onActive({ index: stats.latest.index, on: resource });
        }}
        onBlur={() => {
          setFocused(false);
          if (active?.on === resource) onActive(null);
        }}
        onPointerMove={(e) => n > 0 && onActive({ index: indexAt(e), on: resource })}
        onPointerDown={(e) => n > 0 && onActive({ index: indexAt(e), on: resource })}
        onPointerLeave={(e) => {
          if (!focused && e.pointerType === "mouse") onActive(null);
        }}
        className="relative touch-pan-y select-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
        style={{ height: HEIGHT }}
      >
        {width > 0 && paths && (
          <svg width={width} height={HEIGHT} aria-hidden="true" className="block overflow-visible">
            {/* Gridlines and their values */}
            {[0, max / 2, max].map((v) => (
              <g key={v}>
                <line x1={LEFT} x2={LEFT + plotW} y1={y(v)} y2={y(v)} className="stroke-border" strokeWidth={1} shapeRendering="crispEdges" />
                <text x={LEFT - 6} y={y(v)} dy="0.32em" textAnchor="end" className="kg-text-small fill-content-tertiary tabular-nums">
                  {formatTick(resource, v)}
                </text>
              </g>
            ))}
            {xTicks.map((tick) => {
              const tx = LEFT + ((tick - view.times[0]!) / Math.max(1, view.times[n - 1]! - view.times[0]!)) * plotW;
              // Labels near an end are aligned to it, so they stay over the plot.
              const anchor = tx < LEFT + 16 ? "start" : tx > LEFT + plotW - 16 ? "end" : "middle";
              return (
                <text key={tick} x={tx} y={HEIGHT - 4} textAnchor={anchor} className="kg-text-small fill-content-tertiary tabular-nums">
                  {clock(tick, hour12)}
                </text>
              );
            })}

            {/* Usage */}
            <path d={paths.area} className="fill-chart-usage-fill" />
            <path d={paths.line} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className="stroke-chart-usage forced-colors:stroke-[CanvasText]" />
            {paths.lonely.map((i) => (
              <circle key={i} cx={x(i)} cy={y(view.values[i]!)} r={2.5} className="fill-chart-usage forced-colors:fill-[CanvasText]" />
            ))}

            {/* Request and limit, labeled at the right end */}
            {view.request !== undefined && view.request <= max && (
              <ReferenceLine x1={LEFT} x2={LEFT + plotW} y={y(view.request)} kind="request" label={reqLabel}
                below={ceilingDrawn && Math.abs(y(view.request) - y(view.ceiling!)) < 14 && view.request < view.ceiling!} />
            )}
            {ceilingDrawn && <ReferenceLine x1={LEFT} x2={LEFT + plotW} y={y(view.ceiling!)} kind="ceiling" label={ceilLabel} below={false} />}

            {/* The crosshair */}
            {index !== null && (
              <g>
                <line x1={x(index)} x2={x(index)} y1={PAD_TOP} y2={PAD_TOP + plotH} className="stroke-content-tertiary" strokeWidth={1} />
                {view.values[index] != null && (
                  <circle cx={x(index)} cy={y(view.values[index])} r={4} strokeWidth={2} className="fill-chart-usage stroke-surface-elevated" />
                )}
              </g>
            )}
          </svg>
        )}
        {index !== null && active?.on === resource && (
          <div
            className="pointer-events-none absolute top-1 z-10 min-w-32 rounded-md border border-border bg-surface-elevated px-2.5 py-1.5 shadow-dropdown kg-text-small"
            style={tipLeft ? { right: width - x(index) + 8 } : { left: x(index) + 8 }}
          >
            <div className="text-content-tertiary">{stepTime(view, index, hour12)}</div>
            <div className="mt-0.5 flex items-center gap-2">
              <LineKey kind="usage" />
              <span className="kg-text-mono font-semibold text-content">{view.values[index] != null ? fmt(view.values[index]) : t("usageChart.noData")}</span>
              <span className="text-content-secondary">{t("usageChart.used")}</span>
            </div>
            {view.request !== undefined && (
              <div className="flex items-center gap-2">
                <LineKey kind="request" />
                <span className="kg-text-mono text-content">{fmt(view.request)}</span>
                <span className="text-content-secondary">{reqLabel}</span>
              </div>
            )}
            {view.ceiling !== undefined && (
              <div className="flex items-center gap-2">
                <LineKey kind="ceiling" />
                <span className="kg-text-mono text-content">{fmt(view.ceiling)}</span>
                <span className="text-content-secondary">{ceilLabel}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </figure>
  );
});

/** A request or limit line: neutral, dashed for the request and dotted for the limit, with its name. */
function ReferenceLine({ x1, x2, y, kind, label, below }: { x1: number; x2: number; y: number; kind: "request" | "ceiling"; label: string; below: boolean }) {
  return (
    <g>
      <line
        x1={x1} x2={x2} y1={y} y2={y}
        strokeWidth={kind === "ceiling" ? 1.5 : 1}
        strokeDasharray={kind === "ceiling" ? "1 3" : "4 3"}
        strokeLinecap={kind === "ceiling" ? "round" : "butt"}
        className={kind === "ceiling" ? "stroke-content-secondary" : "stroke-content-tertiary"}
      />
      <text
        x={x2} y={below ? y + 12 : y - 4} textAnchor="end"
        className="kg-text-small fill-content-tertiary stroke-surface-elevated"
        strokeWidth={3} paintOrder="stroke" strokeLinejoin="round"
      >
        {label}
      </text>
    </g>
  );
}

/** Every step's values, newest first: the table view of the charts. */
function UsageTable({ cpu, memory }: { cpu: UsageView; memory: UsageView }) {
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const rows = cpu.times.map((_, i) => i).reverse();
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1)
    <div tabIndex={0} aria-label={t("usageChart.tableLabel")} className="max-h-72 overflow-auto rounded-md border border-border focus-visible:outline-offset-[-2px]">
      <table className="w-full kg-text-small">
        <thead className="sticky top-0 bg-surface-elevated text-left text-content-tertiary">
          <tr>
            <th scope="col" className="px-3 py-1.5 font-medium">{t("usageChart.time")}</th>
            <th scope="col" className="px-3 py-1.5 text-right font-medium">{t("usageChart.cpu")}</th>
            <th scope="col" className="px-3 py-1.5 text-right font-medium">{t("usageChart.memory")}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {rows.map((i) => (
            <tr key={i}>
              <td className="px-3 py-1 text-content-secondary tabular-nums">{stepTime(cpu, i, hour12)}</td>
              <td className="px-3 py-1 text-right kg-text-mono text-content">{cpu.values[i] != null ? formatUsage("cpu", cpu.values[i]) : "–"}</td>
              <td className="px-3 py-1 text-right kg-text-mono text-content">{memory.values[i] != null ? formatUsage("memory", memory.values[i]) : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Why there is no chart, and what to do about it. live: the object's usage can be read now (a pod's, as its Containers card shows it). */
function UsageEmpty({ history, kind, live }: { history: UsageHistory; kind: UsageKind; live: boolean }) {
  const { copied, copy } = useCopyToClipboard();
  // On this page's cluster, which needn't be kubectl's current context.
  const install = metricsServerInstall(useAppStore((s) => s.currentContext));
  // KubeGlass may not read every pod's metrics, so it samples the
  // namespaces people open, starting with this one: its history is coming.
  const state = history.state === "forbidden" && live ? "collecting" : history.state;
  switch (state) {
    case "collecting":
      return (
        <p className="flex items-center gap-2 kg-text-small text-content-secondary" role="status">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-chart-usage motion-reduce:animate-none" aria-hidden="true" />
          {t("usageChart.collecting")}
        </p>
      );
    case "not-running":
      return <p className="kg-text-small text-content-secondary">{kind === "pod" ? t("usageChart.podNotRunning") : t("usageChart.noPodsRunning")}</p>;
    case "forbidden":
      // Where it may read some namespaces only, it tried this one.
      return <p className="kg-text-small text-content-secondary">{history.namespace ? t("usageChart.kubeglassForbiddenIn", { namespace: history.namespace }) : t("usageChart.kubeglassForbidden")}</p>;
    case "unavailable":
      return <p className="kg-text-small text-content-secondary">{t("usageChart.unavailable")}</p>;
    case "not-installed":
      return (
        <div className="space-y-2 kg-text-small">
          <p className="text-content-secondary">{t("usageChart.notInstalled")}</p>
          <div className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-surface-inset px-2 py-1">
            <code className="min-w-0 flex-1 truncate kg-text-mono text-content-secondary" title={install}>{install}</code>
            <button
              type="button"
              onClick={() => void copy(install)}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-content-tertiary hover:bg-surface hover:text-content"
            >
              {copied ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
              {copied ? t("usageChart.copied") : t("usageChart.copy")}
            </button>
          </div>
          <a href={METRICS_SERVER_DOCS} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-content-link hover:underline">
            {t("usageChart.howToInstall")}
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        </div>
      );
    default:
      return null;
  }
}

/**
 * Where the usage comes from, in one line, with the time KubeGlass's own
 * history starts when that is inside the range (it keeps only what it saw
 * while it ran).
 */
function sourceLine(history: UsageHistory, hour12: boolean): string {
  if (history.source === "prometheus") return t("usageChart.fromPrometheus");
  const first = history.total.cpu.findIndex((v, i) => v != null || history.total.memory[i] != null);
  return first > 1
    ? t("usageChart.fromMetricsServerSince", { time: clock((history.times[first] ?? 0) * 1000, hour12) })
    : t("usageChart.fromMetricsServer");
}

/**
 * The Usage card of a pod, Deployment, StatefulSet, DaemonSet or node page.
 * A pod with more than one container can show one container at a time.
 */
export const UsageChart = memo(function UsageChart({ kind, namespace = "", name }: { kind: UsageKind; namespace?: string; name: string }) {
  const titleId = useId();
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const [range, setRange] = useState<UsageRange>("1h");
  const [container, setContainer] = useState(ALL_CONTAINERS);
  const [table, setTable] = useState(false);
  const [active, setActive] = useState<Active | null>(null);
  const { data, error, isPending, isError, isPlaceholderData, refetch, dataUpdatedAt } = useUsageHistory(kind, namespace, name, range);
  // A pod's usage now, as its Containers card reads it (the same query).
  const { data: livePod } = usePodMetrics(kind === "pod" && data?.state === "forbidden" ? namespace : "", name);
  const live = (livePod?.containers?.length ?? 0) > 0;

  const containers = data?.containers ?? [];
  // A container that went away (a new pod spec) falls back to the total.
  const scope = containers.some((c) => c.name === container) ? container : ALL_CONTAINERS;
  const oneContainer = kind === "pod" && (scope !== ALL_CONTAINERS || containers.length === 1);
  const cpu = useMemo(() => (data ? usageView(data, "cpu", scope) : null), [data, scope]);
  const memory = useMemo(() => (data ? usageView(data, "memory", scope) : null), [data, scope]);
  const changeRange = (r: UsageRange) => {
    setRange(r);
    setActive(null);
  };

  let body;
  if (isPending) {
    body = (
      <div className="grid gap-4 @xl:grid-cols-2" aria-hidden="true">
        <Skeleton className="h-44" />
        <Skeleton className="h-44" />
      </div>
    );
  } else if (isError && !data) {
    body = error instanceof ApiError && error.status === 403
      ? <p className="kg-text-small text-content-secondary">{kind === "node" ? t("usageChart.youCantReadNodes") : t("usageChart.youCantRead")}</p>
      : <InlineError compact message={t("usageChart.loadFailed")} onRetry={() => void refetch()} />;
  } else if (data.state !== "ok" || !cpu || !memory) {
    body = <UsageEmpty history={data} kind={kind} live={live} />;
  } else if (table) {
    body = <UsageTable cpu={cpu} memory={memory} />;
  } else {
    body = (
      <div className={cn("grid gap-x-6 gap-y-4 @xl:grid-cols-2 transition-opacity duration-normal motion-reduce:transition-none", isPlaceholderData && "opacity-60")}>
        <UsagePlot resource="cpu" view={cpu} oneContainer={oneContainer} range={range} active={active} onActive={setActive} />
        <UsagePlot resource="memory" view={memory} oneContainer={oneContainer} range={range} active={active} onActive={setActive} />
      </div>
    );
  }

  return (
    <section className="kg-card-flat @container space-y-3 p-4" aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 id={titleId} className="kg-section-title">
            <Activity className="h-4 w-4" aria-hidden="true" />
            {t("usageChart.title")}
          </h2>
          {/* Without a source, the card says why instead. */}
          {data && (data.state === "ok" || data.state === "collecting" || (data.state === "forbidden" && live)) && (
            <p className="mt-0.5 kg-text-small text-content-tertiary">{sourceLine(data, hour12)}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {containers.length > 1 && (
            <Select
              value={scope}
              onChange={(v) => {
                setContainer(v);
                setActive(null);
              }}
              aria-label={t("usageChart.container")}
              className="h-7 py-0 pl-2 pr-7 text-xs"
              options={[{ value: ALL_CONTAINERS, label: t("usageChart.allContainers") }, ...containers.map((c) => ({ value: c.name, label: c.name }))]}
            />
          )}
          <ViewSwitch
            value={range}
            onChange={changeRange}
            label={t("usageChart.range")}
            options={USAGE_RANGES.map((r) => ({ value: r, label: t(`usageChart.ranges.${r}`) }))}
          />
          <button
            type="button"
            aria-pressed={table}
            onClick={() => setTable(!table)}
            disabled={data?.state !== "ok"}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs transition-colors disabled:opacity-50",
              table ? "bg-surface-inset text-content" : "text-content-tertiary hover:text-content-secondary",
            )}
          >
            <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
            {t("usageChart.table")}
          </button>
        </div>
      </div>
      {/* A refresh that failed keeps the chart it has, and says so. */}
      {isError && data && (
        <div className="overflow-hidden rounded-md border border-border">
          <StaleNotice title={t("usageChart.refreshFailed")} error={{ error, onRetry: () => void refetch(), updatedAt: dataUpdatedAt }} />
        </div>
      )}
      {body}
    </section>
  );
});
