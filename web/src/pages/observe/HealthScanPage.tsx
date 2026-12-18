// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Security › Checks: best-practice checks of the cluster or one namespace
 * (probes, limits, security settings, unused objects) from the server's
 * health scan.
 *
 * The page leads with how many critical findings and warnings there are,
 * then lists the findings one row per rule, worst first. A row opens to the
 * objects the rule flagged, each linked to its page, and says once what to do.
 */
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Info,
  Loader2,
  Scan,
  ShieldAlert,
  Wrench,
  XCircle,
} from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import { Link } from "react-router";

import { CardSkeleton } from "@/components/shared/EmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Select } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { SearchInput } from "@/components/ui/SearchInput";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import { useNamespaces } from "@/hooks/kube-query/resource-hooks";
import type { CategorySummary, ScanResult } from "@/hooks/observability/useHealthScan";
import { useHealthScan, useRescan, useTriggerHealthScan } from "@/hooks/observability/useHealthScan";
import { useOnChange } from "@/hooks/useOnChange";
import { hasMessage, t, useT } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { ApiError } from "@/lib/api";
import { healthCategoryLabel } from "@/lib/health-grade";
import { filterFindings, groupByRule, type RuleGroup, type RuleObject, type Severity } from "@/lib/health-scan-groups";
import { joinWords } from "@/lib/kinds-text";
import { plainError } from "@/lib/plain-error";
import { cn, formatClockTime } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** An expanded rule lists this many objects until "Show all" is pressed. */
const SHOWN_OBJECTS = 50;

/** The resourceCounts keys the scanner sends, in the order they're listed, with their kinds. */
const COUNTED_KINDS: ReadonlyArray<readonly [string, string]> = [
  ["pods", "Pod"],
  ["deployments", "Deployment"],
  ["statefulsets", "StatefulSet"],
  ["daemonsets", "DaemonSet"],
  ["jobs", "Job"],
  ["services", "Service"],
  ["pvcs", "PersistentVolumeClaim"],
  ["pvs", "PersistentVolume"],
  ["nodes", "Node"],
  ["pdbs", "PodDisruptionBudget"],
  ["configmaps", "ConfigMap"],
  ["secrets", "Secret"],
];
/** Read to check Services, one per Service; listing them too says nothing new. */
const UNLISTED_COUNTS = new Set(["endpoints"]);

/** "3 ConfigMaps", or "3 objects" for a kind without a translation. */
function kindCount(kind: string | undefined, count: number): string {
  const key = `healthScan.kinds.${kind}`;
  return kind && hasMessage(`${key}_other`) ? t(key, { count }) : t("healthScan.nObjects", { count });
}

/** The page's title for a rule, or the server's first message for a rule the UI doesn't know. */
function ruleTitle(rule: string, firstMessage = ""): string {
  const key = `healthScan.rules.${rule}`;
  return hasMessage(key) ? t(key) : firstMessage || rule;
}

/** Rules whose remediation is "Advice: kubectl command for the object". */
const COMMAND_REMEDIES = new Set(["POD-001", "POD-003", "POD-004", "NOD-001"]);

/**
 * What to do about a rule, in the UI language. The server sends English,
 * which stays for rules this build doesn't know. A kubectl command after
 * the advice is kept as the server wrote it.
 */
function remediationText(group: RuleGroup): string | undefined {
  const text = group.remediation;
  const key = `healthScan.remedy.${group.rule}`;
  if (!text || !hasMessage(key)) return text;
  const at = text.indexOf(": ");
  return COMMAND_REMEDIES.has(group.rule) && at > 0 ? `${t(key)} ${text.slice(at + 2)}` : t(key);
}

function verdictText(summary: ScanResult["summary"] | undefined): string {
  const critical = summary?.critical ?? 0;
  const warnings = summary?.warning ?? 0;
  if (critical > 0 && warnings > 0) {
    return t("healthScan.verdict.both", {
      critical: t("healthScan.verdict.critical", { count: critical }),
      warnings: t("healthScan.verdict.warnings", { count: warnings }),
    });
  }
  if (critical > 0) return t("healthScan.verdict.critical", { count: critical });
  if (warnings > 0) return t("healthScan.verdict.warnings", { count: warnings });
  return t("healthScan.verdict.none");
}

/** "Checked 19 pods, 12 Deployments … across the cluster at 07:13." */
function checkedText(result: ScanResult, locale: string, hour12: boolean): string {
  const counts = result.resourceCounts ?? {};
  const known = new Set(COUNTED_KINDS.map(([k]) => k));
  const parts = [
    ...COUNTED_KINDS.filter(([k]) => (counts[k] ?? 0) > 0).map(([k, kind]) => kindCount(kind, counts[k]!)),
    ...Object.entries(counts).filter(([k, n]) => !known.has(k) && !UNLISTED_COUNTS.has(k) && n > 0).map(([k, n]) => `${n.toLocaleString(locale)} ${k}`),
  ];
  const scanned = new Date(result.scannedAt);
  const time = Number.isNaN(scanned.getTime()) ? "" : formatClockTime(scanned, hour12);
  const objects = parts.length > 0 ? joinWords(parts) : t("healthScan.nObjects", { count: 0 });

  // The scope: the namespaces read one by one (asked for, or all the user may read), or the cluster.
  const scope = result.scope ?? "cluster";
  const listed = result.namespaces?.length
    ? result.namespaces
    : scope.startsWith("namespace:") || scope.startsWith("namespaces:")
      ? scope.slice(scope.indexOf(":") + 1).split(",").filter(Boolean)
      : [];
  if (listed.length === 1) return t("healthScan.checked.namespace", { objects, namespace: listed[0], time });
  if (listed.length > 1) {
    const namespaces = listed.length <= 3 ? joinWords(listed) : t("healthScan.nNamespaces", { count: listed.length });
    return t("healthScan.checked.namespaces", { objects, namespaces, time });
  }
  return t("healthScan.checked.cluster", { objects, time });
}

const SEVERITY_LOOK: Record<Severity, { icon: typeof XCircle; color: string; label: () => string }> = {
  critical: { icon: XCircle, color: "text-status-error", label: () => t("healthScan.critical") },
  warning: { icon: AlertTriangle, color: "text-status-warning", label: () => t("common.warning") },
  info: { icon: Info, color: "text-content-tertiary", label: () => t("healthScan.info") },
};

function SeverityIcon({ severity, className }: { severity: string; className?: string }) {
  const look = SEVERITY_LOOK[severity as Severity] ?? SEVERITY_LOOK.info;
  return <look.icon className={cn("size-4 shrink-0", look.color, className)} aria-label={look.label()} role="img" />;
}

/** A category's counts by severity. Pressing it filters the findings to that category. */
const CategoryCard = memo(function CategoryCard({ name, summary, selected, onSelect }: {
  name: string;
  summary: CategorySummary;
  selected: boolean;
  onSelect: (name: string) => void;
}) {
  const counts = (["critical", "warning", "info"] as const).filter((s) => (summary[s] ?? 0) > 0);
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect(name)}
      className={cn(
        "flex min-w-[10rem] shrink-0 flex-col justify-start rounded-lg border bg-surface px-3 py-2.5 text-left transition-colors hover:border-accent sm:min-w-0",
        selected ? "border-accent ring-1 ring-accent/40" : "border-border",
      )}
    >
      <span className="block text-[0.8125rem] font-medium text-content">{healthCategoryLabel(name)}</span>
      <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 whitespace-nowrap text-xs tabular-nums">
        {counts.map((s) => {
          const look = SEVERITY_LOOK[s];
          return (
            <span key={s} className={cn("inline-flex items-center gap-1", s === "info" ? "text-content-secondary" : look.color)}>
              <look.icon className="size-3.5" aria-hidden />
              {t(`healthScan.count.${s}`, { count: summary[s] })}
            </span>
          );
        })}
      </span>
    </button>
  );
});

/** An object a rule flagged: a link to its page when the kind is known, its name otherwise. */
function ObjectName({ object, showNamespace, className }: { object: RuleObject; showNamespace: boolean; className?: string }) {
  const r = object.resource;
  const href = r.name ? hrefFor({ kind: r.kind, namespace: r.namespace, name: r.name }) : undefined;
  const name = r.name || t("healthScan.unknown");
  // A long name is cut short before its namespace is.
  return (
    <span className={cn("flex min-w-0 items-baseline gap-2", className)} title={[r.kind, r.namespace, r.name].filter(Boolean).join(" / ")}>
      {href ? (
        <Link to={href} className="-my-1 min-w-0 shrink-[4] truncate py-1 font-mono text-xs text-content-link hover:underline">{name}</Link>
      ) : (
        <span className="min-w-0 shrink-[4] truncate font-mono text-xs text-content">{name}</span>
      )}
      {showNamespace && r.namespace && <span className="min-w-0 truncate text-xs text-content-tertiary">{r.namespace}</span>}
    </span>
  );
}

function Messages({ object }: { object: RuleObject }) {
  return (
    <span className="min-w-0 flex-1 space-y-0.5 text-xs text-content-secondary">
      {object.messages.map((m, i) => <span key={i} className="block break-words">{m}</span>)}
      {object.remediation && <span className="block wrap-anywhere font-mono text-content-tertiary">{object.remediation}</span>}
    </span>
  );
}

/** Critical rules start open; the rest show their count until opened, or a search opens them. */
const startsOpen = (g: RuleGroup, searching: boolean) => g.severity === "critical" || searching;

const RuleRow = memo(function RuleRow({ group, open, showAll, showNamespace, onToggle, onShowAll }: {
  group: RuleGroup;
  open: boolean;
  showAll: boolean;
  showNamespace: boolean;
  onToggle: (rule: string) => void;
  onShowAll: (rule: string) => void;
}) {
  const single = group.objects.length === 1 ? group.objects[0] : undefined;
  const title = ruleTitle(group.rule, group.firstMessage);
  const category = healthCategoryLabel(group.category);
  const bodyId = `checks-rule-${group.rule}`;
  const kind = group.kinds.length === 1 ? group.kinds[0] : undefined;
  const shown = open ? (showAll ? group.objects : group.objects.slice(0, SHOWN_OBJECTS)) : [];
  const Chevron = open ? ChevronDown : ChevronRight;

  return (
    <li data-rule={group.rule} className="border-b border-border/70 last:border-b-0">
      <div className="flex flex-wrap items-start pr-4 hover:bg-surface-hover sm:flex-nowrap sm:items-center sm:gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => onToggle(group.rule)}
          className="flex min-w-0 flex-1 items-start gap-2 py-2.5 pl-3 text-left sm:items-center"
        >
          <Chevron className="mt-0.5 size-4 shrink-0 text-content-tertiary sm:mt-0" aria-hidden />
          <SeverityIcon severity={group.severity} className="mt-0.5 sm:mt-0" />
          <span className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-3">
            <span className="block font-mono text-xs text-content-tertiary sm:w-16 sm:shrink-0">
              {group.rule}
              <span className="font-sans sm:hidden"> · {category}</span>
            </span>
            <span className="block text-[0.8125rem] font-medium text-content sm:min-w-0 sm:flex-1 sm:truncate" title={title}>{title}</span>
            <span className="hidden w-28 shrink-0 text-xs text-content-tertiary xl:block">{category}</span>
          </span>
          {!single && (
            // 4 px more than the button's gap: 12 px after the title, as the one object outside the button sits.
            <span className="shrink-0 text-right text-xs tabular-nums text-content-secondary sm:ml-1 sm:w-48 lg:w-60 xl:w-96">{kindCount(kind, group.objects.length)}</span>
          )}
        </button>
        {/* The one object, in the count's place; on a phone on its own line under the title. */}
        {single && (
          <ObjectName
            object={single}
            showNamespace={showNamespace}
            className="-mt-1.5 basis-full pb-2.5 pl-[3.75rem] sm:mt-0 sm:w-48 sm:basis-auto sm:shrink-0 sm:justify-end sm:py-2.5 sm:pl-0 lg:w-60 xl:w-96"
          />
        )}
      </div>

      {open && (
        <div id={bodyId} className="space-y-2 pb-3 pl-[3.75rem] pr-4">
          {single && <Messages object={single} />}
          {/* Said once, above the objects, so it isn't 50 rows down. */}
          {group.remediation && (
            <p className="flex items-start gap-1.5 text-xs text-content-secondary">
              <Wrench className="mt-px size-3.5 shrink-0 text-content-tertiary" aria-hidden />
              <span><span className="sr-only">{t("healthScan.remediation")} </span>{remediationText(group)}</span>
            </p>
          )}
          {!single && (
            <ul className="divide-y divide-border/50" aria-label={t("healthScan.objectsOf", { rule: group.rule })}>
              {shown.map((o) => (
                <li key={o.key} className="flex flex-col gap-0.5 py-1.5 sm:flex-row sm:items-baseline sm:gap-4">
                  <span className="flex min-w-0 items-baseline gap-1.5 sm:w-80 sm:shrink-0">
                    {group.mixedSeverity && <SeverityIcon severity={o.severity} className="size-3.5 self-center" />}
                    <ObjectName object={o} showNamespace={showNamespace} />
                  </span>
                  <Messages object={o} />
                </li>
              ))}
            </ul>
          )}
          {!showAll && group.objects.length > shown.length && (
            <button type="button" onClick={() => onShowAll(group.rule)} className="text-xs text-content-link hover:underline">
              {t("healthScan.showAll", { total: group.objects.length })}
            </button>
          )}
        </div>
      )}
    </li>
  );
});

function ScanResults({ result }: { result: ScanResult }) {
  const [severityFilter, setSeverityFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [query, setQuery] = useState("");
  // Rules opened or closed by hand; the rest follow the default (info closed).
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});

  const categories = useMemo(() => Object.keys(result.categorySummaries ?? {}).sort(), [result.categorySummaries]);
  const groups = useMemo(
    () => groupByRule(filterFindings(result.findings ?? [], { severity: severityFilter, category: categoryFilter, query, titleOf: (rule) => ruleTitle(rule) })),
    [result.findings, severityFilter, categoryFilter, query],
  );
  const findingCount = useMemo(() => groups.reduce((n, g) => n + g.findings, 0), [groups]);
  // A scan of one namespace doesn't need it repeated on every object.
  const showNamespace = (result.namespaces?.length ?? 0) !== 1 && !(result.scope ?? "").startsWith("namespace:");

  const searching = query.trim() !== "";
  const isOpen = (g: RuleGroup) => toggled[g.rule] ?? startsOpen(g, searching);
  const onToggle = useCallback((rule: string) => {
    setToggled((prev) => {
      const group = groups.find((g) => g.rule === rule);
      const current = prev[rule] ?? (group ? startsOpen(group, searching) : false);
      return { ...prev, [rule]: !current };
    });
  }, [groups, searching]);
  const onShowAll = useCallback((rule: string) => setShowAll((prev) => ({ ...prev, [rule]: true })), []);
  const onSelectCategory = useCallback((name: string) => setCategoryFilter((c) => (c === name ? "all" : name)), []);

  const total = result.findings?.length ?? 0;

  return (
    <div className="space-y-3">
      {categories.length > 0 && (
        // A row that scrolls sideways on a phone, so the findings stay near the top.
        <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 sm:mx-0 sm:grid sm:grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] sm:overflow-visible sm:px-0 sm:pb-0">
          {categories.map((cat) => {
            const summary = result.categorySummaries[cat];
            return summary ? <CategoryCard key={cat} name={cat} summary={summary} selected={categoryFilter === cat} onSelect={onSelectCategory} /> : null;
          })}
        </div>
      )}

      <section aria-labelledby="checks-findings" className="rounded-lg border border-border bg-surface">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
          <h2 id="checks-findings" className="mr-auto flex items-baseline gap-2 text-[0.8125rem] font-semibold text-content">
            {t("healthScan.byRule")}
            {total > 0 && (
              <span className="font-normal text-content-tertiary">
                {t("healthScan.nRules", { count: groups.length })} · {t("healthScan.n.finding", { count: findingCount })}
              </span>
            )}
          </h2>
          {total > 0 && (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <SearchInput
                value={query}
                onChange={setQuery}
                placeholder={t("healthScan.filterPlaceholder")}
                shortPlaceholder={t("common.filterPlaceholder")}
                aria-label={t("healthScan.filterFindings")}
                wrapperClassName="w-full sm:w-80"
              />
              <Select
                value={severityFilter}
                onChange={setSeverityFilter}
                aria-label={t("healthScan.filterBySeverity")}
                wrapperClassName="flex-1 sm:flex-none"
                options={[
                  { value: "all", label: t("healthScan.allSeverities") },
                  { value: "critical", label: t("healthScan.critical") },
                  { value: "warning", label: t("common.warning") },
                  { value: "info", label: t("healthScan.info") },
                ]}
              />
              <Select
                value={categoryFilter}
                onChange={setCategoryFilter}
                aria-label={t("healthScan.filterByCategory")}
                wrapperClassName="flex-1 sm:flex-none"
                options={[
                  { value: "all", label: t("healthScan.allCategories") },
                  ...categories.map((c) => ({ value: c, label: healthCategoryLabel(c) })),
                ]}
              />
            </div>
          )}
        </div>

        {groups.length === 0 ? (
          <div className="flex items-center gap-3 px-4 py-8">
            <CheckCircle2 className="size-5 text-status-success" aria-hidden />
            <p className="text-sm text-content-secondary">{total === 0 ? t("healthScan.noFindings") : t("healthScan.noFindingsMatchThe")}</p>
          </div>
        ) : (
          <ul aria-label={t("healthScan.healthScanFindings")}>
            {groups.map((g) => (
              <RuleRow
                key={g.rule}
                group={g}
                open={isOpen(g)}
                showAll={showAll[g.rule] ?? false}
                showNamespace={showNamespace}
                onToggle={onToggle}
                onShowAll={onShowAll}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export default function HealthScanPage() {
  const isHub = useIsInsideHub();
  const { locale } = useT();
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const ns = currentNamespace === "all" ? undefined : currentNamespace;

  const { data: scanResult, refetch, isFetching, isError: scanError, error: scanErrorObj } = useHealthScan(ns);
  const rescan = useRescan(ns);
  const triggerMutation = useTriggerHealthScan();
  // Which scan the page shows: the full one, or the last security-only one,
  // which is of the namespace ("" for all) it was asked for. An answer for
  // a namespace picked before this one isn't shown under it.
  const [securityOf, setSecurityOf] = useState<string | null>(null);
  useOnChange(ns, () => setSecurityOf(null));
  const view: "full" | "security" = securityOf !== null && securityOf === (ns ?? "") ? "security" : "full";

  const handleScan = useCallback(() => {
    setSecurityOf(null);
    triggerMutation.reset();
    // A failure lands in the query: QueryError with no scan to show, or a
    // line above the scan the page still has (rescanFailed).
    rescan().catch(() => {});
  }, [rescan, triggerMutation]);

  // The full scan stays on screen until the security-only one is in, and
  // when it fails, which the page then says.
  const handleScopedScan = useCallback(
    (categories: string[]) => {
      triggerMutation.mutate({
        namespaces: ns ? [ns] : [],
        categories,
      }, { onSuccess: (_data, asked) => setSecurityOf(asked.namespaces?.[0] ?? "") });
    },
    [ns, triggerMutation],
  );
  // Of the namespace picked now: another one's failure isn't this one's.
  const scopedFailed = triggerMutation.isError && triggerMutation.variables?.namespaces?.[0] === ns;

  const result = view === "security" ? triggerMutation.data : scanResult;
  // Scan again failed with a scan on screen: that one stays, and the page says so.
  const rescanFailed = view === "full" && scanError && !!scanResult;
  // A security-only scan still running for a namespace picked before doesn't hold this one's buttons.
  const scopedPending = triggerMutation.isPending && triggerMutation.variables?.namespaces?.[0] === ns;
  const loading = isFetching || scopedPending;
  // The scan reads pods everywhere it looks; a user who can't is asked for a namespace.
  const forbidden = scanErrorObj instanceof ApiError && (scanErrorObj.errorCode === "scan_forbidden" || scanErrorObj.status === 403);
  const { data: namespaces } = useNamespaces({ enabled: forbidden });
  const critical = result?.summary?.critical ?? 0;
  const warnings = result?.summary?.warning ?? 0;

  return (
    <div className="space-y-3">
      {!isHub && (
        <div>
          <h1 className="text-xl font-semibold text-content">{t("healthScan.title")}</h1>
          <p className="mt-1 text-sm text-content-tertiary">{t("healthScan.subtitle")}</p>
        </div>
      )}

      <header className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="w-full min-w-0 space-y-0.5 sm:w-auto sm:flex-1">
          {result && (
            <>
              <p role="status" className={cn("text-sm font-medium", critical > 0 ? "text-status-error" : warnings > 0 ? "text-status-warning" : "text-content")}>
                {verdictText(result.summary)}
              </p>
              <p className="text-xs text-content-tertiary">
                {view === "security" && `${t("healthScan.securityView")} `}
                {checkedText(result, locale, hour12)}
              </p>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            onClick={() => handleScopedScan(["security"])}
            disabled={loading}
            className="inline-flex items-center gap-2"
          >
            <ShieldAlert className="size-4" aria-hidden />
            {t("healthScan.securityOnly")}
          </Button>
          <Button
            onClick={handleScan}
            disabled={loading}
            variant="primary"
            className="inline-flex items-center gap-2"
          >
            {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Scan className="size-4" aria-hidden />}
            {loading ? t("healthScan.scanning") : view === "security" ? t("healthScan.runFullScan") : t("healthScan.scanAgain")}
          </Button>
        </div>
      </header>

      {rescanFailed && (
        <InlineError
          message={t("healthScan.failedToLoadHealth")}
          detail={plainError(scanErrorObj).cause}
          onRetry={handleScan}
        />
      )}

      {scopedFailed && (
        <InlineError
          message={t("healthScan.securityScanFailed")}
          detail={plainError(triggerMutation.error).cause}
          onRetry={() => handleScopedScan(["security"])}
        />
      )}

      {forbidden && !result && !loading && (
        <div className="kg-card space-y-3 p-6">
          <p className="text-sm font-medium text-content">{t("healthScan.forbiddenTitle")}</p>
          <p className="text-sm text-content-secondary">{scanErrorObj.message}</p>
          {/* Without the namespaces to list, the top bar's picker takes a name typed in. */}
          <div className="flex flex-wrap items-center gap-2 text-sm text-content-secondary">
            {(namespaces?.length ?? 0) > 0 && (
              <label className="flex flex-wrap items-center gap-2">
                {t("healthScan.pickNamespace")}
                <Select
                  className="h-8 py-0"
                  value={ns ?? ""}
                  onChange={(v) => setCurrentNamespace(v || "all")}
                  options={[
                    { value: "", label: t("healthScan.chooseNamespace") },
                    ...namespaces!.map((n) => ({ value: n.metadata.name, label: n.metadata.name })),
                  ]}
                />
              </label>
            )}
            <Button size="sm" variant={(namespaces?.length ?? 0) > 0 ? "ghost" : "default"} onClick={() => window.dispatchEvent(new CustomEvent("kubeglass:open-namespace-picker"))}>
              {(namespaces?.length ?? 0) > 0 ? t("healthScan.typeNamespace") : t("healthScan.chooseNamespace")}
            </Button>
          </div>
        </div>
      )}

      {result && ((result.skippedNamespaces?.length ?? 0) > 0 || (result.unavailable?.length ?? 0) > 0) && (
        <p className="text-xs text-content-tertiary">
          {(result.skippedNamespaces?.length ?? 0) > 0 && t("healthScan.skipped", { namespaces: result.skippedNamespaces!.join(", ") })}
          {" "}
          {(result.unavailable?.length ?? 0) > 0 && t("healthScan.unavailable", { kinds: [...new Set(result.unavailable!.map((u) => (u.namespace ? `${u.resource} (${u.namespace})` : u.resource)))].join(", ") })}
        </p>
      )}

      {loading && !result && <CardSkeleton lines={6} />}

      {scanError && !forbidden && !result && (
        <QueryError error={scanErrorObj} headings={{ failed: t("healthScan.failedToLoadHealth") }} onRetry={() => void refetch()} />
      )}

      {/* Keyed by view: the security-only scan has its own categories, so the filters start over. */}
      {result && <ScanResults key={view} result={result} />}
    </div>
  );
}
