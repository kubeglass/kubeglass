// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { useReadOnly, useReadOnlyOf } from "@/hooks/security/usePermissions";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import type { ActionContext, KindAction, KindDef, Row } from "@/kinds/types";
import { apiClient } from "@/lib/api";
import { leaveThen } from "@/lib/leave-guard";
import { isOtherCluster } from "@/lib/list-clusters";
import { deleteUndoSnapshot, recreatable, type UndoObject } from "@/lib/undo";
import { useAppStore } from "@/stores/appStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

import { deleteObjects, GETTING_READY, readBeforeDialog, runAll } from "./deleteObjects";
import { clustersAsked, displayName, namesList, objectApiPath } from "./objectNames";
import { NEEDS, tabNeed, useRowGuard } from "./rowAccess";

/** How long a list's delete waits for the copy of the object its undo restores, before its dialog opens without one. */
const UNDO_COPY_WAIT_MS = 2000;

/** A workload to restart, with its kind. */
export interface RestartTarget {
  kind: KindDef;
  row: Row;
}

/**
 * Restarts workloads of any kind once the user confirms, as kubectl rollout
 * restart does, each on its own cluster, and says how it went in one toast.
 * Callers check read-only mode and the kinds' restart feature.
 */
export async function confirmRestart(targets: RestartTarget[], dialog: { title: string; description: ReactNode }): Promise<void> {
  if (targets.length === 0) return;
  const { sendTo, clusters } = clustersAsked(targets.map((x) => x.row));
  // A restart only stamps the pod template; Argo CD and Flux leave that alone.
  const ok = await confirm({ ...dialog, confirmLabel: t("resourceList.restart"), variant: "warning", guard: { clusters } });
  if (!ok) return;
  await runAll(targets.map((x) => x.row), (row, i) => apiClient.post(objectApiPath(targets[i]!.kind, row, "/restart"), undefined, { cluster: sendTo(row) }), "resourceList.restarted", "resourceList.restartFailed", { progress: "resourceList.restarting" });
}

/** A pod that has finished (Succeeded or Failed) has nothing to shell into. */
export function podFinished(row: Row): boolean {
  const phase = (row.obj.status as { phase?: string } | undefined)?.phase;
  return phase === "Succeeded" || phase === "Failed";
}

/**
 * What a list can do to its kind's objects. Restart, delete, the kind's
 * actions and the tabs ask the API server first, in each row's namespace
 * and on its cluster, as the object's page does (rowAccess): a refused one
 * says why instead of opening its dialog.
 */
export interface ObjectActions {
  /** Actions that make sense for the kind on the current cluster, read-only mode aside. */
  can: { logs: boolean; shell: boolean; restart: boolean; delete: boolean };
  /** can, for a row of any cluster: another cluster may be read-only where this one isn't. RBAC is asked when it runs. */
  may(row: Row, action: "restart" | "delete"): boolean;
  /** Whether this row has a shell: a pod that is still running. */
  canShell(row: Row): boolean;
  openLogs(row: Row): void;
  openShell(row: Row): void;
  /** The YAML tab; with edit, the editor has the focus. */
  openYaml(row: Row, edit?: boolean): void;
  restart(rows: Row[]): Promise<void>;
  remove(rows: Row[]): Promise<void>;
  /** The kind's own actions (cordon, scale…), minus those read-only mode rules out. */
  kindActions: KindAction[];
  /**
   * The kind's actions offered for all of rows: bulk ones only for several,
   * and for rows of another cluster only those that run there (anyCluster).
   */
  actionsFor(rows: Row[]): KindAction[];
  run(action: KindAction, rows: Row[]): void;
}

/** The kind's actions, and the dialog one of them opened, for the page to render. */
export function useObjectActions(kind: KindDef): [ObjectActions, ReactNode] {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const readOnly = useReadOnly();
  const readOnlyOf = useReadOnlyOf();
  const current = useAppStore((s) => s.currentContext);
  const [dialog, setDialog] = useState<ReactNode>(null);

  const can = useMemo(() => ({
    logs: !!kind.features.logs,
    shell: !!kind.features.shell && kind.kind === "Pod" && !readOnly,
    restart: !!kind.features.restart && !readOnly,
    delete: !readOnly,
  }), [kind, readOnly]);

  const may = useCallback((row: Row, action: "restart" | "delete") => {
    if (action === "restart" && !kind.features.restart) return false;
    return !readOnlyOf(row.cluster);
  }, [kind.features.restart, readOnlyOf]);

  // Another cluster's object opens on its cluster: the address names it, and
  // following it switches there. Unsaved work in the pane beside the list
  // asks first, as on any route change (useLeaveBlocker), and a tab the user
  // may not open says why instead.
  const permitted = useRowGuard(kind);
  const go = useCallback((row: Row, query: { tab: string; view?: string }) => void permitted([row], tabNeed(query.tab, query)).then((ok) => {
    if (ok.length) void navigate(objectHref(kind, row.obj.metadata.namespace, row.obj.metadata.name, { ...query, ctx: isOtherCluster(row, current) ? row.cluster : undefined }));
  }), [kind, navigate, current, permitted]);

  const restart = useCallback(async (picked: Row[]) => {
    const rows = await permitted(picked.filter((r) => may(r, "restart")), NEEDS.restart);
    if (rows.length === 0) return;
    await confirmRestart(rows.map((row) => ({ kind, row })), {
      title: rows.length === 1 ? t("resourceList.restartOne", { kind: kind.kind, name: rows[0]!.obj.metadata.name }) : t("resourceList.restartMany", { count: rows.length, kinds: kind.label() }),
      description: t("resourceList.restartBody", { names: namesList(rows) }),
    });
  }, [may, kind, permitted]);

  const remove = useCallback(async (picked: Row[]) => {
    // The cluster the delete was asked on; one that changes before its dialog opens deletes nothing.
    const cluster = useAppStore.getState().currentContext;
    const rows = await permitted(picked.filter((r) => may(r, "delete")), NEEDS.delete);
    if (rows.length === 0) return;
    // One object of this cluster that its YAML brings back can be undone, as on its page (lib/undo).
    const one = rows.length === 1 && !isOtherCluster(rows[0]!, current) ? rows[0]! : undefined;
    const apiVersion = kind.group ? `${kind.group}/${kind.version}` : kind.version;
    if (!one || !recreatable(kind.kind, { apiVersion, kind: kind.kind, ...(one.obj as UndoObject) })) {
      await deleteObjects(kind, rows);
      return;
    }
    // The list's copy is cut down (no last-applied annotation, Secret values
    // emptied): the undo's is read from the object first, and the dialog
    // promises an undo only once it has one. Read in a moment; one that
    // doesn't answer in time gets none. While it is read, the delete says
    // it is getting ready, and another Delete opens nothing of its own.
    const objectPath = objectApiPath(kind, one);
    const snapshot = await readBeforeDialog(
      () => apiClient.get<{ data?: UndoObject }>(objectPath, { cluster }).then((res) => deleteUndoSnapshot(kind.kind, res?.data && { apiVersion, kind: kind.kind, ...res.data })),
      UNDO_COPY_WAIT_MS, displayName(one));
    if (snapshot === GETTING_READY) return;
    const now = useAppStore.getState();
    if (now.currentContext !== cluster || now.isSwitchingContext) return;
    if (!(await deleteObjects(kind, rows, { toast: !snapshot, undoable: !!snapshot })) || !snapshot) return;
    const { namespace = "", name } = one.obj.metadata;
    useWorkspaceStore.getState().pushUndo({ action: "delete", resourceKind: kind.kind, resourceName: name, namespace, cluster, snapshot, objectPath });
  }, [may, kind, permitted, current]);

  const kindActions = useMemo(() => (kind.actions ?? []).filter((a) => !(a.mutates && readOnly)), [kind.actions, readOnly]);
  const actionsFor = useCallback((rows: Row[]) => {
    const elsewhere = rows.some((r) => isOtherCluster(r, current));
    const ownActions = elsewhere ? (kind.actions ?? []).filter((a) => a.anyCluster) : kindActions;
    return ownActions.filter((a) => (rows.length < 2 || a.bulk)
      && rows.every((r) => (!a.when || a.when(r)) && !(a.mutates && readOnlyOf(r.cluster))));
  }, [kind.actions, kindActions, current, readOnlyOf]);
  const run = useCallback((action: KindAction, picked: Row[]) => {
    // Only what runs on each row's own cluster runs on another cluster's rows.
    const offered = action.anyCluster ? picked : picked.filter((r) => !isOtherCluster(r, current));
    if (offered.length === 0) return;
    const close = () => setDialog(null);
    const leave = (to: string, before?: () => void) => leaveThen(() => {
      before?.();
      void navigate(to);
    });
    const ctx: ActionContext = { kind, navigate: leave, queryClient, dialog: (render) => setDialog(render(close)) };
    const exec = (rows: Row[]) => {
      if (rows.length) Promise.resolve(action.run(rows, ctx)).catch((err: unknown) => kubeToast.apiError(action.label(), err));
    };
    // Without a permission to ask about (switching to a namespace), at once.
    if (action.needs) void permitted(offered, action.needs).then(exec);
    else exec(offered);
  }, [kind, navigate, queryClient, current, permitted]);

  // Stable, so list rows (memoized) don't all re-render when the list does.
  const actions = useMemo<ObjectActions>(() => ({
    can,
    may,
    canShell: (row: Row) => !!kind.features.shell && kind.kind === "Pod" && !readOnlyOf(row.cluster) && !podFinished(row),
    kindActions,
    actionsFor,
    run,
    openLogs: (row: Row) => go(row, { tab: "logs" }),
    openShell: (row: Row) => go(row, { tab: "shell" }),
    openYaml: (row: Row, edit?: boolean) => go(row, edit ? { tab: "yaml", view: "edit" } : { tab: "yaml" }),
    restart,
    remove,
  }), [can, may, kind, readOnlyOf, kindActions, actionsFor, run, go, restart, remove]);
  return [actions, dialog];
}
