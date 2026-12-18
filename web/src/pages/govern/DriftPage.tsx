// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Clusters › Drift policies: saved checks that compare target clusters with
 * a reference cluster's inventory (Kubernetes version, operators, Helm
 * releases, CRDs, GitOps sync, add-ons; internal/drift), on a schedule or
 * when run, and the results they kept. ?view= switches between the policies
 * and the results. Comparing objects field by field, once, is Compare's.
 */
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Clock,
  GitCompare,
  Info,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type React from "react";
import { memo, useCallback, useMemo, useState } from "react";
import { Link } from "react-router";

import { helmReleaseHref } from "@/components/applications/AppSource";
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { DataFreshness } from "@/components/shared/DataFreshness";
import { PageWireframe } from "@/components/shared/PageWireframe";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Checkbox, Select, Tooltip, ViewSwitch } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { InlineError } from "@/components/ui/InlineError";
import { useContexts } from "@/hooks/kube-query/resource-hooks";
import {
  useAdHocDriftScan,
  useCreateDriftPolicy,
  useDeleteDriftPolicy,
  useDriftPolicies,
  useDriftResults,
  useRunDriftPolicy,
} from "@/hooks/operations/useDrift";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { KubeContext } from "@/types/cluster";
import type {
  DriftFinding,
  DriftPolicy,
  DriftPolicyInput,
  DriftScanResult,
} from "@/types/inventory";

/** Five cron fields, or a descriptor robfig/cron takes, as the server does (internal/drift). */
const SCHEDULE_SHAPE = String.raw`(?:\S+\s+){4}\S+|@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)`;
const scheduleShaped = new RegExp(String.raw`^\s*(?:${SCHEDULE_SHAPE})\s*$`);

const severityConfig = {
  critical: { icon: AlertCircle, color: "text-status-error", bg: "bg-status-error-muted" },
  warning: { icon: AlertTriangle, color: "text-status-warning", bg: "bg-status-warning-muted" },
  info: { icon: Info, color: "text-accent", bg: "bg-accent-muted" },
} as const;

function SeverityBadge({ severity, count }: { severity: keyof typeof severityConfig; count: number }) {
  if (count === 0) return null;
  const cfg = severityConfig[severity];
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", cfg.bg, cfg.color)}>
      <cfg.icon className="h-3 w-3" />
      {count}
    </span>
  );
}

function CreatePolicyDialog({
  onClose,
  contexts,
}: {
  onClose: () => void;
  contexts: string[];
}) {
  const createPolicy = useCreateDriftPolicy();
  const [name, setName] = useState("");
  const [reference, setReference] = useState(contexts[0] ?? "");
  const [targets, setTargets] = useState<string[]>([]);
  const [schedule, setSchedule] = useState("");

  const handleSubmit = (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const input: DriftPolicyInput = {
      name,
      referenceCluster: reference,
      targetClusters: targets,
      resourceSelectors: [],
      schedule: schedule || undefined,
      enabled: true,
    };
    createPolicy.mutate(input, { onSuccess: () => onClose() });
  };

  return (
    <Dialog open onClose={onClose} title={t("drift.createDriftPolicy")} size="lg">

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-content-secondary">{t("drift.policyName")}</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="kg-input text-sm"
              placeholder={t("drift.policyNameExample")}
            />
          </label>

          <div className="flex flex-col gap-1">
            <span id="drift-policy-reference-label" className="text-xs text-content-secondary">{t("drift.referenceCluster")}</span>
            <Select
              value={reference}
              onChange={(v) => {
                // A target that becomes the reference is hidden below; it leaves the targets too.
                setReference(v);
                setTargets((prev) => prev.filter((c) => c !== v));
              }}
              aria-labelledby="drift-policy-reference-label"
              options={contexts.map((c) => ({ value: c, label: c }))}
            />
          </div>

          <fieldset className="flex min-w-0 flex-col gap-1">
            <legend className="mb-1 text-xs text-content-secondary">{t("drift.targetClusters")}</legend>
            <div className="flex flex-wrap gap-2 rounded-lg border border-border bg-surface-inset p-2">
              {contexts
                .filter((c) => c !== reference)
                .map((c) => (
                  <Checkbox
                    key={c}
                    checked={targets.includes(c)}
                    onChange={(checked) =>
                      setTargets((prev) =>
                        checked ? [...prev, c] : prev.filter((item) => item !== c)
                      )
                    }
                    label={c}
                    wrapperClassName="text-xs text-content-secondary"
                  />
                ))}
            </div>
          </fieldset>

          <label className="flex flex-col gap-1">
            <span className="text-xs text-content-secondary">{t("drift.scheduleCronOptional")}</span>
            <input
              value={schedule}
              onChange={(e) => setSchedule(e.target.value)}
              className="kg-input text-sm"
              placeholder={t("drift.scheduleExample", { schedule: "*/30 * * * *" })}
              pattern={`^(?:${SCHEDULE_SHAPE})$`}
              title={t("drift.fiveFieldCronExpression")}
            />
            {schedule && !scheduleShaped.test(schedule) && (
              <span className="text-xs text-status-warning">{t("drift.expectedFormatMinuteHour")}</span>
            )}
          </label>

          {createPolicy.error && (
            <InlineError compact message={t("drift.couldNotCreatePolicy")} detail={createPolicy.error.message} />
          )}

          <Dialog.Footer>
            <Button
              type="button"
              onClick={onClose}
              variant="ghost"
              size="md"
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={!name || !reference || targets.length === 0 || createPolicy.isPending}
              variant="primary"
              size="md"
            >
              {createPolicy.isPending ? t("drift.creating") : t("drift.createPolicy")}
            </Button>
          </Dialog.Footer>
        </form>
    </Dialog>
  );
}

const PolicyRow = memo(function PolicyRow({
  policy,
  onRun,
  onDelete,
  isRunning,
  isDeleting,
}: {
  policy: DriftPolicy;
  onRun: () => void;
  onDelete: () => void;
  isRunning: boolean;
  isDeleting: boolean;
}) {
  return (
    <div className="flex items-center gap-4 kg-card-flat px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <GitCompare className="h-4 w-4 text-content-tertiary" aria-hidden="true" />
          <span className="font-medium text-content">{policy.name}</span>
          <span className={cn(
            "rounded-full px-2 py-0.5 text-xs font-medium",
            policy.enabled ? "bg-status-success-muted text-status-success" : "bg-surface-inset text-content-tertiary"
          )}>
            {policy.enabled ? t("drift.enabled") : t("drift.disabled")}
          </span>
        </div>
        <div className="mt-0.5 text-xs text-content-tertiary">
          {policy.referenceCluster} → {policy.targetClusters.join(", ")}
          {policy.schedule && (
            <span className="ml-2 inline-flex items-center gap-1 font-mono">
              <Clock className="size-3" role="img" aria-label={t("drift.schedule")} />
              {policy.schedule}
            </span>
          )}
        </div>
        {policy.scheduleError && (
          <InlineError
            compact
            tone="warning"
            className="mt-2"
            message={t("drift.scheduleNeverRuns", { reason: policy.scheduleError })}
            detail={t("drift.scheduleNeverRunsFix")}
          />
        )}
      </div>

      <div className="flex items-center gap-1">
        <Tooltip content={t("drift.runScanTip")}>
          <button
          onClick={onRun}
          disabled={isRunning}
          className="rounded-md p-1.5 text-content-tertiary hover:bg-surface-inset hover:text-content disabled:opacity-50"
          aria-label={t("drift.runDriftScanFor", { name: policy.name })}
        >
          {isRunning ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
        </button>
        </Tooltip>
        <Tooltip content={t("drift.deletePolicyTip")}>
        <button
          onClick={onDelete}
          disabled={isDeleting}
          className="rounded-md p-1.5 text-content-tertiary hover:bg-status-error-muted hover:text-status-error disabled:opacity-50"
          aria-label={t("drift.deletePolicy", { name: policy.name })}
        >
          {isDeleting ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
        </button>
        </Tooltip>
      </div>
    </div>
  );
});

export const ResultRow = memo(function ResultRow({
  result,
  isExpanded,
  onToggle,
}: {
  result: DriftScanResult;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const is12h = useAppStore((s) => s.timeFormat === "12h");
  return (
    <div>
      <button
        onClick={onToggle}
        className={cn(
          "flex w-full flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border px-4 py-3 text-left transition-colors",
          isExpanded
            ? "border-accent/30 bg-accent-muted"
            : "border-border bg-surface hover:bg-surface-inset"
        )}
        aria-expanded={isExpanded}
      >
        {isExpanded ? (
          <ChevronDown className="h-4 w-4 shrink-0 text-content-tertiary" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 text-content-tertiary" aria-hidden="true" />
        )}

        <Clock className="h-4 w-4 shrink-0 text-content-tertiary" aria-hidden="true" />
        <span className="text-sm text-content-secondary">
          {formatDateTime(result.timestamp, { seconds: true, hour12: is12h })}
        </span>

        {/* On a phone the clusters go on a line of their own, under the time. */}
        <span className="order-last basis-full pl-16 text-xs text-content-tertiary sm:order-none sm:basis-auto sm:pl-0">
          {result.referenceCluster} → {result.targetClusters.join(", ")}
        </span>

        <div className="ml-auto flex items-center gap-2">
          {/* Targets with no findings because they weren't scanned, not because they match. */}
          {(result.unscanned?.length ?? 0) > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-warning-muted px-2 py-0.5 text-xs font-medium text-status-warning">
              <CircleSlash className="h-3 w-3" aria-hidden="true" />
              {t("drift.notScannedBadge", { count: result.unscanned?.length ?? 0 })}
            </span>
          )}
          <SeverityBadge severity="critical" count={result.summary?.critical ?? 0} />
          <SeverityBadge severity="warning" count={result.summary?.warning ?? 0} />
          <SeverityBadge severity="info" count={result.summary?.info ?? 0} />
        </div>
      </button>

      {isExpanded && (
        <div className="mt-1 rounded-lg border border-border bg-surface-inset p-4">
          <div className="mb-2 text-xs text-content-tertiary">
            {t("drift.findingsAcross", { findings: t("drift.n.finding", { count: (result.findings ?? []).length }), resources: t("drift.n.resource", { count: result.summary?.totalResources ?? 0 }) })}
          </div>
          {result.unscanned && result.unscanned.length > 0 && (
            <div className="mb-3 text-xs text-content" role="note">
              <p className="font-medium">{t("drift.notScanned", { count: result.unscanned.length })}</p>
              <ul className="mt-1 list-disc pl-5">
                {result.unscanned.map((u) => <li key={u.cluster}><span className="font-medium">{u.cluster}</span>: {u.reason}</li>)}
              </ul>
            </div>
          )}
          <div className="flex flex-col gap-2">
            {(result.findings ?? []).map((f) => (
              <FindingCard key={`${f.resource}-${f.name}-${f.targetCluster}`} finding={f} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
});

/** The words for what a finding is about: the detectors send ids of their own (internal/drift/detector.go). */
function resourceText(resource: string): string {
  switch (resource) {
    case "helm-release": return t("drift.resource.helmRelease");
    case "gitops-app": return t("drift.resource.gitopsApp");
    case "kubernetes-version": return t("drift.resource.kubernetesVersion");
    case "addon": return t("drift.resource.addon");
    case "operators.coreos.com/v1alpha1/clusterserviceversions": return t("drift.resource.operator");
    case "apiextensions.k8s.io/v1/customresourcedefinitions": return t("drift.resource.crd");
    default: return resource;
  }
}

/** How a field differs on the target: added, removed or changed. */
function changeText(type: string): string {
  switch (type) {
    case "added": return t("drift.change.added");
    case "removed": return t("drift.change.removed");
    case "changed": return t("drift.change.changed");
    default: return type;
  }
}

/**
 * Where a finding's object opens: a Helm release or a GitOps application,
 * on the cluster that has it (the reference one when the target lacks it),
 * through ?ctx=, which switches the tab there. Operators, CRDs, add-ons and
 * the Kubernetes version have no page of their own to open.
 */
function findingLink(finding: DriftFinding): { href: string; cluster: string } | undefined {
  const missing = (finding.differences ?? []).some((d) => d.path === "presence" && d.type === "removed");
  const cluster = missing ? finding.sourceCluster : finding.targetCluster;
  const on = (href: string) => ({ href: `${href}&ctx=${encodeURIComponent(cluster)}`, cluster });
  if (finding.resource === "helm-release" && finding.namespace) return on(helmReleaseHref(finding.namespace, finding.name));
  if (finding.resource === "gitops-app") return on(`/apps?tab=gitops&q=${encodeURIComponent(finding.name)}`);
  return undefined;
}

function FindingCard({ finding }: { finding: DriftFinding }) {
  const cfg = severityConfig[finding.severity];
  const link = findingLink(finding);
  return (
    <div className="rounded-md border border-border bg-surface px-3 py-2">
      <div className="flex items-center gap-2">
        <cfg.icon className={cn("h-3.5 w-3.5", cfg.color)} aria-hidden="true" />
        <span className="text-sm font-medium text-content">{finding.name}</span>
        <span className="text-xs text-content-tertiary">{resourceText(finding.resource)}</span>
        {finding.namespace && <span className="text-xs text-content-tertiary">({finding.namespace})</span>}
        {link && (
          <Link to={link.href} className="ml-auto shrink-0 text-xs text-content-link hover:underline">
            {t("drift.openIn", { name: finding.name, cluster: link.cluster })}
          </Link>
        )}
      </div>
      <div className="mt-1 text-xs text-content-tertiary">
        {finding.sourceCluster} → {finding.targetCluster} · {t("drift.n.difference", { count: (finding.differences ?? []).length })}
      </div>
      {(finding.differences ?? []).length > 0 && (
        <div className="mt-2 space-y-1">
          {(finding.differences ?? []).slice(0, 5).map((d) => (
            <div key={d.path} className="flex items-center gap-2 text-xs">
              <span className={cn(
                "rounded px-1 py-0.5",
                d.type === "added" ? "bg-status-success-muted text-status-success" :
                d.type === "removed" ? "bg-status-error-muted text-status-error" :
                "bg-status-warning-muted text-status-warning"
              )}>
                {changeText(d.type)}
              </span>
              <span className="font-mono text-content-secondary">{d.path}</span>
            </div>
          ))}
          {(finding.differences ?? []).length > 5 && (
            <div className="text-xs text-content-tertiary">
              {t("drift.more", { value: (finding.differences ?? []).length - 5 })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Says a scan ran, or that some of its targets weren't scanned. */
function scanToast(result: DriftScanResult | undefined, done: string) {
  const missed = result?.unscanned?.length ?? 0;
  if (missed > 0) kubeToast.warning(t("drift.scanMissed", { count: missed }));
  else kubeToast.success(done);
}

function AdHocScanPanel({ contexts }: { contexts: string[] }) {
  const adHocScan = useAdHocDriftScan();
  const [reference, setReference] = useState(contexts[0] ?? "");
  const [targets, setTargets] = useState<string[]>([]);

  const handleScan = () => {
    if (reference && targets.length > 0) {
      adHocScan.mutate({ referenceCluster: reference, targetClusters: targets }, { onSuccess: (res) => scanToast(res, t("drift.driftScanStarted")) });
    }
  };

  return (
    <section className="kg-card-flat p-3" aria-labelledby="drift-adhoc-title">
      <h2 id="drift-adhoc-title" className="text-sm font-medium text-content">{t("drift.quickScan")}</h2>
      <p className="mb-3 text-xs text-content-tertiary">{t("drift.quickScanHint")}</p>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <Select
          label={t("drift.reference")}
          value={reference}
          onChange={(v) => { setReference(v); setTargets((prev) => prev.filter((c) => c !== v)); }}
          className="h-8 py-0"
          options={contexts.map((c) => ({ value: c, label: c }))}
        />

        <fieldset className="flex min-w-0 flex-col gap-1">
          <legend className="mb-1 text-xs text-content-tertiary">{t("drift.targets")}</legend>
          <div className="flex flex-wrap gap-x-3 gap-y-1.5">
            {contexts.filter((c) => c !== reference).map((c) => (
              <Checkbox
                key={c}
                checked={targets.includes(c)}
                onChange={(checked) =>
                  setTargets((prev) =>
                    checked ? [...prev, c] : prev.filter((item) => item !== c)
                  )
                }
                label={c}
                wrapperClassName="text-xs text-content-secondary"
              />
            ))}
          </div>
        </fieldset>

        <Button
          onClick={handleScan}
          disabled={!reference || targets.length === 0 || adHocScan.isPending}
          variant="primary"
          className="ml-auto"
        >
          {adHocScan.isPending ? t("drift.scanning") : t("drift.runScan")}
        </Button>
      </div>
    </section>
  );
}

const VIEWS = ["policies", "results"] as const;

export default function DriftPage() {
  const { data: policies = [], isLoading: policiesLoading, isError: policiesError, error: policiesErr, refetch: refetchPolicies, dataUpdatedAt: policiesUpdatedAt } = useDriftPolicies();
  const { data: results = [], isLoading: resultsLoading, isError: resultsError, error: resultsErr, refetch: refetchResults, dataUpdatedAt: resultsUpdatedAt } = useDriftResults({ limit: 20 });
  const { data: contextsData } = useContexts();
  const runPolicy = useRunDriftPolicy();
  const deletePolicy = useDeleteDriftPolicy();

  const [showCreate, setShowCreate] = useState(false);
  const [expandedResult, setExpandedResult] = useState<string | null>(null);
  const [view, setView] = useTabSearchParam<(typeof VIEWS)[number]>("view", "policies", VIEWS);

  const contextNames = useMemo(() => {
    if (!contextsData) return [];
    const list = Array.isArray(contextsData) ? contextsData : [];
    return list.map((c: KubeContext) => c.name ?? c);
  }, [contextsData]);

  const handleRefresh = useCallback(() => {
    if (view === "policies") void refetchPolicies();
    else void refetchResults();
  }, [view, refetchPolicies, refetchResults]);

  if (policiesError || resultsError) {
    return (
      <QueryError
        error={policiesErr ?? resultsErr}
        onRetry={handleRefresh}
        headings={{ failed: t("drift.errorLoad") }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3 animate-fade-in">
      <p className="max-w-4xl text-xs text-content-tertiary">{t("drift.intro")}</p>

      {contextNames.length > 1 && <AdHocScanPanel contexts={contextNames} />}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ViewSwitch
          label={t("drift.views")}
          value={view}
          onChange={setView}
          options={[
            { value: "policies", label: t("drift.policiesCount", { count: policies.length }) },
            { value: "results", label: t("drift.resultsCount", { count: results.length }) },
          ]}
        />
        <div className="ml-auto flex items-center gap-2">
          <DataFreshness dataUpdatedAt={view === "policies" ? policiesUpdatedAt : resultsUpdatedAt} />
          <Tooltip content={t("drift.refreshTip")}>
            <Button
              size="sm"
              variant="ghost"
              onClick={handleRefresh}
              aria-label={t("common.refreshData")}
              iconLeft={<RefreshCw className={cn("size-3.5", (policiesLoading || resultsLoading) && "animate-spin")} aria-hidden />}
            />
          </Tooltip>
          <Button onClick={() => setShowCreate(true)} variant="primary" size="sm" iconLeft={<Plus className="size-4" aria-hidden />}>
            {t("drift.newPolicy")}
          </Button>
        </div>
      </div>

      {view === "policies" && (
        <div className="flex flex-col gap-2">
          {policiesLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="kg-card p-4 animate-pulse" style={{ animationDelay: `${i * 80}ms` }}>
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-lg bg-surface-secondary" />
                    <div className="flex-1 space-y-2">
                      <div className="h-4 bg-surface-secondary rounded w-1/3" />
                      <div className="h-3 bg-surface-secondary rounded w-2/3" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : policies.length === 0 ? (
            <PageWireframe
              icon={<GitCompare className="w-7 h-7 text-content-tertiary" />}
              title={t("drift.noDriftPoliciesYet")}
              description={t("drift.createAPolicyTo")}
              action={{ label: t("drift.createPolicy"), onClick: () => setShowCreate(true), variant: "primary" }}
              preset="table"
            />
          ) : (
            policies.map((p) => (
              <PolicyRow
                key={p.id}
                policy={p}
                onRun={() => runPolicy.mutate(p.id, { onSuccess: (res) => scanToast(res, t("drift.driftPolicyScanStarted")) })}
                onDelete={() => {
                  void confirm({
                    title: t("drift.deletePolicy2", { name: p.name }),
                    description: t("drift.thisActionCannotBe"),
                    confirmLabel: t("common.delete"),
                    variant: "danger",
                  }).then((confirmed) => {
                    if (confirmed) {
                      deletePolicy.mutate(p.id, { onSuccess: () => kubeToast.success(t("drift.driftPolicyDeleted")) });
                    }
                  });
                }}
                isRunning={runPolicy.isPending && runPolicy.variables === p.id}
                isDeleting={deletePolicy.isPending && deletePolicy.variables === p.id}
              />
            ))
          )}
        </div>
      )}

      {view === "results" && (
        <div className="flex flex-col gap-2">
          {resultsLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="kg-card p-4 animate-pulse" style={{ animationDelay: `${i * 80}ms` }}>
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-lg bg-surface-secondary" />
                    <div className="flex-1 space-y-2">
                      <div className="h-4 bg-surface-secondary rounded w-1/4" />
                      <div className="h-3 bg-surface-secondary rounded w-1/2" />
                    </div>
                    <div className="w-16 h-5 rounded bg-surface-secondary" />
                  </div>
                </div>
              ))}
            </div>
          ) : results.length === 0 ? (
            <PageWireframe
              icon={<Clock className="w-7 h-7 text-content-tertiary" />}
              title={t("drift.noScanResultsYet")}
              description={t("drift.runADriftScan")}
              preset="table"
            />
          ) : (
            results.map((r) => (
              <ResultRow
                key={r.id}
                result={r}
                isExpanded={expandedResult === r.id}
                onToggle={() =>
                  setExpandedResult((prev) => (prev === r.id ? null : r.id))
                }
              />
            ))
          )}
        </div>
      )}

      {/* Create policy dialog */}
      {showCreate && (
        <CreatePolicyDialog
          onClose={() => setShowCreate(false)}
          contexts={contextNames}
        />
      )}
    </div>
  );
}
