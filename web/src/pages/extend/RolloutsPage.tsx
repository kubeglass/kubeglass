// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Argo Rollouts visualization dashboard.
 *
 * Displays progressive-delivery status for canary and blue-green
 * deployments managed by the Argo Rollouts controller: step progress,
 * traffic weight, analysis runs, and promote, abort, retry and restart
 * actions.
 */
import {
  ArrowLeftRight,
  CheckCircle2,
  Circle,
  FastForward,
  FlaskConical,
  Gauge,
  GitBranch,
  Layers,
  Loader2,
  MoreVertical,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  StopCircle,
  XCircle,
} from "lucide-react";
import { memo, type ReactNode, useMemo, useState } from "react";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { NamespaceEmptyState, usePickedNamespace } from "@/components/shared/NamespaceEmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { Select } from "@/components/ui";
import { DropdownMenu, type MenuItem } from "@/components/ui/DropdownMenu";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import {
  useAbortRollout,
  usePromoteRollout,
  useRestartRollout,
  useRetryRollout,
} from "@/hooks/operations/useRolloutActions";
import {
  type RolloutAnalysis,
  type RolloutInfo,
  type RolloutStep,
  useRollouts,
} from "@/hooks/operations/useRollouts";
import { useCanIResult } from "@/hooks/security/useCanI";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useLastError } from "@/hooks/useLastError";
import { useSearchParam } from "@/hooks/useSearchParam";
import { sentenceGap, t } from "@/i18n";
import { ageSortValue, cn, namesWithMore } from "@/lib/utils";
import { neededGrant } from "@/types/permissions";
const STATUS_CONFIG: Record<string, { color: string; icon: React.ElementType; bg: string }> = {
  Healthy:      { color: "text-status-success", icon: CheckCircle2, bg: "bg-status-success/10" },
  Progressing:  { color: "text-status-info",    icon: RefreshCw,    bg: "bg-status-info/10" },
  Paused:       { color: "text-status-warning",  icon: Pause,        bg: "bg-status-warning/10" },
  Degraded:     { color: "text-status-error",    icon: XCircle,      bg: "bg-status-error/10" },
  Unknown:      { color: "text-content-tertiary", icon: Circle,       bg: "bg-surface-inset" },
};

/** A rollout's status in the words the page's filter and cards use; one it doesn't know as Argo Rollouts says it. */
function statusText(status: string): string {
  switch (status) {
    case "Healthy": return t("common.healthy");
    case "Progressing": return t("rollouts.progressing");
    case "Paused": return t("rollouts.paused");
    case "Degraded": return t("common.degraded");
    default: return status;
  }
}

const STRATEGY_LABELS: Record<string, { label: string; icon: React.ElementType }> = {
  canary:    { get label() { return t("rollouts.canary"); },     icon: Gauge },
  blueGreen: { get label() { return t("rollouts.blueGreen"); }, icon: ArrowLeftRight },
};

const ANALYSIS_COLORS: Record<string, string> = {
  Successful:    "bg-status-success/20 text-status-success",
  Failed:        "bg-status-error/20 text-status-error",
  Inconclusive:  "bg-status-warning/20 text-status-warning",
  Running:       "bg-status-info/20 text-status-info",
  Pending:       "bg-surface-inset text-content-tertiary",
};

const SummaryCard = memo(function SummaryCard({
  label,
  value,
  icon: Icon,
  color,
}: {
  label: string;
  value: number;
  icon: React.ElementType;
  color?: string;
}) {
  return (
    <div className="flex items-center gap-3 kg-card p-4">
      <div className={cn("rounded-lg p-2", color ?? "bg-surface-inset")}>
        <Icon className="h-4 w-4" />
      </div>
      <div>
        <p className="text-2xl font-semibold text-content-primary tabular-nums">{value}</p>
        <p className="text-xs text-content-secondary">{label}</p>
      </div>
    </div>
  );
});

const StepProgress = memo(function StepProgress({
  steps,
  currentStepIndex,
}: {
  steps: RolloutStep[];
  currentStepIndex: number;
}) {
  if (!steps || steps.length === 0) return null;

  return (
    <div className="flex items-center gap-0.5">
      {steps.map((step, idx) => {
        const isCompleted = idx < currentStepIndex;
        const isCurrent = idx === currentStepIndex;

        let StepIcon = Circle;
        if (step.type === "setWeight") StepIcon = Gauge;
        else if (step.type === "pause") StepIcon = Pause;
        else if (step.type === "analysis") StepIcon = FlaskConical;
        else if (step.type === "experiment") StepIcon = FlaskConical;

        return (
          <div key={idx} className="flex items-center gap-0.5">
            <div
              className={cn(
                "flex h-6 w-6 items-center justify-center rounded-full transition-colors",
                isCompleted && "bg-status-success/20 text-status-success",
                isCurrent && "bg-status-info/30 text-status-info ring-2 ring-status-info/40",
                !isCompleted && !isCurrent && "bg-surface-inset text-content-tertiary",
              )}
              title={[t("rollouts.stepTitle", { n: idx + 1, type: step.type }), step.weight ? `(${step.weight}%)` : "", step.duration ? `(${step.duration})` : ""].filter(Boolean).join(" ")}
            >
              <StepIcon className="h-3 w-3" />
            </div>
            {idx < steps.length - 1 && (
              <div
                className={cn(
                  "h-0.5 w-3 rounded-full",
                  isCompleted ? "bg-status-success/40" : "bg-border",
                )}
              />
            )}
          </div>
        );
      })}
    </div>
  );
});

const WeightGauge = memo(function WeightGauge({ weight }: { weight: number }) {
  return (
    <div className="flex items-center gap-2" title={t("rollouts.canaryWeight", { weight })}>
      <div className="h-1.5 w-16 rounded-full bg-surface-inset overflow-hidden">
        <div
          className="h-full rounded-full bg-accent transition-all duration-500 ease-out"
          style={{ width: `${Math.min(100, Math.max(0, weight))}%` }}
        />
      </div>
      <span className="text-xs font-medium tabular-nums text-content-secondary">{weight}%</span>
    </div>
  );
});

const AnalysisBadge = memo(function AnalysisBadge({ analysis }: { analysis: RolloutAnalysis }) {
  const color = ANALYSIS_COLORS[analysis.status] ?? ANALYSIS_COLORS.Pending;
  return (
    <span
      className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium", color)}
      title={`${analysis.name}: ${analysis.status}`}
    >
      <FlaskConical className="h-2.5 w-2.5" />
      {analysis.status}
    </span>
  );
});

/** What a rollout's menu item patches: the Rollout or its status. */
type RolloutNeed = "spec" | "status";

/**
 * Promote, abort, retry and restart a rollout. Abort, Restart and Promote
 * fully ask first; the user's RBAC is asked when the menu opens, and an
 * item it refuses says why.
 */
const RolloutActions = memo(function RolloutActions({ rollout }: { rollout: RolloutInfo }) {
  const { namespace, name, status } = rollout;
  const [open, setOpen] = useState(false);
  const promote = usePromoteRollout();
  const abort = useAbortRollout();
  const retry = useRetryRollout();
  const restart = useRestartRollout();
  // Restart patches the Rollout; Abort, Retry and Promote its status, as kubectl argo rollouts does
  // (Promote unpauses the Rollout too, when it was paused by hand).
  const mayPatch = useCanIResult(open ? { verb: "patch", group: "argoproj.io", resource: "rollouts", namespace } : null);
  const mayPatchStatus = useCanIResult(open ? { verb: "patch", group: "argoproj.io", resource: "rollouts", subresource: "status", namespace } : null);

  const isPending = promote.isPending || abort.isPending || retry.isPending || restart.isPending;
  const target = { namespace, name };

  const refusal = (need: RolloutNeed): string | undefined => {
    const answer = need === "spec" ? mayPatch : mayPatchStatus;
    return answer && !answer.allowed ? neededGrant(answer) : undefined;
  };
  const item = (label: string, icon: ReactNode, need: RolloutNeed, run: () => void, variant?: "danger"): MenuItem => {
    const why = refusal(need);
    return { label, icon, onClick: run, variant, disabled: isPending || !!why, description: why };
  };

  const runPromote = (full: boolean) => promote.mutate({ ...target, full }, {
    onSuccess: () => kubeToast.success(t(full ? "rollouts.rolloutPromotedFully" : "rollouts.rolloutPromoted")),
    onError: (e) => kubeToast.apiError(t("rollouts.promoteFailed", { name }), e),
  });
  const promoteFully = async () => {
    if (!await confirm({ title: t("rollouts.promoteFullyTitle", { name }), description: t("rollouts.promoteFullyBody"), confirmLabel: t("rollouts.promoteFully"), variant: "warning", guard: {} })) return;
    runPromote(true);
  };
  const runAbort = async () => {
    if (!await confirm({ title: t("rollouts.abortTitle", { name }), description: t("rollouts.abortBody"), confirmLabel: t("rollouts.abort"), variant: "danger", guard: {} })) return;
    abort.mutate(target, {
      onSuccess: () => kubeToast.success(t("rollouts.rolloutAborted")),
      onError: (e) => kubeToast.apiError(t("rollouts.abortFailed", { name }), e),
    });
  };
  const runRetry = () => retry.mutate(target, {
    onSuccess: () => kubeToast.success(t("rollouts.rolloutRetried")),
    onError: (e) => kubeToast.apiError(t("rollouts.retryFailed", { name }), e),
  });
  const runRestart = async () => {
    if (!await confirm({ title: t("rollouts.restartTitle", { name }), description: t("rollouts.restartBody"), confirmLabel: t("rollouts.restart"), variant: "warning", guard: {} })) return;
    restart.mutate(target, {
      onSuccess: () => kubeToast.success(t("rollouts.rolloutRestarted")),
      onError: (e) => kubeToast.apiError(t("rollouts.restartFailed", { name }), e),
    });
  };

  const items: MenuItem[] = [
    ...(status === "Paused" || status === "Progressing"
      ? [
          item(t("rollouts.promote"), <Play className="size-3.5" aria-hidden />, "status", () => runPromote(false)),
          item(t("rollouts.promoteFully"), <FastForward className="size-3.5" aria-hidden />, "status", () => void promoteFully()),
        ]
      : []),
    item(t("rollouts.abort"), <StopCircle className="size-3.5" aria-hidden />, "status", () => void runAbort(), "danger"),
    item(t("common.retry"), <RotateCcw className="size-3.5" aria-hidden />, "status", runRetry),
    item(t("rollouts.restart"), <RefreshCw className="size-3.5" aria-hidden />, "spec", () => void runRestart()),
  ];

  return (
    <DropdownMenu
      align="end"
      portal
      items={items}
      onOpenChange={setOpen}
      className={items.some((i) => i.type !== "separator" && i.description) ? "w-72" : undefined}
      trigger={
        <button type="button" className="kg-list-action kg-list-action-icon" aria-label={t("rollouts.actionsFor", { name })} title={t("rollouts.rolloutActions")}>
          {isPending ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <MoreVertical className="size-3.5" aria-hidden />}
        </button>
      }
    />
  );
});

function RolloutsPage() {
  const isHub = useIsInsideHub();
  // As on Helm's list: a read-only cluster offers no actions.
  const readOnly = useReadOnly();
  const [strategyFilter, setStrategyFilter] = useSearchParam("strategy", "");
  const [statusFilter, setStatusFilter] = useSearchParam("status", "");

  // The namespace picked, or else the allowed namespaces of a user who may not list them all.
  const namespace = usePickedNamespace();
  const allowed = useAllowedNamespaces();
  const namespaces = namespace || allowed.length === 0 ? undefined : allowed;
  const query = useRollouts({
    namespace,
    namespaces,
    strategy: strategyFilter || undefined,
    status: statusFilter || undefined,
  });
  const { data, isLoading, refetch } = query;
  // A first load that failed stays on screen while it is asked again.
  const error = useLastError(query, `${namespace ?? namespaces?.join(",") ?? ""}/${strategyFilter}/${statusFilter}`);
  const skipped = data?.skippedNamespaces ?? [];
  const searched = namespace
    ? t("rollouts.searchedNamespace", { namespace })
    : namespaces
      ? t("rollouts.searchedAllowed", { count: namespaces.length, namespaces: namesWithMore(namespaces) })
      : t("rollouts.searchedAll");

  const rollouts = useMemo(() => data?.rollouts ?? [], [data?.rollouts]);
  const summary = data?.summary;

  const rolloutColumns = useMemo<TableColumn<RolloutInfo>[]>(() => [
    {
      key: "name", width: "minmax(12rem, 1.6fr)",
      label: t("rollouts.rollout"),
      sortValue: (r) => r.name,
      searchValue: (r) => `${r.name} ${r.namespace}`,
      render: (r) => (
        <div className="flex flex-col">
          <span className="text-sm font-medium text-content-primary">{r.name}</span>
          <span className="text-xs text-content-tertiary">{r.namespace}</span>
        </div>
      ),
    },
    {
      key: "strategy", width: "7rem",
      label: t("rollouts.strategy"),
      sortValue: (r) => r.strategy,
      render: (r) => {
        const cfg = STRATEGY_LABELS[r.strategy];
        const Icon = cfg?.icon ?? GitBranch;
        return (
          <div className="flex items-center gap-1.5">
            <Icon className="h-3.5 w-3.5 text-content-secondary" />
            <span className="text-xs font-medium text-content-secondary">{cfg?.label ?? r.strategy}</span>
          </div>
        );
      },
    },
    {
      key: "status", width: "7rem",
      label: t("common.status"),
      sortValue: (r) => r.status,
      render: (r) => {
        const cfg = STATUS_CONFIG[r.status] ?? STATUS_CONFIG.Unknown!;
        const Icon = cfg.icon;
        return (
          <div className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5", cfg.bg)}>
            <Icon className={cn("h-3.5 w-3.5", cfg.color)} />
            <span className={cn("text-xs font-medium", cfg.color)}>{statusText(r.status)}</span>
          </div>
        );
      },
    },
    {
      key: "progress", width: "minmax(8rem, 1fr)",
      label: t("rollouts.progress"),
      render: (r) =>
        r.strategy === "canary" ? (
          <div className="flex flex-col gap-1">
            {r.currentWeight != null && r.currentWeight > 0 && <WeightGauge weight={r.currentWeight} />}
            {r.steps && r.steps.length > 0 && (
              <StepProgress steps={r.steps} currentStepIndex={r.currentStepIndex} />
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-0.5 text-xs">
            {r.activeSelector && (
              <span className="text-content-secondary">
                <span className="font-medium text-status-success">{t("rollouts.active")}</span>{" "}
                <code className="text-xs">{r.activeSelector.slice(0, 10)}</code>
              </span>
            )}
            {r.previewSelector && (
              <span className="text-content-secondary">
                <span className="font-medium text-status-info">{t("rollouts.preview")}</span>{" "}
                <code className="text-xs">{r.previewSelector.slice(0, 10)}</code>
              </span>
            )}
          </div>
        ),
    },
    {
      key: "ready", width: "5rem",
      label: t("common.ready"),
      align: "center" as const,
      sortValue: (r) => r.readyReplicas,
      render: (r) => (
        <span className="text-xs tabular-nums text-content-secondary">
          {r.readyReplicas}/{r.desiredReplicas}
        </span>
      ),
    },
    {
      key: "image", width: "minmax(10rem, 1.4fr)",
      label: t("rollouts.image"),
      minWidth: 150,
      searchValue: (r) => r.currentImage ?? "",
      render: (r) =>
        r.currentImage ? (
          <span className="text-xs text-content-tertiary truncate block max-w-[200px]" title={r.currentImage}>
            {r.currentImage.split("/").pop()?.split("@")[0]}
          </span>
        ) : null,
    },
    {
      key: "analyses", width: "minmax(7rem, 0.8fr)",
      label: t("rollouts.analyses"),
      render: (r) => (
        <div className="flex flex-wrap gap-1">
          {r.analyses?.map((a) => <AnalysisBadge key={a.name} analysis={a} />)}
        </div>
      ),
    },
    {
      key: "age", width: "5rem", numeric: true,
      label: t("common.age"),
      sortValue: (r) => ageSortValue(r.createdAt),
      render: (r) => {
        const d = Date.now() - new Date(r.createdAt).getTime();
        const days = Math.floor(d / 86_400_000);
        if (days > 0) return <span className="text-xs text-content-tertiary tabular-nums">{days}d</span>;
        const hours = Math.floor(d / 3_600_000);
        if (hours > 0) return <span className="text-xs text-content-tertiary tabular-nums">{hours}h</span>;
        const mins = Math.floor(d / 60_000);
        return <span className="text-xs text-content-tertiary tabular-nums">{mins}m</span>;
      },
    },
  ], []);

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      {!isHub && (
      <div>
        <h1 className="text-xl font-semibold text-content">
          Argo Rollouts
        </h1>
        <p className="text-sm text-content-tertiary mt-1">
          {t("rollouts.progressiveDeliveryStatusFor")}
        </p>
      </div>
      )}

      {/* Summary cards */}
      {summary && summary.total > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <SummaryCard label={t("rollouts.totalRollouts")} value={summary.total} icon={Layers} />
          <SummaryCard label={t("rollouts.canary")} value={summary.canary} icon={Gauge} color="bg-accent/10 text-accent" />
          <SummaryCard label={t("rollouts.blueGreen")} value={summary.blueGreen} icon={ArrowLeftRight} color="bg-status-info/10 text-status-info" />
          <SummaryCard label={t("rollouts.progressing")} value={summary.progressing} icon={RefreshCw} color="bg-status-info/10 text-status-info" />
          <SummaryCard label={t("rollouts.paused")} value={summary.paused} icon={Pause} color="bg-status-warning/10 text-status-warning" />
        </div>
      )}

      {/* Pre-filters */}
      <div className="flex flex-wrap items-center gap-3">
        <Select
          value={strategyFilter}
          onChange={setStrategyFilter}
          className="text-xs"
          aria-label={t("rollouts.filterByStrategy")}
          options={[
            { value: "", label: t("rollouts.allStrategies") },
            { value: "canary", label: t("rollouts.canary") },
            { value: "blueGreen", label: t("rollouts.blueGreen") },
          ]}
        />

        <Select
          value={statusFilter}
          onChange={setStatusFilter}
          className="text-xs"
          aria-label={t("rollouts.filterByStatus")}
          options={[
            { value: "", label: t("rollouts.allStatuses") },
            { value: "healthy", label: t("common.healthy") },
            { value: "progressing", label: t("rollouts.progressing") },
            { value: "paused", label: t("rollouts.paused") },
            { value: "degraded", label: t("common.degraded") },
          ]}
        />
      </div>

      <p className="text-xs text-content-tertiary">
        <span>{searched}</span>
        {skipped.length > 0 && <>{sentenceGap()}<span>{t("rollouts.skippedNamespaces", { count: skipped.length, namespaces: namesWithMore(skipped) })}</span></>}
      </p>

      {error ? (
        <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("rollouts.errorLoad") }} />
      ) : !isLoading && rollouts.length === 0 && namespace && !strategyFilter && !statusFilter ? (
        <NamespaceEmptyState title={t("rollouts.noneInNamespace", { namespace })} />
      ) : (
        <DataTable<RolloutInfo>
          columns={rolloutColumns}
          data={rollouts}
          filterKey={`${strategyFilter}\n${statusFilter}`}
          rowKey={(r) => `${r.namespace}/${r.name}`}
          isLoading={isLoading}
          filterPlaceholder={t("search.rollouts")}
          emptyMessage={strategyFilter || statusFilter
            ? t("rollouts.noneMatchFilters")
            : namespaces ? t("rollouts.noneInAllowed") : t("rollouts.noArgoRolloutsFound")}
          statusAccessor={(r) => r.status}
          statusLabel={statusText}
          rowActions={readOnly ? undefined : (r) => <RolloutActions rollout={r} />}
        />
      )}
    </div>
  );
}

export default RolloutsPage;
