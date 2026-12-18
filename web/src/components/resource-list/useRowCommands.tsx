// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a list row's keys and its menu do (open, a tab beside the list,
 * port-forward, the owner), so the two always agree. A row of another
 * cluster than the current one opens on its cluster: the address names it
 * (ctx), and the app switches there first (useUrlScope). Its logs and YAML
 * in the dock open on its cluster without a switch: the tab names its
 * cluster in its requests, and the list stays as it is.
 */
import { type ReactNode, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { PortForwardDialog } from "@/components/dialogs/PortForwardDialog";
import { openInDockFromKeys } from "@/components/terminal/dockFocus";
import { canPortForwardKind, type ForwardTarget, portForwardTarget, usePortForwardAvailable } from "@/hooks/operations/usePortForwards";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { hrefFor, listHref, objectHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import type { ActionNeed, KindDef, Row } from "@/kinds/types";
import { isOtherCluster, withCluster } from "@/lib/list-clusters";
import { dockObject } from "@/lib/terminal/dock";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

import { NEEDS, tabNeed, useRowGuard } from "./rowAccess";
import type { RowCommands } from "./rowMenu";
import { podFinished } from "./useObjectActions";

/** The object that controls this one, from its owner references. */
export function controllerOf(row: Row) {
  const refs = row.obj.metadata.ownerReferences;
  return refs?.find((o) => o.controller) ?? (refs?.length === 1 ? refs[0] : undefined);
}

/**
 * The row commands of a kind's list, and the port-forward dialog one of
 * them opened, for the page to render. With the pane, tabs open beside the
 * list (openPane); without it, on the object's own page. Logs, a shell and
 * a port forward open only where the user may: otherwise they say why, as
 * the gated buttons for them do.
 */
export function useRowCommands(kind: KindDef, pane: { enabled: boolean; open: (row: Row, tab?: string, more?: Record<string, string>) => void }): [RowCommands, ReactNode] {
  const navigate = useNavigate();
  const current = useAppStore((s) => s.currentContext);
  const portForwardAvailable = usePortForwardAvailable();
  const readOnly = useReadOnly();
  const forwardKind = portForwardAvailable && !readOnly && canPortForwardKind(kind);
  const [forwarding, setForwarding] = useState<ForwardTarget>();
  const { enabled: paneEnabled, open: openPane } = pane;
  const permitted = useRowGuard(kind);

  const commands = useMemo<RowCommands>(() => {
    const ctxOf = (row: Row) => (isOtherCluster(row, current) ? row.cluster : undefined);
    // Away from the list, unsaved work in the pane beside it asks first, as on any route change (useLeaveBlocker).
    const go = (to: string) => void navigate(to);
    // Runs then once the user may do need to row; otherwise says why.
    const allowed = (row: Row, need: ActionNeed | undefined, then: () => void) => void permitted([row], need).then((ok) => { if (ok.length) then(); });
    const show = (row: Row, tab: string, more?: Record<string, string>) => allowed(row, tabNeed(tab, more), () => {
      if (paneEnabled) openPane(row, tab, more);
      else go(objectHref(kind, row.obj.metadata.namespace, row.obj.metadata.name, { tab, ...more, ctx: ctxOf(row) }));
    });
    return {
      open: (row) => go(objectHref(kind, row.obj.metadata.namespace, row.obj.metadata.name, { ctx: ctxOf(row) })),
      show,
      // The logs in the dock, which opens; the focus stays in the list, so j and k go on.
      dockLogs: (row) => allowed(row, NEEDS.logs, () => {
        const { namespace, name } = row.obj.metadata;
        const cluster = ctxOf(row);
        if (kind.kind === "Pod" && !kind.group) useTerminalStore.getState().requestPodLogs(namespace ?? "", name, undefined, { cluster });
        else useTerminalStore.getState().openObjectTab("workload-logs", dockObject(kind, namespace, name), { cluster });
      }),
      // The YAML, to edit there: the focus goes to its editor.
      dockYaml: (row) => openInDockFromKeys("yaml-edit", dockObject(kind, row.obj.metadata.namespace, row.obj.metadata.name), { cluster: ctxOf(row) }),
      // A forward runs on the current cluster; another cluster's row opens there first.
      canForward: (row) => forwardKind && !isOtherCluster(row, current) && !(kind.kind === "Pod" && podFinished(row)),
      // A workload's forward goes to one of its ready pods, picked when it starts; the object's page checks it as this does.
      forward: (row) => allowed(row, NEEDS.forward, () => setForwarding(portForwardTarget(kind, row.obj))),
      owner: (row) => {
        const o = controllerOf(row);
        return o ? { kind: o.kind, name: o.name } : undefined;
      },
      goToOwner: (row) => {
        const o = controllerOf(row);
        if (!o) return;
        const ownerKind = currentRegistry().forObject(o.apiVersion, o.kind);
        const ns = row.obj.metadata.namespace;
        const ctx = ctxOf(row);
        // Beside its own list where there is room, so j and k go on from it.
        if (ownerKind && paneEnabled) {
          const q = new URLSearchParams({ sel: ownerKind.namespaced && ns ? `${ns}/${o.name}` : o.name });
          if (ctx) q.set("ctx", ctx);
          go(`${listHref(ownerKind)}?${q.toString()}`);
          return;
        }
        const href = hrefFor({ kind: o.kind, apiVersion: o.apiVersion, namespace: ns, name: o.name });
        if (href) go(withCluster(href, ctx));
      },
      canRevealValues: () => kind.kind === "Secret" && !kind.group,
    };
  }, [kind, paneEnabled, openPane, navigate, forwardKind, current, permitted]);

  const dialog = forwarding && <PortForwardDialog open onClose={() => setForwarding(undefined)} target={forwarding} />;
  return [commands, dialog];
}
