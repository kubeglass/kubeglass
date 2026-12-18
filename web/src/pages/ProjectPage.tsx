// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One project: what needs attention in its namespaces, its applications
 * and what changed, how its objects connect (Map), and who may do what
 * there (Access, as on Security › Access). Each namespace is asked on its
 * own, so someone who may read only the project's namespaces sees it all.
 * For someone who can't list namespaces, the project is its namespaces
 * among those they may read, and the page says so.
 */
import "@/components/data-list/data-list.css";

import { ArrowRight, FolderKanban, LayoutGrid, Map as MapIcon, Pencil, UserCog } from "lucide-react";
import { lazy, memo, type ReactNode, Suspense, useId, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { NamespacesChangeList } from "@/components/changes/NamespacesChangeList";
import { ListErrorPanel, StaleNotice } from "@/components/data-list/states";
import { Breadcrumb } from "@/components/layout/Breadcrumb";
import { MapView } from "@/components/map/MapView";
import { ProblemItem, problemKey, problemsToExplain, useProblemHref } from "@/components/problems/ProblemItem";
import { ProjectAppList, useProjectApps } from "@/components/projects/ProjectApps";
import { ProjectDialog } from "@/components/projects/ProjectDialog";
import { ChangeButton, OpenClusterSettings, ProjectsScopeNote, unreadText, WithSettingsLink } from "@/components/projects/ProjectsScope";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Select, TabBar } from "@/components/ui";
import { askOrder, mayChangeProjects, useLabelAccess } from "@/hooks/cluster/useLabelAccess";
import { type NamespacesChanges, type NamespacesProblems, useNamespacesChanges, useNamespacesProblems } from "@/hooks/cluster/useNamespacesData";
import { type ProjectsScope, useProject } from "@/hooks/cluster/useProjects";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { sentenceGap, t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { TONE_DOT, TONE_TEXT } from "@/kinds/status";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { kindsText } from "@/lib/kinds-text";
import { leaveThen } from "@/lib/leave-guard";
import { timelineOf } from "@/lib/navigation";
import type { Project } from "@/lib/projects";
import { cn } from "@/lib/utils";

const AccessPage = lazy(() => import("@/pages/security/AccessPage"));

const TABS = ["overview", "map", "access"] as const;
type ProjectTab = (typeof TABS)[number];
const panelId = (id: string) => `project-panel-${id}`;
const SHOWN_CHANGES = 10;

function Panel({ title, count, action, children }: { title: string; count?: number; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="min-w-0 rounded-lg border border-border bg-surface">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
        <h2 id={id} className="flex-1 text-[0.8125rem] font-semibold text-content">
          {title}
          {count !== undefined && count > 0 && <span className="ml-2 font-normal text-content-tertiary">{count}</span>}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2 px-4 py-3" role="status" aria-label={t("listState.loading")}>
      {Array.from({ length: rows }, (_, i) => <div key={i} aria-hidden className="h-7 kg-skeleton" />)}
    </div>
  );
}

/** What applications are made of (components/projects/ProjectApps), as the problems' answers name them. */
const APP_KINDS = ["deployments", "statefulsets", "daemonsets", "cronjobs", "pods"];

/** The kinds the user may not list in namespace, whose problems weren't checked; "alerts" goes with pods. */
const refusedIn = (problems: NamespacesProblems, namespace: string) => (problems.unavailableIn[namespace] ?? []).filter((k) => k !== "alerts");

/** Whether the user may list none of what applications are made of there: they may not read the namespace. */
const unreadable = (refused: readonly string[]) => APP_KINDS.every((k) => refused.includes(k));

/** The project's namespaces, each with its problems and applications; appsLoading are those whose applications aren't known yet. */
const Namespaces = memo(function Namespaces({ project, problems, appsIn, appsLoading }: { project: Project; problems: NamespacesProblems; appsIn: (ns: string) => number; appsLoading: readonly string[] }) {
  const registry = useKindRegistry();
  const kind = registry.resolve("namespaces");
  return (
    <Panel title={t("projects.page.namespaces")} count={project.namespaces.length}>
      <ul className="divide-y divide-border/60">
        {project.namespaces.map((ns) => {
          const rows = problems.rows.filter((r) => r.namespace === ns);
          const errors = rows.filter((r) => r.summary.tone === "error").length;
          const apps = appsIn(ns);
          // Its problems didn't come, or haven't yet: not known to be fine.
          const unknown = !!problems.error || !!problems.failed?.includes(ns);
          const checking = problems.loading.includes(ns) || appsLoading.includes(ns);
          const refused = refusedIn(problems, ns);
          // Not empty, and not fine either.
          const text = unreadable(refused) ? t("projects.page.notAllowedToRead") : [
            apps > 0 && t("projects.page.apps", { count: apps }),
            rows.length > 0 && t("projects.page.problemsShort", { count: rows.length }),
            unknown && t("projects.page.notChecked"),
            checking && t("projects.page.checkingShort"),
            refused.length > 0 && t("projects.page.notAllowedToList", { kinds: kindsText(refused, 2) }),
          ].filter(Boolean).join(" · ") || t("projects.page.quiet");
          const tone = errors ? "bg-status-error" : rows.length ? "bg-status-warning" : unknown || checking || refused.length ? "bg-content-tertiary" : "bg-status-success";
          return (
            <li key={ns} className="flex items-baseline gap-2 px-4 py-2 text-[0.8125rem]">
              <span aria-hidden className={cn("size-1.5 shrink-0 translate-y-[-1px] rounded-full", tone)} />
              {kind
                ? <Link to={objectHref(kind, undefined, ns)} className="min-w-0 flex-1 truncate font-mono text-content hover:underline">{ns}</Link>
                : <span className="min-w-0 flex-1 truncate font-mono text-content">{ns}</span>}
              {project.fromHeadlamp.includes(ns) && <span className="shrink-0 text-xs text-content-tertiary" title={t("projects.headlampLabelHint")}>{t("projects.fromHeadlamp")}</span>}
              <span className="shrink-0 text-xs text-content-tertiary">{text}</span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
});

const Changes = memo(function Changes({ changes, namespaces }: { changes: NamespacesChanges; namespaces: readonly string[] }) {
  return (
    <Panel title={t("projects.page.changes")} action={<Link to={timelineOf(namespaces)} className="inline-flex items-center gap-1 text-xs text-content-link hover:underline">{t("projects.page.timeline")} <ArrowRight className="size-3" aria-hidden /></Link>}>
      <NamespacesChangeList list={changes.changes} changes={changes} read={t("projects.page.noChangesHistory")} shown={SHOWN_CHANGES} showNamespace />
    </Panel>
  );
});

/** Access in one of the project's namespaces at a time, picked here rather than in the top bar. */
function ProjectAccess({ project }: { project: Project }) {
  const [picked, setPicked] = useSearchParam("ns-access");
  const namespace = project.namespaces.includes(picked) ? picked : project.namespaces[0] ?? "";
  return (
    <div className="flex min-h-[32rem] flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-content-secondary">
        <span>{t("projects.page.accessIn")}</span>
        <Select value={namespace} onChange={setPicked} aria-label={t("projects.page.accessNamespace")} className="h-7 py-0 pl-2 pr-7 font-mono text-xs" options={project.namespaces.map((ns) => ({ value: ns, label: ns }))} />
      </div>
      <Suspense fallback={<Skeleton rows={4} />}>
        <AccessPage key={namespace} namespace={namespace} />
      </Suspense>
    </div>
  );
}

/**
 * No namespace KubeGlass read carries the project. With every namespace
 * listed, none does; otherwise it may have namespaces the user can't read,
 * and with none named (scope.named empty) KubeGlass couldn't look at all.
 * create is the Create button, or nothing on a read-only cluster.
 */
function NotFound({ name, scope, create }: { name: string; scope?: ProjectsScope; create: ReactNode }) {
  const unnamed = scope?.named.length === 0;
  const unread = scope ? unreadText(scope) : "";
  const title = unnamed ? t("projects.page.unnamedTitle", { name }) : scope ? t("projects.page.notFoundScoped", { name }) : t("projects.page.notFound", { name });
  return (
    <div className="rounded-lg border border-border bg-surface px-5 py-6">
      <h1 className="text-base font-semibold text-content">{title}</h1>
      <p className="mt-1 max-w-prose text-sm text-content-secondary">
        {unnamed ? t("projects.unnamed.body") : !scope ? t("projects.page.notFoundBody") : (
          <>
            {scope.read.length > 0 ? <WithSettingsLink k="projects.page.notFoundScopedBody" count={scope.read.length} /> : <WithSettingsLink k="projects.scope.noneRead" />}
            {unread && <>{sentenceGap()}{unread}</>}
          </>
        )}
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        {unnamed ? <OpenClusterSettings /> : create}
        <Link to="/projects" className="kg-btn inline-flex min-h-7 items-center px-2.5 text-xs">{t("projects.page.allProjects")}</Link>
      </div>
    </div>
  );
}

export default function ProjectPage() {
  const name = useParams().name ?? "";
  const navigate = useNavigate();
  const readOnly = useReadOnly();
  const { project, projects, namespaces, scope, isLoading, error, refetch } = useProject(name);
  const projectNamespaces = project?.namespaces ?? [];
  const names = useMemo(() => namespaces.map((ns) => ns.metadata.name), [namespaces]);
  // Edit takes the project's namespaces out and adds others, Create labels any: asked about in askOrder's order.
  const allowed = useAllowedNamespaces();
  const asked = useMemo(() => askOrder(names, allowed, project?.namespaces), [names, allowed, project]);
  const access = useLabelAccess(asked, !readOnly && !isLoading);
  const mayChange = mayChangeProjects(access, names.length);
  const problems = useNamespacesProblems(projectNamespaces);
  const explainedRows = useMemo(() => problemsToExplain(problems.rows, problemKey), [problems.rows]);
  const changes = useNamespacesChanges(projectNamespaces);
  // Apps take the server's problems only when every namespace's came; otherwise their own state.
  const problemsKnown = !problems.isLoading && !problems.error && !problems.failed?.length;
  const apps = useProjectApps(projectNamespaces, problemsKnown ? problems.rows : undefined);
  const problemHref = useProblemHref();
  const [tab, setTab] = useTabSearchParam<ProjectTab>("tab", "overview", TABS);
  const [editing, setEditing] = useState<"edit" | "create" | null>(null);
  const appsIn = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of apps.apps) for (const ns of a.namespaces ?? [a.namespace]) counts.set(ns, (counts.get(ns) ?? 0) + 1);
    return (ns: string) => counts.get(ns) ?? 0;
  }, [apps.apps]);

  const crumbs = [{ label: t("projects.title"), path: "/projects" }, { label: name }];
  if (error && namespaces.length === 0) {
    return <QueryError page error={error} onRetry={refetch} headings={{ failed: t("projects.errorLoad") }} />;
  }

  const errors = problems.rows.filter((r) => r.summary.tone === "error").length;
  const failedNamespaces = problems.failed ?? [];
  // The namespaces the user may not read, and what they may not list in the others.
  const unreadableNamespaces = projectNamespaces.filter((ns) => unreadable(refusedIn(problems, ns)));
  const unavailable = [...new Set(projectNamespaces.filter((ns) => !unreadableNamespaces.includes(ns)).flatMap((ns) => problems.unavailableIn[ns] ?? []))];
  const unlistedApps = apps.failed.filter((ns) => !apps.forbidden.includes(ns));
  const verdictTone = errors ? "error" : problems.rows.length ? "warn" : problemsKnown && !problems.unavailable.length && !problems.unanswered.length ? "ok" : "neutral";
  // Problems found in some namespaces while others' are on their way are said; none found yet isn't "nothing".
  const verdict = problems.isLoading && !problems.rows.length
    ? t("projects.page.checking")
    : problems.error
      ? t("overview.couldNotCheck")
      : problems.rows.length
        ? t("projects.page.problems", { count: problems.rows.length })
        : failedNamespaces.length
          ? t("projects.page.couldNotCheckIn", { namespaces: failedNamespaces.join(", ") })
          : unreadableNamespaces.length
            ? t("projects.page.cantRead", { count: unreadableNamespaces.length, namespaces: unreadableNamespaces.join(", ") })
            : unavailable.length
              ? t("projects.page.cantCheck", { kinds: unavailable.join(", ") })
              : problems.unanswered.length
                ? t("overview.unansweredHeadline", { kinds: kindsText(problems.unanswered) })
                : t("projects.page.healthy");
  const tabs = [
    { id: "overview", label: t("projects.page.tabs.overview"), icon: LayoutGrid },
    { id: "map", label: t("projects.page.tabs.map"), icon: MapIcon },
    { id: "access", label: t("projects.page.tabs.access"), icon: UserCog },
  ];

  const dialog = editing && (
    <ProjectDialog
      namespaces={namespaces}
      scoped={!!scope}
      projects={projects}
      project={editing === "edit" ? project : undefined}
      initialName={editing === "create" ? name : undefined}
      onClose={() => setEditing(null)}
      onDone={(next) => {
        setEditing(null);
        if (!next) void navigate("/projects");
        else if (next !== name) void navigate(`/projects/${encodeURIComponent(next)}`, { replace: true });
      }}
    />
  );

  return (
    <div className="mx-auto max-w-[1400px] space-y-4 animate-fade-in">
      <Breadcrumb items={crumbs} />
      {!project ? (
        isLoading ? (
          <div className="space-y-4" role="status" aria-label={t("projects.page.loading")}>
            <div aria-hidden className="h-14 w-72 kg-skeleton" />
            <div aria-hidden className="h-40 kg-skeleton" />
          </div>
        ) : (
          <NotFound
            name={name}
            scope={scope}
            create={!readOnly && (
              <ChangeButton allowed={mayChange} access={access} making>
                {/* The project may have namespaces the user can't read: theirs join it. */}
                <Button size="sm" variant="primary" onClick={() => setEditing("create")}>{scope ? t("projects.page.addTo", { name }) : t("projects.page.createIt", { name })}</Button>
              </ChangeButton>
            )}
          />
        )
      ) : (
        <>
          <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
            <div className="min-w-0 space-y-1.5">
              <h1 className="flex min-w-0 items-center gap-2 font-mono text-lg font-semibold text-content">
                <FolderKanban className="size-5 shrink-0 text-content-tertiary" aria-hidden />
                <span className="truncate">{project.name}</span>
              </h1>
              <p className="text-xs text-content-tertiary">
                {t("projects.page.namespaceCount", { count: project.namespaces.length })}
                {/* Not a count of the applications in some namespaces only. */}
                {apps.loading.length === 0 && <> · {t("projects.page.appCount", { count: apps.apps.length })}</>}
                {project.fromHeadlamp.length > 0 && <span> · {t("projects.page.headlampNote", { count: project.fromHeadlamp.length })}</span>}
              </p>
              <p role="status" className={cn("flex items-center gap-2 text-sm", verdictTone === "ok" ? "text-content-secondary" : TONE_TEXT[verdictTone])}>
                <span aria-hidden className={cn("size-2 shrink-0 rounded-full", TONE_DOT[verdictTone])} />
                {verdict}
              </p>
            </div>
            {!readOnly && (
              <ChangeButton allowed={mayChange} access={access} project={project.namespaces}>
                <Button size="sm" iconLeft={<Pencil className="size-3.5" aria-hidden />} onClick={() => setEditing("edit")}>{t("projects.page.edit")}</Button>
              </ChangeButton>
            )}
          </header>
          {scope && !isLoading && <ProjectsScopeNote scope={scope} text="projects.page.scope" onRetry={refetch} />}

          {/* Another tab closes the map, and the object open beside it: unsaved work there asks first. */}
          <TabBar variant="underline" tabs={tabs} activeTab={tab} onTabChange={(id) => leaveThen(() => setTab(id as ProjectTab))} ariaLabel={t("projects.page.tabs.label", { name: project.name })} getPanelId={panelId} />

          {tab === "map" ? (
            <div role="tabpanel" id={panelId("map")} aria-labelledby="tab-map">
              <MapView className="h-[70vh] min-h-[28rem]" namespace="" namespaces={project.namespaces} scopeLabel={project.name} />
            </div>
          ) : tab === "access" ? (
            <div role="tabpanel" id={panelId("access")} aria-labelledby="tab-access">
              <ProjectAccess project={project} />
            </div>
          ) : (
            <div role="tabpanel" id={panelId("overview")} aria-labelledby="tab-overview" className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
              <div className="min-w-0 space-y-4">
                {(problems.rows.length > 0 || problems.unavailable.length > 0 || problems.unanswered.length > 0 || !!problems.error || failedNamespaces.length > 0) && (
                  <Panel title={t("projects.page.needsAttention")} count={problems.rows.length}>
                    {problems.error ? (
                      <ListErrorPanel compact title={t("overview.couldNotCheck")} error={{ error: problems.error, onRetry: problems.refetch }} />
                    ) : failedNamespaces.length > 0 && (
                      <StaleNotice title={t("projects.page.couldNotCheckNotice", { namespaces: failedNamespaces.join(", ") })} error={{ error: problems.failedError, onRetry: problems.refetch }} />
                    )}
                    {problems.rows.length > 0 && (
                      <ul className="divide-y divide-border/70">
                        {problems.rows.map((p) => <ProblemItem key={problemKey(p)} p={p} href={problemHref} explain={explainedRows.has(problemKey(p))} />)}
                      </ul>
                    )}
                    {problems.unavailable.length > 0 && (
                      <p className={cn("px-4 py-2 text-xs text-content-tertiary", problems.rows.length > 0 && "border-t border-border")}>
                        {[
                          unreadableNamespaces.length > 0 && t("projects.page.cantReadNote", { count: unreadableNamespaces.length, namespaces: unreadableNamespaces.join(", ") }),
                          unavailable.length > 0 && t("overview.cantSee", { kinds: unavailable.join(", ") }),
                        ].filter(Boolean).join(sentenceGap())}
                      </p>
                    )}
                    {problems.unanswered.length > 0 && (
                      <p className={cn("px-4 py-2 text-xs text-content-tertiary", (problems.rows.length > 0 || problems.unavailable.length > 0) && "border-t border-border")}>
                        {t("overview.unanswered", { kinds: problems.unanswered.join(", ") })}
                      </p>
                    )}
                  </Panel>
                )}
                <Panel title={t("projects.page.applications")} count={apps.apps.length}>
                  {apps.error ? (
                    <div className="p-3"><QueryError error={apps.error} onRetry={apps.refetch} headings={{ failed: t("projects.page.appsError") }} compact /></div>
                  ) : apps.isLoading && apps.apps.length === 0 ? <Skeleton /> : apps.apps.length === 0 ? (
                    <p className="px-4 py-5 text-xs text-content-tertiary">{t("projects.page.noApps")}</p>
                  ) : (
                    <ProjectAppList apps={apps.apps} several={project.namespaces.length > 1} />
                  )}
                  {apps.failed.length > 0 && (
                    <p className="border-t border-border px-4 py-2 text-xs text-content-tertiary">
                      {[
                        apps.forbidden.length > 0 && t("projects.page.forbiddenList", { namespaces: apps.forbidden.join(", ") }),
                        unlistedApps.length > 0 && t("projects.page.cantList", { namespaces: unlistedApps.join(", ") }),
                      ].filter(Boolean).join(sentenceGap())}
                    </p>
                  )}
                </Panel>
              </div>
              <div className="min-w-0 space-y-4">
                <Namespaces project={project} problems={problems} appsIn={appsIn} appsLoading={apps.loading} />
                <Changes changes={changes} namespaces={projectNamespaces} />
              </div>
            </div>
          )}
        </>
      )}
      {dialog}
    </div>
  );
}
