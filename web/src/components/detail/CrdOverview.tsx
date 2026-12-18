// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A CustomResourceDefinition's Overview: what kind it adds and a link to
 * its objects, its versions (served, storage, deprecated), the columns
 * kubectl get prints for it, its conditions in words, and its schema as a
 * searchable tree.
 */
import { Columns3, List, Puzzle, Tags } from "lucide-react";
import { memo, type ReactNode, useId, useMemo, useState } from "react";
import { Link } from "react-router";

import { Select } from "@/components/ui";
import { hasMessage, t } from "@/i18n";
import { crdListHref } from "@/kinds/columns/cluster";
import type { KubeObject } from "@/kinds/types";
import { type Crd, type CrdVersion, defaultVersion, staleStoredVersions } from "@/lib/crd";
import { cn } from "@/lib/utils";

import { ConditionList, type ExplainedCondition } from "./ConditionList";
import { CrdSchema } from "./CrdSchema";
import { ObjectRefLink } from "./ObjectRefLink";
import { MetaRow } from "./shared";

const Chip = ({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "accent" | "warn" | "muted" }) => (
  <span className={cn(
    "inline-flex items-center rounded-md border px-1.5 py-px text-xs",
    tone === "accent" && "border-accent/30 bg-accent-muted text-accent",
    tone === "warn" && "border-status-warning/30 bg-status-warning-muted text-status-warning",
    tone === "muted" && "border-border text-content-tertiary",
    tone === "neutral" && "border-border bg-surface-inset text-content-secondary",
  )}>
    {children}
  </span>
);

/** Whether a CRD condition is as it should be; NonStructuralSchema and Terminating are good when false. */
function crdConditionOk(c: { type?: string; status?: string }): boolean {
  return c.type === "NonStructuralSchema" || c.type === "Terminating" ? c.status !== "True" : c.status === "True";
}

function explainCrdConditions(crd: Crd): ExplainedCondition[] {
  return (crd.status?.conditions ?? []).map((c) => {
    const type = c.type ?? "";
    const state = c.status === "True" ? "true" : "false";
    const ok = crdConditionOk(c);
    const titleKey = `crdOverview.condition.${type}.${state}`;
    const explainKey = `crdOverview.explain.${type}.${state}`;
    return {
      type,
      status: c.status,
      reason: c.reason,
      message: c.message,
      lastTransitionTime: c.lastTransitionTime,
      tone: ok ? "ok" : type === "Established" || type === "NamesAccepted" ? "error" : "warn",
      title: hasMessage(titleKey) ? t(titleKey) : type,
      explanation: hasMessage(explainKey) ? t(explainKey) : undefined,
    };
  });
}

/** One version: what the API server does with it, and its subresources. */
function VersionItem({ v }: { v: CrdVersion }) {
  const sub = [v.subresources?.status && "status", v.subresources?.scale && "scale"].filter(Boolean) as string[];
  return (
    <li className="space-y-1 py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 font-mono text-sm text-content">{v.name}</span>
        {v.storage && <Chip tone="accent">{t("crdOverview.versions.storage")}</Chip>}
        {v.served === false ? <Chip tone="muted">{t("crdOverview.versions.notServed")}</Chip> : <Chip>{t("crdOverview.versions.served")}</Chip>}
        {v.deprecated && <Chip tone="warn">{t("crdOverview.versions.deprecated")}</Chip>}
        {sub.length > 0 && <span className="text-xs text-content-tertiary">{t("crdOverview.versions.subresources", { list: sub.join(", ") })}</span>}
      </div>
      {v.deprecated && v.deprecationWarning && <p className="text-xs text-status-warning">{v.deprecationWarning}</p>}
    </li>
  );
}

/** The columns kubectl get prints for one version, after NAME (and before AGE unless one is AGE). */
function PrinterColumns({ version, picker }: { version: CrdVersion | undefined; picker?: ReactNode }) {
  const id = useId();
  const columns = version?.additionalPrinterColumns ?? [];
  return (
    <section className="@container kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="kg-section-title">
          <Columns3 aria-hidden="true" />
          {t("crdOverview.columns.title")}
        </h2>
        {picker}
      </div>
      {columns.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("crdOverview.columns.none")}</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {columns.map((c, i) => (
            <li key={`${c.name}-${i}`} className="grid grid-cols-1 gap-x-4 gap-y-0.5 py-1.5 text-xs @xl:grid-cols-[minmax(7rem,1fr)_6rem_minmax(0,2.5fr)]">
              <span className="flex flex-wrap items-baseline gap-1.5">
                <span className="font-medium text-content">{c.name}</span>
                {(c.priority ?? 0) > 0 && <Chip tone="muted">{t("crdOverview.columns.wide")}</Chip>}
              </span>
              <span className="font-mono text-content-tertiary">{c.format ? `${c.type} (${c.format})` : c.type}</span>
              <span className="min-w-0">
                <code className="break-all font-mono text-content-secondary">{c.jsonPath}</code>
                {c.description && <span className="block text-content-tertiary">{c.description}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export const CrdOverview = memo(function CrdOverview({ data }: { data: Crd }) {
  const id = useId();
  const versions = useMemo(() => data.spec?.versions ?? [], [data]);
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const selected = versions.find((v) => v.name === picked) ?? versions.find((v) => v.name === defaultVersion(data));
  const names = data.spec?.names ?? {};
  const kind = names.kind ?? "";
  const listHref = crdListHref(data as unknown as KubeObject);
  const stale = staleStoredVersions(data);
  const conditions = useMemo(() => explainCrdConditions(data), [data]);
  const conversion = data.spec?.conversion;
  const service = conversion?.webhook?.clientConfig?.service;

  const picker = (label: string) => versions.length > 1 && selected ? (
    <Select
      value={selected.name}
      onChange={setPicked}
      aria-label={label}
      className="text-xs"
      options={versions.map((v) => ({ value: v.name, label: v.storage ? t("crdOverview.versions.option", { version: v.name }) : v.name }))}
    />
  ) : undefined;

  return (
    <>
      <section className="kg-card-flat space-y-4 p-4" aria-labelledby={id}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id={id} className="kg-section-title">
            <Puzzle aria-hidden="true" />
            {t("crdOverview.title")}
          </h2>
          {listHref && (
            <Link to={listHref} className="kg-btn min-h-7 gap-1.5 px-2.5 text-xs">
              <List className="size-3.5" aria-hidden />
              {t("crdOverview.instances", { kind })}
            </Link>
          )}
        </div>
        <dl className="text-sm">
          <MetaRow label={t("crdOverview.kind")} value={kind} mono />
          <MetaRow label={t("crdOverview.group")} value={data.spec?.group ?? "-"} mono />
          <MetaRow label={t("crdOverview.scope")} value={data.spec?.scope === "Cluster" ? t("resourceList.cluster.scopeCluster") : t("resourceList.cluster.scopeNamespaced")} />
          <MetaRow label={t("crdOverview.names")}>
            <span className="font-mono text-xs">{[names.plural, names.singular].filter(Boolean).join(", ")}</span>
          </MetaRow>
          {(names.shortNames?.length ?? 0) > 0 && (
            <MetaRow label={t("crdOverview.shortNames")}>
              <span className="flex flex-wrap justify-end gap-1">{names.shortNames!.map((n) => <Chip key={n}><span className="font-mono">{n}</span></Chip>)}</span>
            </MetaRow>
          )}
          {(names.categories?.length ?? 0) > 0 && (
            <MetaRow label={t("crdOverview.categories")}>
              <span className="flex flex-wrap justify-end gap-1">{names.categories!.map((n) => <Chip key={n}><Tags className="mr-1 size-3" aria-hidden /><span className="font-mono">{n}</span></Chip>)}</span>
            </MetaRow>
          )}
          <MetaRow label={t("crdOverview.conversion")}>
            {conversion?.strategy === "Webhook" ? (
              <span>
                {t("crdOverview.webhook")}{" "}
                {service?.name
                  ? <ObjectRefLink kind="Service" apiVersion="v1" namespace={service.namespace} name={service.name} />
                  : <span className="break-all font-mono text-xs">{conversion.webhook?.clientConfig?.url}</span>}
              </span>
            ) : t("crdOverview.noConversion")}
          </MetaRow>
          <MetaRow label={t("crdOverview.storedVersions")} value={(data.status?.storedVersions ?? []).join(", ") || "-"} mono />
        </dl>
        {stale.length > 0 && (
          <p className="rounded-md border border-status-warning/30 bg-status-warning-muted px-3 py-2 text-xs text-content">
            {t("crdOverview.stale", { versions: stale.join(", "), count: stale.length })}
          </p>
        )}
      </section>

      <section className="kg-card-flat space-y-3 p-4" aria-labelledby={`${id}-versions`}>
        <h2 id={`${id}-versions`} className="kg-section-title">{t("crdOverview.versions.title")}</h2>
        <ul className="divide-y divide-border/60">
          {versions.map((v) => <VersionItem key={v.name} v={v} />)}
        </ul>
      </section>

      <ConditionList conditions={conditions} />
      <PrinterColumns version={selected} picker={picker(t("crdOverview.columns.version"))} />
      <CrdSchema key={selected?.name} schema={selected?.schema?.openAPIV3Schema} kind={kind} versionPicker={picker(t("crdOverview.schema.version"))} />
    </>
  );
});
