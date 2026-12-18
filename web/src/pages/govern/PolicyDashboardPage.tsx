// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Unified policy violation dashboard - aggregates OPA Gatekeeper constraint
 * violations and Kyverno PolicyReport failures into a single compliance view.
 */
import {
  AlertTriangle,
  Filter,
  Info,
  OctagonAlert,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  ShieldX,
} from "lucide-react";
import { useCallback, useMemo, useRef } from "react";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { EmptyState } from "@/components/shared/EmptyState";
import { NamespaceEmptyState, usePickedNamespace } from "@/components/shared/NamespaceEmptyState";
import { FilteredCounts, SummaryCard, SummaryCards } from "@/components/shared/SummaryCard";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { Select } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import type { PolicyEngineState, PolicyFilters, PolicyViolation, PolicyViolationsResponse } from "@/hooks/security/usePolicyViolations";
import { usePolicyViolations } from "@/hooks/security/usePolicyViolations";
import { useSearchParam } from "@/hooks/useSearchParam";
import { t } from "@/i18n";
import { policyRank } from "@/lib/policy-rank";
import { cn, namesWithMore } from "@/lib/utils";
// Severity badge

const severityConfig = {
  critical: {
    icon: OctagonAlert,
    get label() { return t("policy.critical"); },
    className: "bg-status-error-muted text-status-error",
    dot: "bg-status-error",
  },
  high: {
    icon: ShieldX,
    get label() { return t("policy.high"); },
    className: "bg-status-high-muted text-status-high",
    dot: "bg-status-high",
  },
  medium: {
    icon: AlertTriangle,
    get label() { return t("policy.medium"); },
    className: "bg-status-warning-muted text-status-warning",
    dot: "bg-status-warning",
  },
  low: {
    icon: ShieldAlert,
    get label() { return t("policy.low"); },
    className: "bg-accent-muted text-accent",
    dot: "bg-accent",
  },
  info: {
    icon: ShieldCheck,
    get label() { return t("policy.info"); },
    className: "bg-surface-inset text-content-tertiary",
    dot: "bg-content-tertiary",
  },
  // The policy gives none; KubeGlass doesn't make one up.
  none: {
    icon: ShieldQuestion,
    get label() { return t("policy.noSeverity"); },
    className: "bg-surface-inset text-content-tertiary",
    dot: "bg-content-tertiary",
  },
} as const;

function SeverityBadge({ severity }: { severity: string }) {
  const cfg = (severityConfig as Record<string, (typeof severityConfig)[keyof typeof severityConfig] | undefined>)[severity || "none"] ?? severityConfig.none;
  const Icon = cfg.icon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
        cfg.className,
      )}
    >
      <Icon className="w-3 h-3" />
      {cfg.label}
    </span>
  );
}

// Engine tag

function EngineTag({ engine }: { engine: string }) {
  const isGK = engine === "gatekeeper";
  return (
    <span
      className={cn(
        "inline-block rounded px-1.5 py-0.5 text-xs font-medium",
        isGK
          ? "bg-accent-teal-muted text-accent-teal"
          : "bg-accent-purple-muted text-accent-purple",
      )}
    >
      {isGK ? "Gatekeeper" : "Kyverno"}
    </span>
  );
}

// Action tag

function ActionTag({ action }: { action: string }) {
  if (!action) {
    // The dash is for the eye; a screen reader gets the reason, which the title gives on hover.
    return (
      <span className="text-xs text-content-tertiary" title={t("policy.actionUnknown")}>
        <span aria-hidden="true">-</span>
        <span className="sr-only">{t("policy.actionUnknown")}</span>
      </span>
    );
  }
  const style = action === "deny"
    ? "bg-status-error-muted text-status-error"
    : action === "warn"
      ? "bg-status-warning-muted text-status-warning"
      : "bg-surface-inset text-content-tertiary";
  return (
    <span className={cn("inline-block rounded px-1.5 py-0.5 text-xs font-medium", style)}>
      {action}
    </span>
  );
}

// What was read

const ENGINE_NAMES: Record<PolicyViolation["engine"], string> = { gatekeeper: "OPA Gatekeeper", kyverno: "Kyverno" };

/** The engines asked about and whether each was read; none from servers before 2026-10. */
function engineStates(data: PolicyViolationsResponse | undefined): [PolicyViolation["engine"], PolicyEngineState][] {
  return Object.entries(data?.engines ?? {}) as [PolicyViolation["engine"], PolicyEngineState][];
}

/** What KubeGlass couldn't read, a sentence each. */
function unreadNotes(data: PolicyViolationsResponse | undefined): string[] {
  const notes: string[] = [];
  const engines = data?.engines ?? {};
  if (engines.gatekeeper === "forbidden") notes.push(t("policy.gatekeeperForbidden"));
  if (engines.gatekeeper === "unavailable") notes.push(t("policy.gatekeeperUnavailable"));
  const constraints = data?.skippedConstraints ?? [];
  if (constraints.length > 0) notes.push(t("policy.skippedConstraints", { count: constraints.length, names: namesWithMore(constraints) }));
  const failed = data?.unavailableConstraints ?? [];
  if (failed.length > 0) notes.push(t("policy.unavailableConstraints", { count: failed.length, names: namesWithMore(failed) }));
  if (engines.kyverno === "forbidden") notes.push(t("policy.kyvernoForbidden"));
  if (engines.kyverno === "unavailable") notes.push(t("policy.kyvernoUnavailable"));
  const namespaces = data?.skippedNamespaces ?? [];
  if (namespaces.length > 0) notes.push(t("policy.skippedNamespaces", { count: namespaces.length, namespaces: namesWithMore(namespaces) }));
  if (data?.skippedClusterReports) notes.push(t("policy.skippedClusterReports"));
  if (data?.clusterReportsUnavailable) notes.push(t("policy.clusterReportsUnavailable"));
  return notes;
}

/**
 * Gatekeeper's audit keeps as many violations a constraint as its
 * --constraint-violations-limit and counts the rest: which constraints the
 * table lists only some of, and what the cards count. The server counts the
 * rest only across every namespace, not in the one picked or the allowed ones.
 */
function truncatedNote(data: PolicyViolationsResponse | undefined, scope: "all" | "namespace" | "allowed"): string {
  const cut = data?.truncated ?? [];
  if (cut.length === 0) return "";
  const first = cut[0]!;
  const which = cut.length === 1
    ? t("policy.truncatedOne", { listed: first.listed, total: first.total, policy: first.policy })
    : t("policy.truncatedSome", { count: cut.length, policies: namesWithMore(cut.map((c) => t("policy.listedOf", { policy: c.policy, listed: c.listed, total: c.total }))) });
  const counts = { all: "policy.truncatedCountsAll", namespace: "policy.truncatedCountsListed", allowed: "policy.truncatedCountsAllowed" } as const;
  return `${which} ${t(counts[scope])}`;
}

/** The violations shown leave out what these say. */
function UnreadNotice({ notes }: { notes: string[] }) {
  return (
    <div role="status" className="flex items-start gap-2 rounded-lg bg-status-warning-muted px-3 py-2 text-xs text-content">
      <ShieldQuestion className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden />
      <ul className="flex flex-col gap-1">
        {notes.map((n) => <li key={n}>{n}</li>)}
      </ul>
    </div>
  );
}

// Empty state

/** Nothing reported by the engines read, with nothing left out and no filter on. */
function NoViolations({ data }: { data: PolicyViolationsResponse | undefined }) {
  const engines = engineStates(data);
  const read = engines.filter(([, s]) => s === "ok").map(([e]) => ENGINE_NAMES[e]);
  const missing = engines.filter(([, s]) => s === "notInstalled").map(([e]) => ENGINE_NAMES[e]);
  const description = engines.length === 0
    ? t("policy.noViolationsReportedBy")
    : read.length > 1
      ? t("policy.neitherReports")
      : missing.length > 0
        ? t("policy.engineReportsNoneOtherMissing", { engine: read[0], other: missing[0] })
        : t("policy.engineReportsNone", { engine: read[0] });
  return (
    <div role="status" className="flex flex-col items-center justify-center py-10 gap-4 text-center">
      <div className="w-14 h-14 rounded-2xl bg-status-success-muted flex items-center justify-center" aria-hidden="true">
        <ShieldCheck className="w-7 h-7 text-status-success" />
      </div>
      <div>
        <h3 className="text-sm font-semibold text-content mb-1">{t("policy.noPolicyViolations")}</h3>
        <p className="text-xs text-content-secondary max-w-sm">{description}</p>
      </div>
    </div>
  );
}

/**
 * What the page says without violations. It is an all-clear only from an
 * engine whose reports were read, with nothing left out: a user who may not
 * read them, or a cluster without either engine, gets no green shield.
 */
function PolicyEmptyState({ data, engine, filtered, namespace, notes, onRetry, onClearFilters }: {
  data: PolicyViolationsResponse | undefined;
  /** The engine filter's engine, or "". */
  engine: string;
  filtered: boolean; namespace: string | undefined; notes: string[]; onRetry: () => void; onClearFilters: () => void;
}) {
  const engines = engineStates(data);
  const unknown = <ShieldQuestion className="w-7 h-7 text-content-tertiary" />;
  if (engines.length > 0 && !engines.some(([, s]) => s === "ok")) {
    if (engines.every(([, s]) => s === "notInstalled")) {
      // Under an engine filter the server reports only that engine, which says nothing of the other.
      if (engine && engines.length === 1) {
        return <EmptyState icon={unknown} title={t("policy.pickedEngineNotInstalled", { engine: ENGINE_NAMES[engines[0]![0]] })} action={{ label: t("common.clearFilters"), onClick: onClearFilters }} />;
      }
      return <EmptyState icon={unknown} title={t("policy.noEngine")} description={t("policy.noEngineBody")} />;
    }
    const missing = engines.filter(([, s]) => s === "notInstalled").map(([e]) => t("policy.engineNotInstalled", { engine: ENGINE_NAMES[e] }));
    const failed = engines.some(([, s]) => s === "unavailable");
    return (
      <EmptyState icon={unknown} title={t("policy.reportsUnread")} action={failed ? { label: t("emptyState.tryAgain"), onClick: onRetry } : undefined}>
        <ul className="mt-2 flex max-w-md flex-col gap-1 text-xs text-content-secondary">
          {[...notes, ...missing].map((n) => <li key={n}>{n}</li>)}
        </ul>
      </EmptyState>
    );
  }
  if (filtered) return <EmptyState title={t("policy.noViolationsMatchThe")} action={{ label: t("common.clearFilters"), onClick: onClearFilters }} />;
  // The notice above says what was left out.
  if (notes.length > 0) return <EmptyState icon={unknown} title={t("policy.noneInWhatWasRead")} />;
  if (namespace) return <NamespaceEmptyState title={t("policy.noneInNamespace", { namespace })} body={t("policy.noneInNamespaceBody")} />;
  return <NoViolations data={data} />;
}

// Main page component

function PolicyDashboardPage() {
  const isHub = useIsInsideHub();
  const [engineFilter, setEngineFilter] = useSearchParam("engine", "");
  const [severityFilter, setSeverityFilter] = useSearchParam("severity", "");
  const namespace = usePickedNamespace();
  // A user who may read only some namespaces has them in Settings.
  const allowed = useAllowedNamespaces();

  const apiFilters = useMemo<PolicyFilters>(() => {
    const f: PolicyFilters = {};
    if (engineFilter) f.engine = engineFilter;
    if (severityFilter) f.severity = severityFilter;
    if (namespace) f.namespace = namespace;
    else if (allowed.length > 0) f.namespaces = allowed;
    return f;
  }, [engineFilter, severityFilter, namespace, allowed]);

  const { data, isLoading, isError, refetch } = usePolicyViolations(apiFilters);

  const violations = data?.violations ?? [];
  const notes = useMemo(() => unreadNotes(data), [data]);
  const cutNote = truncatedNote(data, namespace ? "namespace" : allowed.length > 0 ? "allowed" : "all");
  // With no engine read, the empty state says what wasn't, and there is
  // nothing to count. An engine that gave violations was read, whatever it
  // says.
  const engines = engineStates(data);
  const someRead = engines.some(([, s]) => s === "ok") || violations.length > 0;
  const summary = engines.length === 0 || someRead ? data?.summary : undefined;

  const handleEngine = useCallback((v: string) => setEngineFilter(v), [setEngineFilter]);
  const handleSeverity = useCallback((v: string) => setSeverityFilter(v), [setSeverityFilter]);
  // The server counts the violations these pick.
  const filtered = !!engineFilter || !!severityFilter;
  const engineRef = useRef<HTMLSelectElement>(null);
  // The button goes with the empty state: focus moves to the filters.
  const clearFilters = useCallback(() => {
    setEngineFilter("");
    setSeverityFilter("");
    engineRef.current?.focus();
  }, [setEngineFilter, setSeverityFilter]);

  const violationColumns = useMemo<TableColumn<PolicyViolation>[]>(
    () => [
      {
        key: "severity", width: "6.5rem", mobile: true,
        label: t("policy.severity"),
        sortValue: (v) => policyRank(v),
        searchValue: (v) => v.severity || t("policy.noSeverity"),
        render: (v) => <SeverityBadge severity={v.severity} />,
      },
      {
        key: "policy", width: "minmax(14rem, 2fr)", primary: true,
        label: t("policy.policyRule"),
        sortValue: (v) => v.policy,
        searchValue: (v) => [v.policy, v.rule, v.category].filter(Boolean).join(" "),
        render: (v) => (
          <div className="min-w-0">
            <p className="text-sm font-medium text-content truncate max-w-[300px]" title={v.policy}>{v.policy}</p>
            {v.rule && <p className="text-xs text-content-tertiary truncate" title={v.rule}>{t("policy.rule", { rule: v.rule })}</p>}
          </div>
        ),
      },
      {
        key: "resource", width: "minmax(12rem, 1.6fr)",
        label: t("policy.resource"),
        sortValue: (v) => `${v.resourceKind}/${v.resourceName}`,
        searchValue: (v) => [v.resourceKind, v.resourceName, v.resourceNamespace].filter(Boolean).join(" "),
        render: (v) => (
          <div>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-xs font-medium text-content">{v.resourceKind}</span>
              <span className="text-xs text-content-tertiary">/</span>
              <span className="text-xs text-content-secondary truncate max-w-[180px]" title={v.resourceName}>{v.resourceName}</span>
            </div>
            {v.resourceNamespace && (
              <p className="text-xs text-content-tertiary mt-0.5">{t("policy.ns", { resourceNamespace: v.resourceNamespace })}</p>
            )}
          </div>
        ),
      },
      {
        key: "engine", width: "6.5rem",
        label: t("policy.engine"),
        sortValue: (v) => v.engine,
        render: (v) => <EngineTag engine={v.engine} />,
      },
      {
        key: "action", width: "6rem",
        label: t("policy.action"),
        sortValue: (v) => v.action,
        render: (v) => <ActionTag action={v.action} />,
      },
    ],
    [],
  );

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      {!isHub && (
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-status-error-muted flex items-center justify-center">
          <Shield className="w-5 h-5 text-status-error" />
        </div>
        <div>
          <h1 className="text-xl font-semibold text-content">{t("policy.policyViolations")}</h1>
          <p className="text-sm text-content-tertiary">
            {t("policy.opaGatekeeperKyvernoCompliance")}
          </p>
        </div>
      </div>
      )}

      {/* Summary cards */}
      {summary && filtered && <FilteredCounts>{t("policy.countsFiltered")}</FilteredCounts>}
      {summary && notes.length > 0 && <FilteredCounts icon={ShieldQuestion}>{t("policy.countsRead")}</FilteredCounts>}
      {summary && (
        <SummaryCards>
          <SummaryCard
            label={t("policy.totalViolations")}
            value={summary.total}
            icon={Shield}
            color="text-content"
            bgColor="bg-surface-inset"
          />
          {(summary.bySeverity?.critical ?? 0) > 0 && (
            <SummaryCard
              label={t("policy.critical")}
              value={summary.bySeverity.critical ?? 0}
              icon={OctagonAlert}
              color="text-status-error"
              bgColor="bg-status-error-muted"
            />
          )}
          <SummaryCard
            label={t("policy.high")}
            value={summary.bySeverity?.high ?? 0}
            icon={ShieldX}
            color="text-status-high"
            bgColor="bg-status-high-muted"
          />
          <SummaryCard
            label={t("policy.medium")}
            value={summary.bySeverity?.medium ?? 0}
            icon={AlertTriangle}
            color="text-status-warning"
            bgColor="bg-status-warning-muted"
          />
          <SummaryCard
            label={t("policy.low")}
            value={summary.bySeverity?.low ?? 0}
            icon={ShieldAlert}
            color="text-accent"
            bgColor="bg-accent-muted"
          />
          {(summary.bySeverity?.info ?? 0) > 0 && (
            <SummaryCard
              label={t("policy.info")}
              value={summary.bySeverity.info ?? 0}
              icon={ShieldCheck}
              color="text-content-secondary"
              bgColor="bg-surface-inset"
            />
          )}
          {(summary.bySeverity?.none ?? 0) > 0 && (
            <SummaryCard
              label={t("policy.noSeverity")}
              value={summary.bySeverity.none ?? 0}
              icon={ShieldQuestion}
              color="text-content-secondary"
              bgColor="bg-surface-inset"
            />
          )}
          <SummaryCard
            label={t("policy.policies")}
            value={summary.policyCount}
            icon={ShieldCheck}
            color="text-content-secondary"
            bgColor="bg-surface-inset"
          />
        </SummaryCards>
      )}

      {/* Pre-filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <Filter className="w-3.5 h-3.5 text-content-tertiary" />
          <Select
            ref={engineRef}
            value={engineFilter}
            onChange={handleEngine}
            aria-label={t("policy.filterByEngine")}
            options={[
              { value: "", label: t("policy.allEngines") },
              { value: "gatekeeper", label: "Gatekeeper" },
              { value: "kyverno", label: "Kyverno" },
            ]}
          />
        </div>
        <Select
          value={severityFilter}
          onChange={handleSeverity}
          aria-label={t("policy.filterBySeverity")}
          options={[
            { value: "", label: t("policy.allSeverities") },
            { value: "critical", label: t("policy.critical") },
            { value: "high", label: t("policy.high") },
            { value: "medium", label: t("policy.medium") },
            { value: "low", label: t("policy.low") },
            { value: "info", label: t("policy.info") },
            { value: "none", label: t("policy.noSeverity") },
          ]}
        />
      </div>

      {/* Table. The notices and empty states are status regions; the table
          isn't one, so a refresh that changes a row isn't read out. */}
      <div>
        {isLoading && <TableSkeleton columns={4} rows={6} />}

        {isError && (
          <InlineError message={t("policy.failedToLoadPolicy")} onRetry={() => void refetch()} />
        )}

        {!isLoading && !isError && someRead && notes.length > 0 && <div className="mb-3"><UnreadNotice notes={notes} /></div>}

        {!isLoading && !isError && cutNote && (
          <p role="status" className="mb-3 flex items-start gap-2 rounded-lg bg-status-info-muted px-3 py-2 text-xs text-content">
            <Info className="mt-0.5 size-3.5 shrink-0 text-status-info" aria-hidden />
            {cutNote}
          </p>
        )}

        {/* Under a filter nothing is nothing that matches, not an all-clear. */}
        {!isLoading && !isError && violations.length === 0 && (
          <PolicyEmptyState data={data} engine={engineFilter} filtered={filtered} namespace={namespace} notes={notes} onRetry={() => void refetch()} onClearFilters={clearFilters} />
        )}

        {!isLoading && !isError && violations.length > 0 && (
          <DataTable<PolicyViolation>
            columns={violationColumns}
            data={violations}
            filterKey={`${engineFilter}\n${severityFilter}`}
            rowKey={(v) => `${v.engine}-${v.policy}-${v.rule ?? ""}-${v.resourceKind}/${v.resourceNamespace ?? ""}/${v.resourceName}`}
            emptyMessage={t("policy.noViolationsMatchThe")}
            filterPlaceholder={t("search.violations")}
            renderExpandedRow={(v) => (
              <div className="px-6 py-4">
                <p className="text-xs text-content leading-relaxed whitespace-pre-wrap">{v.message}</p>
                {v.category && (
                  <p className="mt-2 text-xs text-content-tertiary">
                    {t("policy.category")} <span className="text-content-secondary font-medium">{v.category}</span>
                  </p>
                )}
              </div>
            )}
          />
        )}
      </div>
    </div>
  );
}

export default PolicyDashboardPage;
