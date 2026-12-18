// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Gauge } from "lucide-react";
import { memo } from "react";

import { type MetricsSource, useMetricsSource } from "@/hooks/observability/useUsageHistory";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** Where the cluster's usage comes from, in one line. */
export function metricsSourceText(src: Pick<MetricsSource, "pods" | "nodes" | "prometheus" | "historyHours">): string {
  const hours = src.historyHours || 24;
  const location = src.prometheus?.location;
  const prometheus = location ? t("metricsSource.prometheusAt", { location }) : t("metricsSource.prometheus");
  if (src.pods === "prometheus") {
    return src.nodes === "metrics-server"
      ? t("metricsSource.fromPrometheusNodesFromMetricsServer", { prometheus, hours })
      : t("metricsSource.fromPrometheus", { prometheus });
  }
  if (src.pods === "metrics-server") {
    if (src.nodes === "prometheus") return t("metricsSource.fromMetricsServerNodesFromPrometheus", { prometheus, hours });
    return location ? t("metricsSource.fromMetricsServerPrometheusForQueries", { prometheus, hours }) : t("metricsSource.fromMetricsServer", { hours });
  }
  return location ? t("metricsSource.noneButPrometheus", { prometheus }) : t("metricsSource.none");
}

/** The metrics source line on the Monitoring page and in Settings. */
export const MetricsSourceNote = memo(function MetricsSourceNote({ className }: { className?: string }) {
  const { data } = useMetricsSource();
  if (!data) return null;
  return (
    <p className={cn("flex items-start gap-1.5 kg-text-small text-content-tertiary", className)}>
      <Gauge className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{metricsSourceText(data)}</span>
    </p>
  );
});
