// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a Role or ClusterRole allows and what a RoleBinding or
 * ClusterRoleBinding grants to whom, as kubectl describe says them: the
 * rules with their API groups, a row per resource and name or URL and verb,
 * and the role and subjects, linked.
 */
import { memo, useId, useMemo } from "react";
import { Link } from "react-router";

import { ScrollX } from "@/components/shared/ScrollX";
import { t } from "@/i18n";
import { isClusterAdmin, roleRefOf, rulesOf, subjectsOf } from "@/kinds/columns/access";
import { hrefFor } from "@/kinds/paths";
import type { KubeObject } from "@/kinds/types";
import { kubectlRuleRows } from "@/lib/policy-rules";
import { cn } from "@/lib/utils";

import { MetaRow } from "./shared";

const RBAC_V1 = "rbac.authorization.k8s.io/v1";
const TH = "py-1.5 pr-3 text-left text-xs font-medium text-content-tertiary";
const TD = "py-1.5 pr-3 align-top text-xs";

/** "a=b, c in (d)" of a label selector, for an aggregated ClusterRole. */
function selectorText(sel: { matchLabels?: Record<string, string>; matchExpressions?: { key: string; operator: string; values?: string[] }[] }): string {
  return [
    ...Object.entries(sel.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`),
    ...(sel.matchExpressions ?? []).map((e) => `${e.key} ${e.operator.toLowerCase()}${e.values?.length ? ` (${e.values.join(", ")})` : ""}`),
  ].join(", ");
}

export const RoleOverview = memo(function RoleOverview({ data }: { data: KubeObject }) {
  const id = useId();
  // As kubectl describe lists them: a row per resource and name, or URL and verb.
  const rules = useMemo(() => kubectlRuleRows(rulesOf(data)), [data]);
  const selectors = (data as { aggregationRule?: { clusterRoleSelectors?: Parameters<typeof selectorText>[0][] } }).aggregationRule?.clusterRoleSelectors;
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("accessOverview.rules", { count: rules.length })}</h2>
      {selectors && (
        <p className="text-xs text-content-secondary">{t("accessOverview.aggregated", { selectors: selectors.map(selectorText).join("; ") || "-" })}</p>
      )}
      {rules.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("accessOverview.noRules")}</p>
      ) : (
        <ScrollX label={t("accessOverview.rulesTable")}>
          <table className="w-full" aria-label={t("accessOverview.rulesTable")}>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={TH}>{t("accessOverview.resources")}</th>
                <th scope="col" className={TH}>{t("accessOverview.resourceNames")}</th>
                <th scope="col" className={TH}>{t("accessOverview.verbs")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rules.map((rule, i) => {
                const everything = rule.resource === "*.*" && rule.verbs.includes("*");
                return (
                  <tr key={i}>
                    <td className={cn(TD, "break-words font-mono", everything ? "text-status-warning" : "text-content")}>{rule.resource || rule.nonResourceURLs.join(", ")}</td>
                    <td className={cn(TD, "break-words font-mono text-content-secondary")}>{rule.resourceNames.join(", ")}</td>
                    <td className={cn(TD, "break-words font-mono text-content-secondary")}>{rule.verbs.join(", ")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollX>
      )}
    </section>
  );
});

export const BindingOverview = memo(function BindingOverview({ data }: { data: KubeObject }) {
  const id = useId();
  const ref = roleRefOf(data);
  const subjects = subjectsOf(data);
  const ns = data.metadata.namespace;
  const roleHref = hrefFor({ kind: ref.kind, apiVersion: RBAC_V1, namespace: ref.kind === "Role" ? ns : undefined, name: ref.name });
  const admin = isClusterAdmin(ref.kind, ref.name);
  const roleText = `${ref.kind}/${ref.name}`;
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("accessOverview.binding")}</h2>
      <dl className="text-sm">
        <MetaRow label={t("accessOverview.role")}>
          {roleHref
            ? <Link to={roleHref} className={cn("font-mono hover:underline", admin ? "text-status-warning" : "text-content-link")}>{roleText}</Link>
            : <span className="font-mono">{roleText}</span>}
        </MetaRow>
      </dl>
      {admin && <p className="text-xs text-status-warning">{t("resourceList.access.clusterAdmin")}</p>}
      {subjects.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("accessOverview.noSubjects")}</p>
      ) : (
        <ScrollX label={t("accessOverview.subjects")}>
          <table className="w-full" aria-label={t("accessOverview.subjects")}>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={TH}>{t("accessOverview.kind")}</th>
                <th scope="col" className={TH}>{t("accessOverview.name")}</th>
                <th scope="col" className={TH}>{t("accessOverview.namespace")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {subjects.map((s, i) => {
                // A RoleBinding's ServiceAccount with no namespace is the binding's.
                const sns = s.kind === "ServiceAccount" ? s.namespace || ns || "" : s.namespace ?? "";
                const href = s.kind === "ServiceAccount" ? hrefFor({ kind: "ServiceAccount", apiVersion: "v1", namespace: sns, name: s.name }) : undefined;
                return (
                  <tr key={`${s.kind}/${sns}/${s.name}/${i}`}>
                    <td className={cn(TD, "text-content-secondary")}>{s.kind}</td>
                    <td className={cn(TD, "break-all font-mono")}>{href ? <Link to={href} className="text-content-link hover:underline">{s.name}</Link> : s.name}</td>
                    <td className={cn(TD, "font-mono text-content-secondary")}>{sns}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollX>
      )}
    </section>
  );
});
