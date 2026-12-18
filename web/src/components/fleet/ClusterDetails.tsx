// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An open row: the cluster's worst problems with links into it, or, for a
 * cluster that doesn't answer, what can be done about it.
 */
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CheckCircle2, CircleDashed, RefreshCw, Settings, Trash2, XCircle } from "lucide-react";
import { Link } from "react-router";

import { problemKey } from "@/components/problems/ProblemItem";
import { Button } from "@/components/ui";
import { type AlertRow, type ProblemRow, withAlerts } from "@/hooks/cluster/useProblems";
import { hasMessage, t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { ALERT_FIRING, problemLabel, stateLabel, TONE_DOT, TONE_TEXT } from "@/kinds/status";
import { apiClient, isDemoMode, P } from "@/lib/api";
import { withCluster } from "@/lib/list-clusters";
import { cn, formatAge, resourceDetailHref } from "@/lib/utils";

import { type FleetRow, overviewHref, type RowActions } from "./fleetRows";

const SHOWN = 5;

interface DiagnoseStep {
  /** "dns", "tls", "auth", "rbac" or a step a newer server adds. */
  name: string;
  /** "pass", "fail", "skip" or a status a newer server adds. */
  status: string;
  message: string;
}

/**
 * Which step of reaching the cluster fails: its server name, the
 * connection, the credentials or the permissions (GET /contexts/{name}/diagnose).
 */
function Diagnosis({ name }: { name: string }) {
  const { data, isFetching, refetch } = useQuery({
    queryKey: ["context-diagnose", name],
    queryFn: async ({ signal }) => (await apiClient.get<{ data?: { steps?: DiagnoseStep[] } }>(`/api/v1/contexts/${P(name)}/diagnose`, { signal }))?.data?.steps ?? [],
    enabled: !isDemoMode(),
    staleTime: 15_000,
    retry: false,
  });
  if (isDemoMode()) return null;
  if (!data) return <p className="text-xs text-content-tertiary">{t("fleet.diagnosing")}</p>;
  return (
    <div className="space-y-1">
      <ul className="space-y-1" aria-label={t("fleet.diagnosisLabel", { name })}>
        {data.map((step) => {
          const Icon = step.status === "pass" ? CheckCircle2 : step.status === "fail" ? XCircle : CircleDashed;
          return (
            <li key={step.name} className="flex items-start gap-2 text-xs">
              <Icon className={cn("mt-0.5 size-3.5 shrink-0", step.status === "pass" ? "text-status-success" : step.status === "fail" ? "text-status-error" : "text-content-tertiary")} aria-hidden />
              <span className="w-24 shrink-0 text-content-secondary">{hasMessage(`fleet.step.${step.name}`) ? t(`fleet.step.${step.name}`) : step.name}</span>
              <span className={cn("min-w-0 break-words", step.status === "fail" ? "text-content" : "text-content-tertiary")}>{step.message}</span>
            </li>
          );
        })}
      </ul>
      <button type="button" onClick={() => void refetch()} disabled={isFetching} className="text-xs text-content-link hover:underline disabled:opacity-60">
        {t("fleet.diagnoseAgain")}
      </button>
    </div>
  );
}

/** The object's page in that cluster; following it switches there. */
function problemHref(p: ProblemRow, cluster: string): string {
  const href = hrefFor({ apiVersion: p.group ? `${p.group}/${p.version}` : p.version, kind: p.kind, namespace: p.namespace, name: p.name })
    ?? resourceDetailHref(p.kind, p.namespace, p.name);
  return withCluster(href, cluster);
}

/** Why an open row with no problems isn't known to be fine, in a sentence or two. */
function unknownDetail(row: FleetRow): string {
  if (row.partial) return t("fleet.unknown.partialDetail", { name: row.name });
  if (row.unavailable.length) return t("fleet.unknown.cantListDetail", { name: row.name, kinds: row.unavailable.join(", ") });
  if (row.unanswered.length) return t("fleet.unknown.unansweredDetail", { name: row.name, kinds: row.unanswered.join(", ") });
  return t("fleet.unknown.checkFailedDetail", { name: row.name });
}

export function ClusterDetails({ row, actions }: { row: FleetRow; actions: RowActions }) {
  // A slow one may answer: it can be switched to, and is checked again.
  const away = row.state === "unreachable" || row.state === "signIn" || row.state === "slow" || row.state === "refused";
  const checkAgain = row.state === "unreachable" || row.state === "slow" || row.state === "refused";
  const switchButton = !row.current && row.state !== "unreachable" && row.state !== "refused" && (
    <Button
      size="xs"
      loading={actions.switching === row.name}
      disabled={actions.switching !== null}
      onClick={() => actions.switchTo(row.name)}
    >
      {t(row.state === "signIn" ? "fleet.signInTo" : "fleet.switchTo", { name: row.name })}
    </Button>
  );

  if (away) {
    return (
      <div className="space-y-3">
        {row.state === "signIn" && <p className="max-w-2xl text-xs text-content-secondary">{t("fleet.signInExplained")}</p>}
        {checkAgain && <Diagnosis name={row.name} />}
        <div className="flex flex-wrap items-center gap-2">
          {switchButton}
          {checkAgain && (
            <Button size="xs" iconLeft={<RefreshCw className="size-3.5" />} onClick={actions.recheck}>{t("fleet.checkAgain")}</Button>
          )}
          {actions.remove && !row.current && (
            <Button size="xs" variant="ghost" iconLeft={<Trash2 className="size-3.5" />} onClick={() => actions.remove?.(row.name)}>{t("fleet.removeContext")}</Button>
          )}
        </div>
        <SettingsLink row={row} />
      </div>
    );
  }

  const shown = withAlerts(row.problems, row.alerts).slice(0, SHOWN);
  const total = row.errors + row.warnings;
  return (
    <div className="space-y-2">
      {row.state === "checking" ? (
        <p className="text-xs text-content-tertiary">{t("fleet.checkingProblems")}</p>
      ) : row.state === "unknown" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="max-w-2xl text-xs text-content-secondary">{unknownDetail(row)}</p>
          <Button size="xs" iconLeft={<RefreshCw className="size-3.5" />} onClick={actions.recheck}>{t("fleet.checkAgain")}</Button>
        </div>
      ) : shown.length === 0 ? (
        <p className="text-xs text-content-secondary">{t("fleet.nothingNeedsAttention", { name: row.name })}</p>
      ) : (
        <ul className="space-y-1.5" aria-label={t("fleet.topProblems", { name: row.name })}>
          {/* Errors first, then the newest, whether a problem or an alert. */}
          {shown.map(({ problem: p, alert: a }) => (p
            ? <Problem key={problemKey(p)} p={p} cluster={row.name} />
            : <Alert key={`alert/${a.name}/${a.namespace ?? ""}/${JSON.stringify(a.labels)}`} a={a} />))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1">
        {switchButton}
        <Link to={overviewHref(row.name)} className="inline-flex items-center gap-1 text-xs text-content-link hover:underline">
          {total > shown.length ? t("fleet.allProblems", { count: total, name: row.name }) : t("fleet.openOverview", { name: row.name })}
          <ArrowRight className="size-3" aria-hidden />
        </Link>
      </div>
      <SettingsLink row={row} />
    </div>
  );
}

/** Where the cluster's name, default namespace, marks, color and Prometheus are set. */
function SettingsLink({ row }: { row: FleetRow }) {
  const href = row.current ? "/settings?tab=cluster" : `/settings?tab=cluster&cluster=${encodeURIComponent(row.name)}`;
  return (
    <p className="border-t border-border/60 pt-3 text-xs text-content-tertiary">
      <Link to={href} className="inline-flex items-center gap-1 font-medium text-content-link hover:underline">
        <Settings className="size-3.5" aria-hidden />
        {t("fleet.clusterSettings", { name: row.name })}
      </Link>
      {" "}{t("fleet.clusterSettingsHint")}
    </p>
  );
}

function Problem({ p, cluster }: { p: ProblemRow; cluster: string }) {
  const { summary } = p;
  const where = [p.kind, p.namespace].filter(Boolean).join(" · ");
  return (
    <li className="flex min-w-0 gap-2">
      <span aria-hidden className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", TONE_DOT[summary.tone])} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <Link to={problemHref(p, cluster)} className="truncate font-mono text-[0.8125rem] text-content hover:underline">{p.name}</Link>
          <span className={cn("text-xs font-medium", TONE_TEXT[summary.tone])}>{problemLabel(summary) || stateLabel(summary)}</span>
          <span className="text-xs text-content-tertiary">
            {where}
            {p.count > 1 && ` · ${t("overview.affected", { count: p.count })}`}
            {summary.since && ` · ${t("overview.forDuration", { duration: formatAge(summary.since) })}`}
          </span>
        </div>
        {summary.message && summary.problem === ALERT_FIRING && <p className="max-w-4xl truncate text-xs text-content-secondary" title={summary.message}>{summary.message}</p>}
        {summary.message && summary.problem !== ALERT_FIRING && (
          <p className="max-w-4xl truncate font-mono text-xs text-content-tertiary" title={summary.message}>
            {summary.container ? `${summary.container}: ` : ""}{summary.message}
          </p>
        )}
      </div>
    </li>
  );
}

/** A firing alert that names no object, as the Overview lists it. */
function Alert({ a }: { a: AlertRow }) {
  return (
    <li className="flex min-w-0 gap-2">
      <span aria-hidden className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", TONE_DOT[a.tone])} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="truncate text-[0.8125rem] text-content">{a.name}</span>
          <span className={cn("text-xs font-medium", TONE_TEXT[a.tone])}>{t("overview.alertFiring")}</span>
          <span className="text-xs text-content-tertiary">
            {[a.severity, a.namespace].filter(Boolean).join(" · ")}
            {a.since && ` · ${t("overview.forDuration", { duration: formatAge(a.since) })}`}
          </span>
        </div>
        {a.summary && <p className="max-w-4xl truncate text-xs text-content-secondary" title={a.summary}>{a.summary}</p>}
      </div>
    </li>
  );
}
