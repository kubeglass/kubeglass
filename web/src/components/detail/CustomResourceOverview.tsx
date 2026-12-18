// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a custom resource says about itself, or any kind KubeGlass has no
 * card for: the values its kind's printer columns name (a CRD's
 * additionalPrinterColumns for the version served), as kubectl get prints
 * them, and its conditions with their reasons and messages. The columns
 * come from the API server's Table form of the one object, which formats
 * them as kubectl does (a date as an age), so no JSONPath is evaluated here.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { memo, useId } from "react";

import { printerCellText } from "@/components/resource-list/cells";
import { kubeRetry } from "@/hooks/kube-query/polling";
import { t } from "@/i18n";
import type { KindDef, KubeObject } from "@/kinds/types";
import type { TableColumn } from "@/kinds/useObjects";
import { apiClient, P } from "@/lib/api";
import { cn, formatAge } from "@/lib/utils";

import { conditionHealthy, MetaRow } from "./shared";

/** Columns the page shows already. */
const SHOWN = new Set(["name", "namespace", "age"]);

interface Condition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

/**
 * The kind's printer columns with the object's values, from the API
 * server's Table form of the object itself, as kubectl get NAME reads it:
 * a get of the object, which a user who may not list the kind may do.
 */
function usePrinterValues(kind: KindDef | undefined, namespace: string, name: string, data: KubeObject) {
  return useQuery({
    // The object's version: its values follow it as the page reads it again.
    queryKey: ["object-table", kind?.group, kind?.version, kind?.resource, namespace, name, data.metadata.resourceVersion],
    queryFn: async ({ signal }) => {
      const q = namespace ? `?${new URLSearchParams({ namespace })}` : "";
      const res = await apiClient.get<{ columns?: TableColumn[]; cells?: unknown[] }>(`/api/v1/objects/${P(kind!.group || "_core")}/${P(kind!.version)}/${P(kind!.resource)}/${P(name)}${q}`, { signal });
      const cells = res?.cells ?? [];
      return (res?.columns ?? []).flatMap((column, i) => (SHOWN.has(column.name.toLowerCase()) ? [] : [{ column, value: cells[i] }]));
    },
    enabled: !!kind && !!name,
    staleTime: 10_000,
    retry: kubeRetry,
    placeholderData: keepPreviousData,
  });
}

export const CustomResourceOverview = memo(function CustomResourceOverview({ kind, namespace, name, data }: { kind: KindDef | undefined; namespace: string; name: string; data: KubeObject }) {
  const id = useId();
  const { data: values } = usePrinterValues(kind, namespace, name, data);
  const status = (data as { status?: { conditions?: unknown } }).status;
  const conditions = (Array.isArray(status?.conditions) ? status.conditions as Condition[] : []).filter((c) => c.type);
  if ((values?.length ?? 0) === 0 && conditions.length === 0) return null;

  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("customResourceOverview.title")}</h2>
      {values && values.length > 0 && (
        <dl className="text-sm">
          {values.map(({ column, value }) => {
            const text = printerCellText(value);
            return (
              <MetaRow key={column.name} label={column.name} mono={column.type !== "date"}>
                <span className={cn("break-all", !text && "text-content-tertiary")} title={column.description}>{text || "–"}</span>
              </MetaRow>
            );
          })}
        </dl>
      )}
      {conditions.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs text-content-tertiary">{t("overviewTab.conditions")}</h3>
          <ul className="space-y-1.5">
            {conditions.map((c) => {
              const healthy = conditionHealthy(c.type ?? "", c.status ?? "");
              return (
                <li key={c.type} className="flex items-start gap-2 text-xs">
                  <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", healthy ? "bg-status-success" : "bg-status-warning")} aria-hidden />
                  <div className="min-w-0">
                    <p className="text-content-secondary">
                      <span className="font-medium text-content">{`${c.type}: ${c.status ?? ""}`}</span>
                      {c.reason && <span className="text-content-tertiary">{` · ${c.reason}`}</span>}
                      {c.lastTransitionTime && <span className="text-content-tertiary">{` · ${t("customResourceOverview.since", { age: formatAge(c.lastTransitionTime) })}`}</span>}
                    </p>
                    {c.message && <p className="mt-0.5 break-words text-content-tertiary">{c.message}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
});
