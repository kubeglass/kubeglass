// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { CheckCircle2, CircleAlert, ExternalLink, GitCompare } from "lucide-react";

import { Badge, type BadgeVariant } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InlineError } from "@/components/ui/InlineError";
import { t } from "@/i18n";
import type { ApplyAction, ApplyResponse } from "@/lib/apply";
import { cn } from "@/lib/utils";

import type { ObjectRow } from "./manifestRows";

const ACTION_BADGE: Record<ApplyAction, BadgeVariant> = {
  created: "success",
  configured: "info",
  unchanged: "default",
  applied: "success",
  skipped: "default",
  error: "error",
};

interface Props {
  /** Out of the way while a diff takes the room. */
  hidden?: boolean;
  rows: ObjectRow[];
  /** The API server's answer for the text as it is. */
  outcome?: ApplyResponse;
  /** A request that failed as a whole (no connection, read-only, ...). */
  requestError?: string;
  /** Objects that failed because other field managers own their fields. */
  conflicts: number;
  busy: "validate" | "apply" | null;
  onForce: () => void;
  onReveal: (line: number) => void;
  onDiff: (index: number | null) => void;
  diffOf: number | null;
  onOpen: (href: string) => void;
}

/** The objects of the manifest and, after a dry run or apply, what happened to each. */
export function ManifestObjectList({ hidden, rows, outcome, requestError, conflicts, busy, onForce, onReveal, onDiff, diffOf, onOpen }: Props) {
  const unreadable = rows.filter((r) => r.error).length;
  return (
    <section
      aria-label={t("createResource.objects")}
      hidden={hidden}
      className="flex max-h-[42%] min-h-0 shrink-0 flex-col border-t border-border bg-surface lg:max-h-none lg:w-[23rem] lg:border-l lg:border-t-0"
    >
      <div className="flex shrink-0 items-baseline gap-2 border-b border-border px-4 py-2">
        <h3 className="text-xs font-semibold text-content">{t("createResource.objects")}</h3>
        <span className="text-xs text-content-tertiary" aria-live="polite">
          {summary(rows, outcome, unreadable)}
        </span>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {requestError && <InlineError compact message={requestError} />}
        {outcome && outcome.failed === 0 && (
          <p role="status" className="flex items-start gap-2 rounded-lg bg-status-success-muted px-3 py-2 text-xs text-content">
            <CheckCircle2 className="mt-px size-3.5 shrink-0 text-status-success" aria-hidden />
            {outcome.dryRun ? t("createResource.dryRunPassed") : t("createResource.appliedAll", { count: outcome.results.length })}
          </p>
        )}
        {outcome && outcome.failed > 0 && (
          <p role="alert" className="flex items-start gap-2 rounded-lg bg-status-error-muted px-3 py-2 text-xs text-content">
            <CircleAlert className="mt-px size-3.5 shrink-0 text-status-error" aria-hidden />
            {outcome.dryRun
              ? t("createResource.dryRunFailed", { count: outcome.failed })
              : outcome.failed === outcome.results.length ? t("createResource.noneApplied") : t("createResource.someFailed", { count: outcome.failed })}
          </p>
        )}
        {conflicts > 0 && (
          <div className="space-y-2 rounded-lg bg-status-warning-muted px-3 py-2 text-xs text-content">
            <p>{t("createResource.conflicts", { count: conflicts })}</p>
            <Button size="xs" onClick={onForce} disabled={!!busy}>{t("createResource.force")}</Button>
          </div>
        )}
        {rows.length === 0 ? (
          <p className="px-1 py-6 text-center text-xs text-content-tertiary">{t("createResource.empty")}</p>
        ) : (
          <ul className="space-y-1.5">
            {rows.map((row) => <ObjectItem key={row.key} row={row} dryRun={!!outcome?.dryRun} onReveal={onReveal} onDiff={onDiff} diffOf={diffOf} onOpen={onOpen} />)}
          </ul>
        )}
      </div>
    </section>
  );
}

function ObjectItem({ row, dryRun, onReveal, onDiff, diffOf, onOpen }: { row: ObjectRow; dryRun: boolean } & Pick<Props, "onReveal" | "onDiff" | "diffOf" | "onOpen">) {
  const r = row.result;
  const message = r?.message ?? row.error;
  const failed = r ? r.action === "error" : !!row.error;
  const where = row.scope === "namespaced"
    ? row.namespaceDefaulted ? t("createResource.inNamespaceDefaulted", { namespace: row.namespace }) : t("createResource.inNamespace", { namespace: row.namespace })
    : row.scope === "cluster" ? t("createResource.clusterWide") : "";
  const showingDiff = diffOf === row.index && !!r?.before;
  return (
    <li className={cn("rounded-lg border px-3 py-2", failed ? "border-status-error/40" : "border-border", showingDiff && "border-accent")}>
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => onReveal(row.line)}
          className="min-w-0 flex-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          title={t("createResource.showLine", { line: row.line })}
        >
          <span className="block truncate text-xs">
            {row.kind ? (
              <>
                <span className="text-content-secondary">{row.kind}</span>{" "}
                <span className="font-mono text-content">{row.name || t("createResource.noName")}</span>
              </>
            ) : (
              <span className="text-content-secondary">{t("createResource.document", { n: row.document + 1 })}</span>
            )}
          </span>
          <span className="block truncate text-xs text-content-tertiary">
            {where ? `${where} · ` : ""}{t("createResource.line", { line: row.line })}
          </span>
        </button>
        {r ? (
          <Badge variant={ACTION_BADGE[r.action]} className="shrink-0">{t(`createResource.${dryRun ? "dryRunAction" : "action"}.${r.action}`)}</Badge>
        ) : row.error ? (
          <Badge variant="error" className="shrink-0">{row.yamlError ? t("createResource.unreadable") : t("createResource.incomplete")}</Badge>
        ) : null}
      </div>
      {message && (
        <p className={cn("mt-1.5 whitespace-pre-wrap break-words text-xs", failed ? "text-status-error" : "text-content-secondary")}>{message}</p>
      )}
      {(r?.before || row.href) && (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {r?.before && (
            <Button size="xs" aria-pressed={showingDiff} iconLeft={<GitCompare className="size-3.5" />} onClick={() => onDiff(showingDiff ? null : row.index)}>
              {t("yamlEditor.whatChanges")}
            </Button>
          )}
          {row.href && (
            <Button size="xs" iconLeft={<ExternalLink className="size-3.5" />} onClick={() => onOpen(row.href!)}>{t("createResource.open")}</Button>
          )}
        </div>
      )}
    </li>
  );
}

/** "3 objects", or after the server answered, what happened to them. */
function summary(rows: ObjectRow[], outcome: ApplyResponse | undefined, unreadable: number): string {
  if (!outcome) {
    const count = t("resourceList.count", { count: rows.length });
    return unreadable ? `${count} · ${t("createResource.unreadableCount", { count: unreadable })}` : count;
  }
  const counts = new Map<string, number>();
  for (const r of outcome.results) counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
  const prefix = outcome.dryRun ? "dryRunCount" : "count";
  return [...counts].map(([action, count]) => t(`createResource.${prefix}.${action}`, { count })).join(" · ");
}
