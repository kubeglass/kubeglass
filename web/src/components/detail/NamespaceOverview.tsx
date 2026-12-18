// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A namespace: its phase, what holds it while it is terminating, and the
 * ResourceQuotas and LimitRanges in it, each quota with its fullest use.
 */
import { memo, useId } from "react";
import { Link } from "react-router";

import { t } from "@/i18n";
import { quotaUsage } from "@/kinds/columns/config";
import { hrefFor } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import type { KubeObject } from "@/kinds/types";
import { useObjects } from "@/kinds/useObjects";
import { cn } from "@/lib/utils";

import { MetaRow } from "./shared";

/** "requests.cpu 3 of 4 (75%)": the quota's fullest resource. */
function fullest(quota: KubeObject): string | undefined {
  const top = quotaUsage(quota)[0];
  if (!top) return undefined;
  const pct = top.ratio !== undefined && Number.isFinite(top.ratio) ? ` (${Math.round(top.ratio * 100)}%)` : "";
  return t("namespaceOverview.quotaUse", { resource: top.resource, used: top.used, hard: top.hard, pct });
}

function Listed({ kind, rows, namespace, unread, none, detail }: { kind: string; rows: { obj: KubeObject }[] | undefined; namespace: string; unread: boolean; none: string; detail?: (o: KubeObject) => string | undefined }) {
  if (!rows) return <span className="text-content-tertiary">{unread ? t("namespaceOverview.unread") : t("common.loading")}</span>;
  if (rows.length === 0) return <span className="text-content-tertiary">{none}</span>;
  return (
    <ul className="flex flex-col items-end gap-1">
      {rows.map(({ obj }) => {
        const href = hrefFor({ kind, apiVersion: "v1", namespace, name: obj.metadata.name });
        const more = detail?.(obj);
        return (
          <li key={obj.metadata.uid ?? obj.metadata.name} className="text-right">
            {href ? <Link to={href} className="font-mono text-content-link hover:underline">{obj.metadata.name}</Link> : <span className="font-mono">{obj.metadata.name}</span>}
            {more && <span className="block text-xs text-content-tertiary">{more}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export const NamespaceOverview = memo(function NamespaceOverview({ data }: { data: KubeObject }) {
  const id = useId();
  const name = data.metadata.name;
  const phase = (data.status as { phase?: string } | undefined)?.phase ?? "";
  const finalizers = (data.spec as { finalizers?: string[] } | undefined)?.finalizers ?? [];
  const terminating = phase === "Terminating" || !!data.metadata.deletionTimestamp;
  const reg = currentRegistry();
  const quotas = useObjects(reg.resolve("resourcequotas"), { namespace: name });
  const limits = useObjects(reg.resolve("limitranges"), { namespace: name });
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("namespaceOverview.title")}</h2>
      <dl className="text-sm">
        <MetaRow label={t("namespaceOverview.phase")}>
          <span className={cn(terminating ? "text-status-warning" : "text-content")}>{phase || "-"}</span>
        </MetaRow>
        {terminating && finalizers.length > 0 && (
          <MetaRow label={t("namespaceOverview.finalizers")} value={finalizers.join(", ")} mono />
        )}
        <MetaRow label={t("namespaceOverview.quotas")}>
          <Listed kind="ResourceQuota" rows={quotas.data?.rows} namespace={name} unread={!!quotas.error} none={t("namespaceOverview.noQuotas")} detail={fullest} />
        </MetaRow>
        <MetaRow label={t("namespaceOverview.limitRanges")}>
          <Listed kind="LimitRange" rows={limits.data?.rows} namespace={name} unread={!!limits.error} none={t("namespaceOverview.noLimitRanges")} />
        </MetaRow>
      </dl>
    </section>
  );
});
