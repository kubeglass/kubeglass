// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A ResourceQuota's Overview: a bar of used against hard for each resource,
 * grouped into compute, storage and object counts; what its scopes limit it
 * to; and the requests and limits it makes every new pod set, with the
 * LimitRange that fills them in when there is one.
 */
import { Gauge } from "lucide-react";
import { memo, useId, useMemo } from "react";

import { useLimitRanges } from "@/hooks/kube-query";
import { hasMessage, t } from "@/i18n";
import { quotaUsage } from "@/kinds/columns/config";
import type { KubeObject } from "@/kinds/types";
import { formatQuotaAmount, type QuotaGroup, quotaGroup, quotaScopes, requiredByQuota } from "@/lib/quota";
import { cn } from "@/lib/utils";

import { ObjectRefLink } from "./ObjectRefLink";

const GROUPS: QuotaGroup[] = ["compute", "storage", "objects"];

type Use = ReturnType<typeof quotaUsage>[number];

const level = (ratio: number | undefined) => (ratio === undefined ? "none" : ratio >= 1 ? "full" : ratio >= 0.9 ? "near" : "ok");
const BAR = { ok: "bg-accent", near: "bg-status-warning", full: "bg-status-error", none: "" } as const;
const TEXT = { ok: "text-content", near: "text-status-warning", full: "text-status-error", none: "text-content-tertiary" } as const;


function QuotaBar({ use }: { use: Use }) {
  const lv = level(use.ratio);
  const noneAllowed = use.ratio === undefined && (Number(use.hard) === 0 || use.hard === "0");
  const pct = use.ratio === undefined ? undefined : use.ratio === Infinity ? Infinity : Math.round(use.ratio * 100);
  return (
    <li className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="min-w-0 break-all font-mono text-xs text-content">{use.resource}</span>
        <span className="text-xs tabular-nums">
          {noneAllowed ? (
            <span className="text-content-tertiary">{t("quotaOverview.noneAllowed")}</span>
          ) : (
            <>
              <span className={cn("font-mono", TEXT[lv])}>{formatQuotaAmount(use.resource, use.used)}</span>
              <span className="font-mono text-content-tertiary">{` / ${formatQuotaAmount(use.resource, use.hard)}`}</span>
              {pct !== undefined && <span className={cn("ml-2", lv === "ok" ? "text-content-tertiary" : TEXT[lv])}>{pct === Infinity ? t("quotaOverview.over") : `${pct}%`}</span>}
            </>
          )}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-inset" aria-hidden="true">
        {use.ratio !== undefined && <div className={cn("h-full rounded-full", BAR[lv])} style={{ width: `${Math.min(100, use.ratio * 100)}%` }} />}
      </div>
    </li>
  );
}

export const QuotaOverview = memo(function QuotaOverview({ data, namespace }: { data: KubeObject; namespace: string }) {
  const id = useId();
  const uses = useMemo(() => quotaUsage(data), [data]);
  const { data: limitRanges } = useLimitRanges(namespace);
  const hard = useMemo(() => Object.fromEntries(uses.map((u) => [u.resource, u.hard])), [uses]);
  const required = useMemo(() => requiredByQuota(hard, limitRanges ?? []), [hard, limitRanges]);
  const scopes = quotaScopes(data as Parameters<typeof quotaScopes>[0]);
  const full = uses.filter((u) => level(u.ratio) === "full").length;
  const near = uses.filter((u) => level(u.ratio) === "near").length;
  const top = uses[0];
  const missing = required.filter((r) => !r.coveredBy);
  const coveredBy = [...new Set(required.flatMap((r) => (r.coveredBy ? [r.coveredBy] : [])))];

  let state: { text: string; className: string };
  if (full) state = { text: t("quotaOverview.state.full", { count: full }), className: "text-status-error" };
  else if (near) state = { text: t("quotaOverview.state.near", { count: near }), className: "text-status-warning" };
  else if (top?.ratio) state = { text: t("quotaOverview.state.top", { resource: top.resource, pct: Math.round(top.ratio * 100) }), className: "text-content-secondary" };
  else state = { text: t("quotaOverview.state.unused"), className: "text-content-tertiary" };

  return (
    <section className="@container kg-card-flat space-y-4 p-4" aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={id} className="kg-section-title">
          <Gauge aria-hidden="true" />
          {t("quotaOverview.title")}
        </h2>
        <span className={cn("text-xs", state.className)}>{state.text}</span>
      </div>

      {scopes.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-content-secondary">{t("quotaOverview.scopes")}</h3>
          <ul className="space-y-1">
            {scopes.map((s, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2 text-xs">
                <span className="rounded-md border border-border bg-surface-inset px-2 py-0.5 font-mono text-content-secondary">
                  {s.operator ? `${s.name} ${s.operator}${s.values.length ? ` (${s.values.join(", ")})` : ""}` : s.name}
                </span>
                {hasMessage(`quotaOverview.scope.${s.name}`) && <span className="text-content-tertiary">{t(`quotaOverview.scope.${s.name}`)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {uses.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("quotaOverview.empty")}</p>
      ) : (
        GROUPS.map((g) => {
          const inGroup = uses.filter((u) => quotaGroup(u.resource) === g).sort((a, b) => a.resource.localeCompare(b.resource));
          if (inGroup.length === 0) return null;
          return (
            <div key={g} className="space-y-2">
              <h3 className="text-xs font-medium text-content-secondary">{t(`quotaOverview.group.${g}`)}</h3>
              <ul className="grid grid-cols-1 gap-x-6 gap-y-3 @2xl:grid-cols-2">
                {inGroup.map((u) => <QuotaBar key={u.resource} use={u} />)}
              </ul>
            </div>
          );
        })
      )}

      {required.length > 0 && (
        <div className={cn("space-y-1 rounded-md border px-3 py-2 text-xs", missing.length ? "border-status-warning/30 bg-status-warning-muted" : "border-border bg-surface-inset")}>
          <p className="text-content">
            {t("quotaOverview.required", { fields: required.map((r) => r.field).join(", ") })}
          </p>
          {missing.length > 0 ? (
            <p className="text-content-secondary">{t("quotaOverview.requiredMissing", { fields: missing.map((r) => r.field).join(", "), count: missing.length })}</p>
          ) : (
            <p className="text-content-secondary">
              {t("quotaOverview.requiredCovered", { count: coveredBy.length })}{" "}
              {coveredBy.map((name, i) => (
                <span key={name}>
                  {i > 0 && ", "}
                  <ObjectRefLink kind="LimitRange" apiVersion="v1" namespace={namespace} name={name} showKind={false} />
                </span>
              ))}
            </p>
          )}
        </div>
      )}
    </section>
  );
});
