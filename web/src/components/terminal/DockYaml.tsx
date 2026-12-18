// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A dock tab with an object's YAML to edit: the YAML tab's editor, with its
 * diff of the edits, its server-side dry run and what the server would
 * store, and Apply. The editor follows the object while there are no edits;
 * with edits, a newer version is offered as a reload. Closing the tab or the
 * page with edits not applied asks first (dockTabs). A tab reads and
 * applies to its own cluster, whichever one the app shows (useTabCluster),
 * and that cluster's marks decide whether Apply asks or is off.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { dump } from "js-yaml";
import { ExternalLink, FileCode, GitBranch } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { type ApplyResult, type DryRunOutcome, YamlEditor } from "@/components/editor/YamlEditor";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState } from "@/components/shared/EmptyState";
import { useObjectAccess } from "@/hooks/security/useObjectAccess";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { apiClient, ApiError } from "@/lib/api";
import { gitopsNote, gitopsOwner, type GuardMeta } from "@/lib/change-guard";
import { clusterMarksOf, useClusterMarks } from "@/lib/cluster-marks";
import { immutableNote } from "@/lib/kube-objects";
import { withCluster } from "@/lib/list-clusters";
import { dockObjectPath } from "@/lib/terminal/dock";
import { dryRunError, type EditConflict, editConflictOf, objectYaml, rebaseEdit, sendEdit } from "@/lib/yaml-edit";
import type { DockObject, TerminalSession } from "@/types/terminal";

import { setDockTabUnsaved, useTabCluster } from "./dockTabs";

/** How often the object is read again, so the editor sees changes made elsewhere. */
const REFRESH_MS = 15_000;

interface DockedObject {
  apiVersion?: string;
  kind?: string;
  metadata?: GuardMeta & { name?: string; namespace?: string };
}

export function DockYaml({ session }: { session: TerminalSession }) {
  const cluster = useTabCluster(session);
  if (!session.object) return null;
  return <DockYamlEditor id={session.id} object={session.object} cluster={cluster} />;
}

/** The key the tab reads its object under; another cluster's object is another. */
export function dockYamlKey(object: DockObject, cluster?: string) {
  return ["dock-yaml", object.group, object.plural, object.namespace ?? "", object.name, cluster ?? ""] as const;
}

function DockYamlEditor({ id, object, cluster }: { id: string; object: DockObject; cluster?: string }) {
  const queryClient = useQueryClient();
  const marks = useClusterMarks(cluster);
  const access = useObjectAccess({ group: object.group, resource: object.plural, namespace: object.namespace ?? "", name: object.name, logs: false, exec: false, cluster });
  const key = useMemo(() => dockYamlKey(object, cluster), [object, cluster]);
  const { data, isLoading, error } = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<{ data?: DockedObject }>(dockObjectPath(object), { signal, cluster });
      return res?.data ?? null;
    },
    refetchInterval: (query) => (query.state.error instanceof ApiError && query.state.error.status === 404 ? false : REFRESH_MS),
  });
  // Formatted as the YAML tab formats it, so the diffs show only real changes.
  const loaded = useMemo(() => (data ? dump(data, { lineWidth: -1, noRefs: true }) : undefined), [data]);
  // Read again from scratch (the app switching cluster resets every query),
  // the object has no data until the answer: the editor stays meanwhile with
  // the version it had, and keeps its edits.
  const [last, setLast] = useState(loaded);
  if (loaded !== undefined && loaded !== last) setLast(loaded);
  const yaml = loaded ?? (isLoading ? last : undefined);
  const metadata = data?.metadata;
  const owner = gitopsOwner(metadata);
  const locked = immutableNote(data, data?.kind ?? object.kind);
  const href = data ? hrefFor({ apiVersion: data.apiVersion, kind: data.kind ?? object.kind, namespace: object.namespace, name: object.name }, { tab: "yaml" }) : undefined;
  // Another cluster's object: its page switches there first, as a list's row does.
  const page = href ? withCluster(href, cluster) : undefined;

  // Whether the editor has edits not applied (its Discard and Apply clear it), so closing asks.
  const onDirtyChange = useCallback((dirty: boolean) => setDockTabUnsaved(id, dirty), [id]);
  useEffect(() => () => setDockTabUnsaved(id, false), [id]);

  const handleApply = useCallback(async (text: string, base: string, opts?: { overwrite?: boolean }): Promise<ApplyResult> => {
    if (clusterMarksOf(cluster).production) {
      const ok = await confirm({
        title: t("resourceDetail.applyTitle", { name: object.name }),
        description: t("resourceDetail.applyBody"),
        confirmLabel: t("yamlEditor.apply"),
        variant: "warning",
        // On the tab's cluster, which the dialog names when it isn't the current one.
        guard: { objects: [{ metadata }], clusters: cluster ? [cluster] : undefined },
      });
      if (!ok) return false;
    }
    try {
      // Only what changed from base goes, as kubectl edit sends it.
      await sendEdit(dockObjectPath(object, "/yaml"), { yaml: text, base, overwrite: opts?.overwrite }, cluster);
      void queryClient.invalidateQueries({ queryKey: key });
      // The object's page, if it is open, shows the change too.
      void queryClient.invalidateQueries({ queryKey: ["resource-detail"] });
      kubeToast.success(t("resourceDetail.appliedYamlFor", { name: object.name }));
      return true;
    } catch (e: unknown) {
      // The object changed the same fields since: the editor names them and asks.
      const conflict = editConflictOf(e);
      if (conflict) {
        void queryClient.invalidateQueries({ queryKey: key });
        return { conflict };
      }
      kubeToast.apiError(t("resourceDetail.couldnTApplyYaml"), e);
      return false;
    }
  }, [object, metadata, queryClient, key, cluster]);

  const handleDryRun = useCallback(async (text: string, base: string): Promise<DryRunOutcome> => {
    try {
      const data = await sendEdit(dockObjectPath(object, "/yaml", { dryRun: "true" }), { yaml: text, base }, cluster);
      return { result: data ? objectYaml(data) : undefined };
    } catch (e: unknown) {
      const conflict = editConflictOf(e);
      return conflict ? { conflict } : dryRunError(e);
    }
  }, [object, cluster]);

  const handleRebase = useCallback(async (text: string, base: string): Promise<EditConflict | undefined> => {
    try {
      return await rebaseEdit(dockObjectPath(object, "/yaml"), { yaml: text, base }, cluster);
    } catch (e: unknown) {
      kubeToast.apiError(t("yamlEdit.moveFailed"), e);
      return undefined;
    }
  }, [object, cluster]);

  if (isLoading && yaml === undefined) return <div className="m-1 h-[calc(100%-0.5rem)] kg-card-flat animate-pulse" role="status" aria-label={t("yamlEditor.loadingEditor")} />;
  if (yaml === undefined) {
    const gone = error instanceof ApiError && error.status === 404;
    return (
      <EmptyState
        icon={<FileCode className="size-5" aria-hidden />}
        title={gone ? t("dock.yaml.gone", { kind: object.kind, name: object.name }) : t("dock.yaml.unreadable", { kind: object.kind, name: object.name })}
        description={gone ? undefined : error instanceof Error ? error.message : undefined}
        compact
      />
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-1 p-1" data-dock-content="">
      <div className="flex min-w-0 shrink-0 items-center gap-2 px-1 text-xs">
        <span className="min-w-0 truncate font-mono text-content-secondary" title={[object.namespace, object.name].filter(Boolean).join("/")}>
          {object.kind} {object.namespace && <span className="text-content-tertiary">{object.namespace}/</span>}{object.name}
        </span>
        {owner && access.edit && (
          <span className="flex min-w-0 items-center gap-1 text-content-secondary">
            <GitBranch className="size-3.5 shrink-0 text-status-warning" aria-hidden />
            <span className="truncate" title={gitopsNote(owner)}>{gitopsNote(owner)}</span>
          </span>
        )}
        {page && (
          <Link to={page} className="ml-auto flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-content-tertiary hover:bg-surface-inset hover:text-content-secondary">
            <ExternalLink className="size-3.5" aria-hidden />{t("dock.yaml.openPage")}
          </Link>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {/* As on the YAML tab: an immutable ConfigMap or Secret is read-only, and says how to change it. */}
        <YamlEditor value={yaml} onDirtyChange={onDirtyChange} onApply={handleApply} onDryRun={handleDryRun} onRebase={handleRebase} readOnly={!access.edit || marks.readOnly || !!locked} readOnlyNote={locked} />
      </div>
    </div>
  );
}
