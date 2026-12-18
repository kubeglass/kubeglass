// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A project's applications: those of its namespaces, grouped as
 * Applications groups them (lib/applications), one from Argo CD, Flux or
 * Helm in several of them as one, with the server's problems.
 */
import { RefreshCw } from "lucide-react";
import { memo, useMemo } from "react";
import { Link } from "react-router";

import { AppNamespaceBadge } from "@/components/applications/AppNamespaces";
import { SourceLink } from "@/components/applications/AppSource";
import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { problemLabel, stateLabel, TONE_TEXT } from "@/kinds/status";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import type { ObjectList } from "@/kinds/useObjects";
import { useObjectsIn } from "@/kinds/useObjectsIn";
import { appHref, type Application, buildApplications, groupAcrossNamespaces, withServerProblems } from "@/lib/applications";
import { cn } from "@/lib/utils";
import type { Health } from "@/lib/workload-status";

const HEALTH_DOT: Record<Health, string> = { ok: "bg-status-success", warning: "bg-status-warning", error: "bg-status-error" };
const objs = (list: ObjectList | undefined) => list?.rows.map((r) => r.obj) ?? [];

/** The applications in the namespaces, with their problems once these are in. */
export function useProjectApps(namespaces: readonly string[], problems: readonly ProblemRow[] | undefined) {
  const registry = useKindRegistry();
  const k = useMemo(() => ({
    deployments: registry.resolve("deployments"),
    statefulSets: registry.resolve("statefulsets"),
    daemonSets: registry.resolve("daemonsets"),
    cronJobs: registry.resolve("cronjobs"),
    pods: registry.resolve("pods"),
    services: registry.resolve("services"),
    ingresses: registry.resolve("ingresses"),
    hpas: registry.resolve("horizontalpodautoscalers"),
    pdbs: registry.resolve("poddisruptionbudgets"),
  }), [registry]);
  const deployments = useObjectsIn(k.deployments, namespaces);
  const statefulSets = useObjectsIn(k.statefulSets, namespaces);
  const daemonSets = useObjectsIn(k.daemonSets, namespaces);
  const cronJobs = useObjectsIn(k.cronJobs, namespaces);
  const pods = useObjectsIn(k.pods, namespaces);
  const services = useObjectsIn(k.services, namespaces);
  const ingresses = useObjectsIn(k.ingresses, namespaces);
  const hpas = useObjectsIn(k.hpas, namespaces);
  const pdbs = useObjectsIn(k.pdbs, namespaces);
  const now = useNow();
  const d = deployments.data, s = statefulSets.data, ds = daemonSets.data, cj = cronJobs.data, p = pods.data;
  const svc = services.data, ing = ingresses.data, hpa = hpas.data, pdb = pdbs.data;
  const apps = useMemo(() => {
    const grouped = groupAcrossNamespaces(buildApplications({
      deployments: objs(d), statefulSets: objs(s), daemonSets: objs(ds), cronJobs: objs(cj), pods: objs(p),
      services: objs(svc), ingresses: objs(ing), horizontalPodAutoscalers: objs(hpa), podDisruptionBudgets: objs(pdb),
    }, now));
    return problems ? withServerProblems(grouped, problems) : grouped;
  }, [d, s, ds, cj, p, svc, ing, hpa, pdb, now, problems]);
  const workloads = [deployments, statefulSets, daemonSets, cronJobs];
  const loadingKey = [...new Set(workloads.flatMap((l) => l.loading))].join("\n");
  const loading = useMemo(() => (loadingKey ? loadingKey.split("\n") : []), [loadingKey]);
  return {
    apps: apps as (Application & { serverProblems?: ProblemRow[] })[],
    isLoading: workloads.some((l) => l.isLoading),
    /** Namespaces some of whose workloads haven't come yet, so their applications aren't known. */
    loading,
    error: workloads.every((l) => l.error) ? deployments.error : null,
    /** Namespaces whose workloads couldn't be listed while others could. */
    failed: deployments.failed,
    /** Those of failed where the user may not list them. */
    forbidden: deployments.forbidden,
    refetch: () => workloads.forEach((l) => l.refetch()),
  };
}

const AppRow = memo(function AppRow({ app, several }: { app: Application & { serverProblems?: ProblemRow[] }; several: boolean }) {
  const top = app.serverProblems?.[0];
  const kinds = new Map<string, number>();
  for (const c of app.components) kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
  return (
    <li className="kg-list-row relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 border-t border-border/60 px-4 py-2 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_5rem_minmax(0,12rem)]">
      <div className="min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", HEALTH_DOT[app.health])} />
          <Link to={appHref(app)} className="kg-list-link min-w-0 truncate font-mono text-[0.8125rem] text-content" title={app.name}>{app.name}</Link>
          {several && <span className="kg-list-above min-w-0"><AppNamespaceBadge app={app} /></span>}
        </span>
        {top ? (
          <span className={cn("block truncate pl-4 text-xs", TONE_TEXT[top.summary.tone])}>
            {problemLabel(top.summary) || stateLabel(top.summary)}
            {app.serverProblems!.length > 1 && <span className="text-content-tertiary">{` · ${t("applications.moreProblems", { count: app.serverProblems!.length - 1 })}`}</span>}
          </span>
        ) : (
          <span className="block truncate pl-4 text-xs text-content-tertiary">{[...kinds].map(([kind, n]) => (n > 1 ? `${kind} ×${n}` : kind)).join(", ")}</span>
        )}
      </div>
      <span className="inline-flex items-center gap-2 justify-self-end font-mono text-xs text-content-secondary sm:justify-self-start">
        {app.pods > 0 ? `${app.readyPods}/${app.pods}` : "–"}
        {app.restarts > 0 && (
          <span className="inline-flex items-center gap-0.5 text-content-tertiary" title={t("applications.restarts", { count: app.restarts })}>
            <RefreshCw className="size-3" aria-hidden />{app.restarts}
          </span>
        )}
      </span>
      <span className="kg-list-above hidden min-w-0 truncate text-xs sm:block">
        <SourceLink app={app} className="text-content-secondary" />
      </span>
    </li>
  );
});

/** The applications as rows: worst first, with where each is from. */
export const ProjectAppList = memo(function ProjectAppList({ apps, several }: { apps: (Application & { serverProblems?: ProblemRow[] })[]; several: boolean }) {
  return (
    <ul aria-label={t("projects.page.applications")}>
      {apps.map((a) => <AppRow key={a.key} app={a} several={several} />)}
    </ul>
  );
});
