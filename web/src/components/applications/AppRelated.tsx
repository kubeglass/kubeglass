// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What else an application is made of (lib/applications related): the
 * autoscalers that scale its workloads, the disruption budgets that cover
 * its pods, and the ConfigMaps, Secrets and volume claims its pods use.
 */
import { memo, useId } from "react";
import { Link } from "react-router";

import { StatusCell } from "@/components/resource-list/cells";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import type { KindDef, Row } from "@/kinds/types";
import { type Application, appParts, type ObjectRef } from "@/lib/applications";
import { resourceDetailHref } from "@/lib/utils";

/** The kinds, in the order the panel lists them. */
const KINDS = ["HorizontalPodAutoscaler", "PodDisruptionBudget", "ConfigMap", "Secret", "PersistentVolumeClaim"] as const;
type RelatedKind = (typeof KINDS)[number];

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
/** A count or a percentage, as a budget gives it. */
const amount = (v: unknown): string | undefined => (typeof v === "number" || typeof v === "string" ? String(v) : undefined);

/** An autoscaler's range and where it is, a disruption budget's limit and what it allows now. */
export function relatedFacts(kind: string, obj: Row["obj"] | undefined): string | undefined {
  const spec = (obj?.spec ?? {}) as Record<string, unknown>;
  const status = (obj?.status ?? {}) as Record<string, unknown>;
  if (kind === "HorizontalPodAutoscaler") {
    const max = num(spec.maxReplicas);
    if (max === undefined) return undefined;
    const range = t("appPage.related.replicas", { min: num(spec.minReplicas) ?? 1, max });
    const current = num(status.currentReplicas);
    return current === undefined ? range : `${range} · ${t("appPage.related.now", { count: current })}`;
  }
  if (kind === "PodDisruptionBudget") {
    const min = amount(spec.minAvailable);
    const max = amount(spec.maxUnavailable);
    const limit = min !== undefined ? t("appPage.related.minAvailable", { value: min }) : max !== undefined ? t("appPage.related.maxUnavailable", { value: max }) : undefined;
    const allowed = num(status.disruptionsAllowed);
    return [limit, allowed !== undefined && t("appPage.related.disruptionsAllowed", { count: allowed })].filter(Boolean).join(" · ") || undefined;
  }
  return undefined;
}

export const AppRelated = memo(function AppRelated({ app, kinds, rows }: {
  app: Application;
  kinds: Record<string, KindDef | undefined>;
  rows: (kind: string, name: string, namespace: string) => Row | undefined;
}) {
  const id = useId();
  const several = !!app.parts;
  const refs: Required<ObjectRef>[] = appParts(app).flatMap((p) => p.related.map((r) => ({ ...r, namespace: r.namespace ?? p.namespace })));
  if (refs.length === 0) return null;
  const groups = KINDS.map((kind) => ({ kind, refs: refs.filter((r) => r.kind === kind) })).filter((g) => g.refs.length > 0);
  return (
    <section aria-labelledby={id} className="min-w-0 rounded-lg border border-border bg-surface">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
        <h2 id={id} className="flex-1 text-[0.8125rem] font-semibold text-content">
          {t("appPage.related.title")}
          <span className="ml-2 font-normal text-content-tertiary">{refs.length}</span>
        </h2>
      </div>
      <div className="divide-y divide-border/60">
        {groups.map((g) => (
          <div key={g.kind} className="px-4 py-2">
            <h3 className="text-xs text-content-tertiary">{t(`appPage.related.kinds.${g.kind satisfies RelatedKind}`)}</h3>
            <ul className="mt-1 space-y-1">
              {g.refs.map((r) => {
                const kind = kinds[r.kind];
                const row = rows(r.kind, r.name, r.namespace);
                const facts = relatedFacts(r.kind, row?.obj);
                const showStatus = !!row?.summary && row.summary.tone !== "ok" && row.summary.tone !== "neutral";
                return (
                  <li key={`${r.namespace}/${r.name}`} className="min-w-0">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <Link
                        to={kind ? objectHref(kind, r.namespace, r.name) : resourceDetailHref(r.kind, r.namespace, r.name)}
                        className="min-w-0 truncate font-mono text-[0.8125rem] text-content hover:underline"
                        title={several ? `${r.namespace}/${r.name}` : r.name}
                      >
                        {r.name}
                      </Link>
                      {several && <span className="shrink-0 font-mono text-xs text-content-tertiary">{r.namespace}</span>}
                      {showStatus && row && <span className="ml-auto shrink-0 text-xs"><StatusCell row={row} /></span>}
                    </div>
                    {facts && <p className="truncate text-xs text-content-secondary">{facts}</p>}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
});
