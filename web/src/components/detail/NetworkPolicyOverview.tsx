// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { ArrowDownLeft, ArrowUpRight, Shield } from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import type { NetworkPolicy } from "@/types/kubernetes";

import { DrillableLabelSet } from "./DrillableLink";
import { MetaRow } from "./shared";
/** Renders NetworkPolicy details: pod selector chips, policy type badges, and ingress/egress rule cards with breakdowns. */
export const NetworkPolicyOverview = memo(function NetworkPolicyOverview({ data, namespace: _ns }: { data: NetworkPolicy; namespace?: string }) {
  const policyTypes = data?.spec?.policyTypes ?? [];
  const podSelector = data?.spec?.podSelector?.matchLabels;
  const matchExpressions = (data?.spec?.podSelector as Record<string, unknown>)?.matchExpressions as Array<{ key: string; operator: string; values?: string[] }> ?? [];
  const ingressRules = data?.spec?.ingress ?? [];
  const egressRules = data?.spec?.egress ?? [];

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with policy type badges */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <Shield className="w-4 h-4" />
          {t("netpolOverview.networkpolicyInfo")}
        </h2>
        <div className="flex items-center gap-1.5">
          {policyTypes.map((pt) => (
            <span
              key={pt}
              className={cn(
                "kg-badge text-xs font-medium",
                pt === "Ingress" ? "text-status-info bg-status-info-muted" : "text-accent-purple bg-accent-purple-muted",
              )}
            >
              {pt === "Ingress" ? <ArrowDownLeft className="w-3 h-3" /> : <ArrowUpRight className="w-3 h-3" />}
              {pt}
            </span>
          ))}
        </div>
      </div>

      {/* Pod Selector */}
      <div>
        <h3 className="text-xs text-content-tertiary mb-2">{t("netpolOverview.podSelector")}</h3>
        {podSelector && Object.keys(podSelector).length > 0 ? (
          <DrillableLabelSet labels={podSelector} />
        ) : matchExpressions.length > 0 ? (
          <div className="space-y-1">
            {matchExpressions.map((expr: { key?: string; operator?: string; values?: string[] }, i: number) => (
              <div key={i} className="text-xs font-mono text-content-secondary bg-surface-inset rounded-md p-2">
                {expr.key} {expr.operator} {expr.values?.join(", ")}
              </div>
            ))}
          </div>
        ) : (
          <span className="text-xs text-content-tertiary italic">{t("netpolOverview.appliesToAllPods")}</span>
        )}
      </div>

      {/* Summary counts */}
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("netpolOverview.policyTypes")} value={policyTypes.join(", ") || "-"} />
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("netpolOverview.ingressRules")}</dt>
          <dd className={cn("text-xs text-right tabular-nums", ingressRules.length > 0 ? "text-status-info" : "text-content-tertiary")}>
            {ingressRules.length}
          </dd>
        </div>
        <div className="flex items-baseline justify-between py-1 border-b border-border last:border-0">
          <dt className="text-content-tertiary text-xs">{t("netpolOverview.egressRules")}</dt>
          <dd className={cn("text-xs text-right tabular-nums", egressRules.length > 0 ? "text-accent-purple" : "text-content-tertiary")}>
            {egressRules.length}
          </dd>
        </div>
      </dl>

      {/* Ingress Rules */}
      {ingressRules.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2 flex items-center gap-1.5">
            <ArrowDownLeft className="w-3 h-3 text-status-info" />
            {t("netpolOverview.ingressRules2", { count: ingressRules.length })}
          </h3>
          <div className="space-y-2">
            {ingressRules.map((rule: { from?: Array<{ podSelector?: { matchLabels?: Record<string, string> }; namespaceSelector?: { matchLabels?: Record<string, string> }; ipBlock?: { cidr: string; except?: string[] } }>; ports?: Array<{ port?: number | string; protocol?: string }> }, i: number) => (
              <div key={i} className="p-3 rounded-lg bg-surface-inset border border-border space-y-2">
                <span className="text-xs font-medium text-content">{t("netpolOverview.rule", { value: i + 1 })}</span>
                {rule.from ? (
                  <div className="flex flex-wrap gap-1">
                    {rule.from.map((src, si) => {
                      if (src.podSelector?.matchLabels && Object.keys(src.podSelector.matchLabels).length > 0) {
                        return <DrillableLabelSet key={si} labels={src.podSelector.matchLabels} />;
                      }
                      if (src.namespaceSelector?.matchLabels && Object.keys(src.namespaceSelector.matchLabels).length > 0) {
                        return <DrillableLabelSet key={si} labels={src.namespaceSelector.matchLabels} list="namespaces" />;
                      }
                      return (
                        <span key={si} className="kg-badge text-xs text-content-secondary bg-surface-secondary font-mono">
                          {src.podSelector ? t("netpolOverview.podsAll") :
                           src.namespaceSelector ? t("netpolOverview.nsAll") :
                           src.ipBlock ? t("netpolOverview.cidr", { cidr: src.ipBlock.cidr }) : "-"}
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <span className="text-xs text-content-tertiary italic">{t("netpolOverview.allowFromAllSources")}</span>
                )}
                {rule.ports && rule.ports.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {rule.ports.map((p, pi) => (
                      <span key={pi} className="kg-badge text-xs text-status-info bg-status-info-muted font-mono">
                        {p.port ?? "*"}/{p.protocol ?? /* i18n-ignore */ "TCP"}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Egress Rules */}
      {egressRules.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2 flex items-center gap-1.5">
            <ArrowUpRight className="w-3 h-3 text-accent-purple" />
            {t("netpolOverview.egressRules2", { count: egressRules.length })}
          </h3>
          <div className="space-y-2">
            {egressRules.map((rule: { to?: Array<{ podSelector?: { matchLabels?: Record<string, string> }; namespaceSelector?: { matchLabels?: Record<string, string> }; ipBlock?: { cidr: string; except?: string[] } }>; ports?: Array<{ port?: number | string; protocol?: string }> }, i: number) => (
              <div key={i} className="p-3 rounded-lg bg-surface-inset border border-border space-y-2">
                <span className="text-xs font-medium text-content">{t("netpolOverview.rule", { value: i + 1 })}</span>
                {rule.to ? (
                  <div className="flex flex-wrap gap-1">
                    {rule.to.map((dst, di) => {
                      if (dst.podSelector?.matchLabels && Object.keys(dst.podSelector.matchLabels).length > 0) {
                        return <DrillableLabelSet key={di} labels={dst.podSelector.matchLabels} />;
                      }
                      if (dst.namespaceSelector?.matchLabels && Object.keys(dst.namespaceSelector.matchLabels).length > 0) {
                        return <DrillableLabelSet key={di} labels={dst.namespaceSelector.matchLabels} list="namespaces" />;
                      }
                      return (
                        <span key={di} className="kg-badge text-xs text-content-secondary bg-surface-secondary font-mono">
                          {dst.podSelector ? t("netpolOverview.podsAll") :
                           dst.namespaceSelector ? t("netpolOverview.nsAll") :
                           dst.ipBlock ? t("netpolOverview.cidr", { cidr: dst.ipBlock.cidr }) : "-"}
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <span className="text-xs text-content-tertiary italic">{t("netpolOverview.allowToAllDestinations")}</span>
                )}
                {rule.ports && rule.ports.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {rule.ports.map((p, pi) => (
                      <span key={pi} className="kg-badge text-xs text-accent-purple bg-accent-purple-muted font-mono">
                        {p.port ?? "*"}/{p.protocol ?? /* i18n-ignore */ "TCP"}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});