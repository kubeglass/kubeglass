// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Projects: the cluster's namespaces grouped by their kubeglass.io/project
 * label (or Headlamp's headlamp.dev/project-id), each with what needs
 * attention in it. A project opens on its own page; New project labels
 * namespaces after a dry run shows what changes, for a user who may. For
 * a user who can't list namespaces, the projects of those they may read.
 */
import { FolderKanban, Plus } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { ProjectDialog } from "@/components/projects/ProjectDialog";
import { ChangeButton, CLUSTER_SETTINGS, ProjectsScopeNote } from "@/components/projects/ProjectsScope";
import { EmptyState } from "@/components/shared/EmptyState";
import { Button } from "@/components/ui";
import { askOrder, mayChangeProjects, useLabelAccess } from "@/hooks/cluster/useLabelAccess";
import { useProblems } from "@/hooks/cluster/useProblems";
import { useProjects } from "@/hooks/cluster/useProjects";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { t } from "@/i18n";
import { type Project, projectHref } from "@/lib/projects";
import { ageSortValue, cn, formatAge } from "@/lib/utils";

interface ProjectRow extends Project {
  errors?: number;
  warnings?: number;
}

const SHOWN_NAMESPACES = 3;

/** The project's namespaces, the first few by name, cut short where the column is narrow. */
const NamespaceList = memo(function NamespaceList({ project }: { project: Project }) {
  const shown = project.namespaces.slice(0, SHOWN_NAMESPACES);
  const more = project.namespaces.length - shown.length;
  return (
    <span className="block truncate font-mono text-xs text-content-secondary" title={project.namespaces.join(", ")}>
      {shown.join(", ")}
      {more > 0 && <span className="font-sans text-content-tertiary"> {t("projects.moreNamespaces", { more })}</span>}
    </span>
  );
});

function ProblemCounts({ row }: { row: ProjectRow }) {
  if (row.errors === undefined) return <span className="text-content-tertiary" title={t("projects.problemsUnknown")}>–</span>;
  if (!row.errors && !row.warnings) return <span className="text-xs text-content-tertiary">{t("projects.noProblems")}</span>;
  return (
    <span className="flex flex-wrap gap-x-2 text-xs">
      {!!row.errors && <span className="text-status-error">{t("projects.errors", { count: row.errors })}</span>}
      {!!row.warnings && <span className="text-status-warning">{t("projects.warnings", { count: row.warnings })}</span>}
    </span>
  );
}

export default function ProjectsPage() {
  const navigate = useNavigate();
  const readOnly = useReadOnly();
  const { projects, namespaces, scope, isLoading, error, refetch, updatedAt } = useProjects();
  // In the address, so Back to the list and a link keep it.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");
  const names = useMemo(() => namespaces.map((ns) => ns.metadata.name), [namespaces]);
  const allowed = useAllowedNamespaces();
  const access = useLabelAccess(useMemo(() => askOrder(names, allowed), [names, allowed]), !readOnly && !isLoading);
  const canMake = mayChangeProjects(access, names.length);
  // The user may not list namespaces and named none: nothing to find projects in.
  const unnamed = scope?.named.length === 0;
  // Every namespace's problems in one answer, counted per project.
  const problems = useProblems("all");
  const [creating, setCreating] = useState(false);

  const rows = useMemo<ProjectRow[]>(() => projects.map((p) => {
    if (!problems.data) return p;
    const mine = new Set(p.namespaces);
    const own = problems.data.data.filter((r) => r.namespace && mine.has(r.namespace));
    return { ...p, errors: own.filter((r) => r.summary.tone === "error").length, warnings: own.filter((r) => r.summary.tone === "warn").length };
  }), [projects, problems.data]);

  const columns = useMemo<TableColumn<ProjectRow>[]>(() => [
    {
      key: "name", label: t("projects.project"), width: "minmax(12rem, 1.4fr)", hideable: false,
      render: (p) => (
        <span className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", p.errors ? "bg-status-error" : p.warnings ? "bg-status-warning" : p.errors === 0 ? "bg-status-success" : "bg-content-tertiary/40")} />
          <Link to={projectHref(p.name)} onClick={(e) => e.stopPropagation()} className="truncate font-mono text-content hover:text-accent hover:underline">{p.name}</Link>
          {p.fromHeadlamp.length > 0 && (
            <span className="kg-badge shrink-0 bg-surface-inset text-xs text-content-tertiary" title={t("projects.fromHeadlampHint", { namespaces: p.fromHeadlamp.join(", ") })}>{t("projects.fromHeadlamp")}</span>
          )}
        </span>
      ),
      sortValue: (p) => p.name,
      searchValue: (p) => `${p.name} ${p.namespaces.join(" ")}`,
    },
    {
      key: "namespaces", label: t("projects.namespaces"), width: "minmax(12rem, 2fr)", mobile: true,
      render: (p) => <NamespaceList project={p} />,
      sortValue: (p) => p.namespaces.length,
    },
    {
      key: "problems", label: t("projects.problems"), width: "minmax(8rem, 1fr)",
      render: (p) => <ProblemCounts row={p} />,
      sortValue: (p) => (p.errors ?? 0) * 1000 + (p.warnings ?? 0),
    },
    {
      key: "age", label: t("common.age"), width: "5rem", numeric: true,
      render: (p) => <span className="text-xs text-content-tertiary">{p.created ? formatAge(p.created) : "–"}</span>,
      sortValue: (p) => ageSortValue(p.created),
    },
  ], []);

  const newButton = !readOnly && (
    <ChangeButton allowed={canMake} access={access} making>
      <Button size="sm" variant="primary" iconLeft={<Plus className="size-3.5" aria-hidden />} onClick={() => setCreating(true)}>
        {t("projects.new")}
      </Button>
    </ChangeButton>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 animate-fade-in">
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="kg-page-title">{t("projects.title")}</h1>
          <p className="mt-0.5 max-w-3xl kg-text-body text-content-tertiary">{t("projects.intro")}</p>
        </div>
        {newButton}
      </header>
      {/* Once every namespace was read or failed: counts of some of them would be wrong. */}
      {scope && !unnamed && !error && !isLoading && <ProjectsScopeNote scope={scope} text="projects.scope.note" onRetry={refetch} />}
      {unnamed ? (
        <div className="rounded-lg border border-border bg-surface">
          <EmptyState
            icon={<FolderKanban className="size-6 text-content-tertiary" aria-hidden />}
            title={t("projects.unnamed.title")}
            description={t("projects.unnamed.body")}
            action={{ label: t("projects.unnamed.open"), onClick: () => void navigate(CLUSTER_SETTINGS), variant: "primary" }}
          />
        </div>
      ) : !isLoading && !error && projects.length === 0 ? (
        <div className="rounded-lg border border-border bg-surface">
          <EmptyState
            icon={<FolderKanban className="size-6 text-content-tertiary" aria-hidden />}
            title={scope ? t("projects.scope.emptyTitle") : t("projects.emptyTitle")}
            description={scope ? t("projects.scope.emptyBody") : t("projects.emptyBody")}
            action={readOnly || !canMake ? undefined : { label: t("projects.new"), onClick: () => setCreating(true), variant: "primary" }}
          />
        </div>
      ) : (
        <DataTable<ProjectRow>
          tableId="projects"
          label={t("projects.title")}
          columns={columns}
          data={rows}
          rowKey={(p) => p.name}
          rowHref={(p) => projectHref(p.name)}
          rowTone={(p) => (p.errors ? "error" : p.warnings ? "warn" : undefined)}
          isLoading={isLoading}
          error={error}
          onRetry={refetch}
          updatedAt={updatedAt}
          emptyMessage={t("projects.noMatch")}
          filterPlaceholder={t("projects.filter")}
          filter={filter}
          onFilterChange={setFilter}
          exportName="projects"
        />
      )}
      {creating && (
        <ProjectDialog
          namespaces={namespaces}
          scoped={!!scope}
          projects={projects}
          onClose={() => setCreating(false)}
          onDone={(name) => { setCreating(false); if (name) void navigate(projectHref(name)); }}
        />
      )}
    </div>
  );
}
