// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Where an application comes from, in words and as a link to it. */
import { GitBranch, Package, Tag } from "lucide-react";
import { memo, type MouseEvent } from "react";
import { Link } from "react-router";

import { t } from "@/i18n";
import type { Application, AppSource } from "@/lib/applications";
import { splitChart } from "@/lib/helm-repos";
import { cn } from "@/lib/utils";

/** The Helm release's page, or GitOps for Argo CD and Flux. */
function sourceHref(source: AppSource, namespace: string): string {
  if (source.kind === "helm") return helmReleaseHref(namespace, source.name);
  return "/apps?tab=gitops";
}

/** A Helm release's page, on one of its views. */
export function helmReleaseHref(namespace: string, name: string, view?: "history"): string {
  return `/apps?tab=helm&release=${encodeURIComponent(`${namespace}/${name}`)}${view ? `&view=${view}` : ""}`;
}

export function sourceText(source: AppSource): string {
  if (source.kind === "helm") return t("applications.source.helm", { name: source.name });
  if (source.kind === "argocd") return t("applications.source.argocd", { name: source.name });
  return t("applications.source.flux", { name: source.name });
}

/** The chart a Helm application came from, "podinfo" for podinfo-6.7.0; none for other sources. */
export function chartName(source: AppSource | undefined): string | undefined {
  return source?.kind === "helm" && source.chart ? splitChart(source.chart).name : undefined;
}

/** The source in words with its chart, "Helm release web, chart podinfo", to tell apart applications that share a name. */
export function sourceWithChart(source: AppSource): string {
  const chart = chartName(source);
  return chart ? t("applications.source.helmChart", { name: source.name, chart }) : sourceText(source);
}

/**
 * A Helm application's chart next to its name, to tell it from a workload
 * with the same name: the chart's name when it differs from the
 * application's ("web" from podinfo), else just the Helm mark.
 */
export const ChartBadge = memo(function ChartBadge({ app, className }: { app: Pick<Application, "name" | "source">; className?: string }) {
  const chart = chartName(app.source);
  if (!chart || app.source?.kind !== "helm") return null;
  const title = t("applications.chartTitle", { chart: app.source.chart });
  return (
    <span className={cn("kg-badge inline-flex min-w-0 items-center gap-1 bg-surface-inset text-[0.625rem] text-content-secondary", className)} title={title}>
      <Package className="size-3 shrink-0" aria-hidden />
      {chart === app.name
        ? <span className="sr-only">{title}</span>
        : <><span className="sr-only">{t("applications.chart")}</span><span className="truncate">{chart}</span></>}
    </span>
  );
});

/**
 * The source as a link, or the label the application is grouped by. With
 * `withLabel` off, applications without a source show a dash.
 */
export const SourceLink = memo(function SourceLink({ app, withLabel = false, className, onClick }: {
  app: Pick<Application, "namespace" | "source" | "label">;
  withLabel?: boolean;
  className?: string;
  onClick?: (e: MouseEvent) => void;
}) {
  if (!app.source) {
    if (!withLabel) return <span className="text-content-tertiary">-</span>;
    return (
      <span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
        <Tag className="size-3.5 shrink-0" aria-hidden />
        {app.label
          ? <span className="truncate">{t("appPage.from.label")} <span className="font-mono">{app.label}</span></span>
          : <span>{t("appPage.from.none")}</span>}
      </span>
    );
  }
  const Icon = app.source.kind === "helm" ? Package : GitBranch;
  return (
    <Link
      to={sourceHref(app.source, app.namespace)}
      onClick={onClick}
      className={cn("inline-flex min-w-0 items-center gap-1 hover:text-accent", className)}
      // Its whole text when the cell cuts it short; a Helm release's chart, which the text doesn't say.
      title={app.source.kind === "helm" && app.source.chart ? app.source.chart : sourceText(app.source)}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{sourceText(app.source)}</span>
    </Link>
  );
});
