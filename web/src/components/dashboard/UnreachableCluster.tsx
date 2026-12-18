// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Shown in place of any page when KubeGlass runs but the current cluster's
 * API server doesn't answer, or can't be reached: its credential plugin
 * isn't installed, its certificate doesn't check out, it is too slow. It
 * says that it is this cluster and not KubeGlass, why, and offers the
 * clusters that do answer, Try again, and sample data only when no real
 * cluster works.
 */
import { ArrowRight, FlaskConical, Plus, RotateCw, Unplug } from "lucide-react";
import { Link, useNavigate } from "react-router";

import { buildRows, type FleetRow, reachRow, type Reason, reasonOf, reasonText } from "@/components/fleet/fleetRows";
import { Button } from "@/components/ui/Button";
import { useContextsHealth } from "@/hooks/cluster/useContextsHealth";
import { useHealthCheck } from "@/hooks/cluster/useHealthCheck";
import { useClustersProblems } from "@/hooks/cluster/useProblems";
import { useSwitchContext } from "@/hooks/cluster/useSwitchContext";
import { useContexts } from "@/hooks/kube-query/resource-hooks";
import { t } from "@/i18n";
import { isDemoMode } from "@/lib/api";
import { launchDemoWorkspace } from "@/lib/demo";
import { useAppStore } from "@/stores/appStore";

/** The reachable clusters offered as buttons; the rest are on the Clusters page. */
const OFFERED = 4;

/** The page's heading for why the cluster can't be used. */
function heading(reason: Reason, name: string): string {
  switch (reason) {
    case "signIn": return t("unreachableCluster.needsSignIn", { name });
    case "slow": return t("unreachableCluster.slow", { name });
    case "pluginMissing":
    case "pluginFailed": return t("unreachableCluster.noCredentials", { name });
    case "certificateHost":
    case "certificateAuthority":
    case "certificateExpired":
    case "certificate": return t("unreachableCluster.certificate", { name });
    case "badEntry": return t("unreachableCluster.badEntry", { name });
    default: return t("unreachableCluster.didntAnswer", { name });
  }
}

/** What the page says under its heading: that KubeGlass is fine, or why the cluster can't be used. */
function whatText(reason: Reason, row: FleetRow): string {
  switch (reason) {
    case "noAnswer":
    case "signIn": return t("unreachableCluster.kubeglassFine");
    case "slow": return t("unreachableCluster.kubeglassFineSlow");
    default: return reasonText(row).what;
  }
}

export function UnreachableCluster({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  const navigate = useNavigate();
  const current = useAppStore((s) => s.currentContext);
  const { data: contexts } = useContexts();
  const { data: health, error: healthError, refetch: recheckOthers, isFetching: recheckingOthers } = useContextsHealth();
  const { data: problems, error: problemsError } = useClustersProblems((contexts?.length ?? 0) > 0);
  const { switchTo, switching } = useSwitchContext();
  // Why, from the connection check, which asks this cluster every few seconds.
  const { data: reach } = useHealthCheck();

  const row = buildRows({ contexts, problems, problemsError, current, pinned: [] }).find((r) => r.current);
  const signIn = row?.state === "signIn";
  const why = reach?.reason === "cluster" ? reach.why ?? row?.why : row?.why;
  const subject: FleetRow = signIn && row ? row : { ...reachRow(current, why, row?.authType), error: row?.error };
  const reason = reasonOf(subject);
  const next = row || why ? reasonText(subject).next : t("fleet.reason.networkNext");
  const others = (contexts ?? []).map((c) => c.name).filter((n) => n !== current);
  const reachable = others.filter((n) => health?.[n]?.reachable).sort((a, b) => (health?.[a]?.latencyMs ?? 0) - (health?.[b]?.latencyMs ?? 0));
  const checking = others.length > 0 && !health && !healthError;
  // Whether the others answer isn't known when their check failed.
  const othersUnknown = others.length > 0 && !health && !!healthError;
  const noneWorks = !checking && !othersUnknown && reachable.length === 0;

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5 py-10 animate-fade-in" role="alert">
      <div className="flex items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-status-warning-muted">
          <Unplug className="size-5 text-status-warning" aria-hidden />
        </div>
        <div className="min-w-0 space-y-1">
          <h1 className="kg-page-title break-words">{heading(reason, current)}</h1>
          <p className="kg-text-body text-content-secondary">{whatText(reason, subject)}</p>
          <p className="kg-text-body text-content-secondary">{signIn ? t("unreachableCluster.signInNext") : next}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {reachable.slice(0, OFFERED).map((name, i) => (
          <Button
            key={name}
            variant={i === 0 ? "primary" : "default"}
            loading={switching === name}
            disabled={switching !== null}
            onClick={() => void switchTo(name)}
            title={t("unreachableCluster.answersIn", { ms: health?.[name]?.latencyMs ?? 0 })}
          >
            {t("unreachableCluster.switchTo", { name })}
          </Button>
        ))}
        {checking && <span className="kg-text-small text-content-tertiary">{t("unreachableCluster.checkingOthers")}</span>}
        {othersUnknown && (
          <span className="kg-text-small inline-flex items-center gap-2 text-content-secondary">
            {t("unreachableCluster.othersUnknown")}
            <Button size="xs" variant="ghost" loading={recheckingOthers} onClick={() => void recheckOthers()}>{t("unreachableCluster.checkOthersAgain")}</Button>
          </span>
        )}
        <Button variant={reachable.length ? "ghost" : "primary"} loading={retrying} iconLeft={<RotateCw className="size-3.5" />} onClick={onRetry}>
          {t("listState.tryAgain")}
        </Button>
        {noneWorks && !isDemoMode() && (
          <Button variant="ghost" iconLeft={<FlaskConical className="size-4" />} onClick={() => { launchDemoWorkspace(); void navigate("/"); }}>
            {t("app.exploreWithSampleData")}
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
        {others.length > 0 && (
          <Link to="/clusters" className="inline-flex items-center gap-1 text-content-link hover:underline">
            {t("unreachableCluster.allClusters", { count: others.length + 1 })}
            <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        )}
        <Link to="/clusters?tab=add" className="inline-flex items-center gap-1 text-content-link hover:underline">
          <Plus className="size-3.5" aria-hidden />
          {t("unreachableCluster.addCluster")}
        </Link>
      </div>
    </div>
  );
}
