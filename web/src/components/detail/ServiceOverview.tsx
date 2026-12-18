// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { ArrowRight, Globe, Network, Server } from "lucide-react";
import { memo } from "react";

import { ScrollX } from "@/components/shared/ScrollX";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import type { Service } from "@/types/kubernetes";

import { DrillableLabelSet } from "./DrillableLink";
import { MetaRow } from "./shared";
function serviceTypeBadge(type: string) {
  const defaultBadge = { color: "text-content-secondary", bg: "bg-surface-inset" };
  const map: Record<string, { color: string; bg: string }> = {
    LoadBalancer: { color: "text-status-info", bg: "bg-status-info-muted" },
    NodePort: { color: "text-accent-purple", bg: "bg-accent-purple-muted" },
    ExternalName: { color: "text-status-warning", bg: "bg-status-warning-muted" },
    ClusterIP: defaultBadge,
  };
  return map[type] ?? defaultBadge;
}

/** Renders service details: type badge, cluster IP, ports table, load balancer addresses and selector. */
export const ServiceOverview = memo(function ServiceOverview({ data }: { data: Service; namespace?: string }) {
  const ports = data?.spec?.ports ?? [];
  const type = data?.spec?.type ?? "ClusterIP";
  const badge = serviceTypeBadge(type);
  const isHeadless = data?.spec?.clusterIP === "None";
  const lbIngress = data?.status?.loadBalancer?.ingress ?? [];

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with type badge */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <Network className="w-4 h-4" />
          {t("serviceOverview.serviceInfo")}
        </h2>
        <span className={cn("kg-badge text-xs font-semibold", badge.color, badge.bg)}>
          {type}
        </span>
      </div>

      {/* Key-value details */}
      <dl className="space-y-2 text-sm">
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("serviceOverview.clusterIp")}</dt>
          <dd className="text-xs text-right font-mono">
            {isHeadless ? (
              <span className="text-content-tertiary italic">{t("serviceOverview.headlessNone")}</span>
            ) : (
              <span className="text-content-secondary">{data?.spec?.clusterIP ?? "-"}</span>
            )}
          </dd>
        </div>
        {(data?.spec?.externalIPs?.length ?? 0) > 0 && (
          <MetaRow label={t("serviceOverview.externalIps")} value={data.spec.externalIPs?.join(", ") ?? ""} mono />
        )}
        {data?.spec?.loadBalancerIP && (
          <MetaRow label={t("serviceOverview.loadBalancerIp")} value={data.spec.loadBalancerIP} mono />
        )}
        <MetaRow label={t("serviceOverview.sessionAffinity")} value={data?.spec?.sessionAffinity ?? "None"} />
        {data?.spec?.ipFamilyPolicy && (
          <MetaRow label={t("serviceOverview.ipFamilyPolicy")} value={data.spec.ipFamilyPolicy} />
        )}
      </dl>

      {/* Load Balancer Ingress */}
      {lbIngress.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2 flex items-center gap-1.5">
            <Globe className="w-3 h-3" />
            {t("serviceOverview.loadBalancerEndpoints")}
          </h3>
          <div className="space-y-1">
            {lbIngress.map((ing: { hostname?: string; ip?: string }, i: number) => (
              <div key={i} className="flex items-center gap-2 text-xs font-mono p-2 rounded-md bg-surface-inset">
                <Server className="w-3 h-3 text-status-info shrink-0" />
                <span className="text-content-secondary">{ing.hostname || ing.ip || "-"}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Ports */}
      {ports.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2">{t("serviceOverview.ports", { count: ports.length })}</h3>
          <ScrollX label={t("serviceOverview.ports", { count: ports.length })}>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-content-tertiary border-b border-border">
                  <th className="text-left py-1 pr-3 font-medium">{t("common.name")}</th>
                  <th className="kg-num py-1 pr-3 font-medium">{t("serviceOverview.port")}</th>
                  <th className="kg-num py-1 pr-3 font-medium">{t("serviceOverview.target")}</th>
                  <th className="text-left py-1 pr-3 font-medium">{t("serviceOverview.protocol")}</th>
                  {ports.some((p: { nodePort?: number }) => p.nodePort) && (
                    <th className="kg-num py-1 font-medium">NodePort</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {ports.map((p: { name?: string; port: number; targetPort: number | string; protocol: string; nodePort?: number }, i: number) => (
                  <tr key={i} className="border-b border-border last:border-0">
                    <td className="py-1.5 pr-3 font-mono text-content-tertiary">{p.name || "-"}</td>
                    <td className="kg-num py-1.5 pr-3 font-mono text-content-secondary">{p.port}</td>
                    {/* A flex box inside the cell: a flex cell leaves the table's grid. */}
                    <td className="kg-num py-1.5 pr-3 font-mono text-content-secondary">
                      <span className="inline-flex items-center gap-1">
                        <ArrowRight className="w-3 h-3 text-content-tertiary" aria-hidden />
                        {p.targetPort}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 font-mono text-content-tertiary">{p.protocol ?? /* i18n-ignore */ "TCP"}</td>
                    {ports.some((pp: { nodePort?: number }) => pp.nodePort) && (
                      <td className="kg-num py-1.5 font-mono">
                        {p.nodePort ? (
                          <span className="text-accent">{p.nodePort}</span>
                        ) : (
                          <span className="text-content-tertiary">-</span>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollX>
        </div>
      )}

      {/* Selector */}
      {data?.spec?.selector && Object.keys(data.spec.selector).length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2">{t("serviceOverview.selector")}</h3>
          <DrillableLabelSet labels={data.spec.selector} />
        </div>
      )}

    </div>
  );
});