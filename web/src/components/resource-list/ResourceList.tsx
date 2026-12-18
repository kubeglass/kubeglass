// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A kind's objects in the one list (DataList): the name with what's wrong
 * under it, the cluster (in a list of several), the namespace, the status,
 * the kind's columns and the age, with logs, shell and the rest of the row
 * actions in a last column. The name's link covers the row, so the whole
 * row opens the object. Where the first column names another object (an
 * event's), its text links there instead, and the row opens through a
 * link under the cells (DataList's rowHref).
 */
import { useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, ScrollText, SquareTerminal } from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ClusterTag } from "@/components/cluster/ClusterTag";
import { type DataColumn, DataList, type DataListGroups } from "@/components/data-list/DataList";
import type { ListError } from "@/components/data-list/states";
import { PermissionGate } from "@/components/PermissionGate";
import { DropdownMenu } from "@/components/ui/DropdownMenu";
import { t } from "@/i18n";
import { ListDataContext, RowClusterContext } from "@/kinds/columns";
import { objectHref } from "@/kinds/paths";
import type { ActionNeed, Column, KindDef, ListData, Row } from "@/kinds/types";
import { withCluster } from "@/lib/list-clusters";

import { AgeCell, NameCell, NamespaceCell, StatusCell } from "./cells";
import { rowKey, type SortState } from "./listState";
import { prefetchRowAccess, type RowAnswer, useRowAccess } from "./rowAccess";
import type { MenuEntry } from "./RowContextMenu";
import { menuItems } from "./rowMenu";
import type { ObjectActions } from "./useObjectActions";

const ROW = 36;
const ROW_WITH_PROBLEM = 52;
/** The name and two lines under it: an event's reason and message on a phone. */
const ROW_WITH_DETAIL = 68;

interface ResourceListProps {
  kind: KindDef;
  rows: Row[];
  /** The kind's columns, already narrowed to the visible ones. */
  columns: Column[];
  showNamespace: boolean;
  /** Kinds without health (ConfigMaps, Roles) have no Status column. */
  showStatus: boolean;
  sort: SortState;
  onSort: (column: string) => void;
  /** The name of the column the rows are sorted by when it is one of the kind's turned off, which columns leaves out. */
  sortLabel?: string;
  /** Back to the kind's own order, when the rows are sorted otherwise. */
  onClearSort?: () => void;
  /** What the rows are filtered by (DataList's filterKey). */
  filterKey?: string;
  selected: ReadonlySet<string>;
  onToggle: (row: Row, range: boolean) => void;
  onToggleAll: () => void;
  focusedKey: string | undefined;
  onFocus: (key: string) => void;
  actions: ObjectActions;
  /** Rendered in place of rows when the server answered with none. */
  empty?: ReactNode;
  /** No rows yet: skeleton rows stand in for them. */
  loading?: boolean;
  /** The rows couldn't be loaded or refreshed. */
  error?: ListError;
  /** The ids of the columns left out for lack of room. */
  onHiddenColumns?: (ids: string[]) => void;
  /** The list shares the width with the side pane: it keeps the state columns and lets the age go first. */
  besidePane?: boolean;
  /** Set when a row opens beside the list instead of on its own page. */
  onOpenRow?: (row: Row) => void;
  /** Rows as on a phone: the name with its state, and the age. */
  compact: boolean;
  /** A row's menu: its ⋯ button and its right-click menu, with what the user may do to the row while it is open. */
  rowMenu: (row: Row, access?: (need: ActionNeed) => RowAnswer) => MenuEntry[];
  /** A right-click on a row, at x, y in the viewport. */
  onContextMenu: (row: Row, x: number, y: number) => void;
  /** Rows come from several clusters: a Cluster column after the name. */
  showCluster?: boolean;
  /** Each cluster's rows together under its name. */
  groups?: DataListGroups<Row>;
  /** The data another cluster's row reads (usage), in place of the page's, which is the current cluster's. */
  otherData?: (row: Row) => ListData | undefined;
  /** Where a row opens, when it isn't the object's page on the current cluster. */
  rowHref?: (row: Row) => string | undefined;
  /** Another cluster's row's cluster, where the links in its cells open (RowClusterContext). */
  rowCluster?: (row: Row) => string | undefined;
}

const clusterCell = (r: Row) => (r.cluster ? <ClusterTag name={r.cluster} className="max-w-full text-content-secondary" /> : null);

export const ResourceList = memo(function ResourceList(props: ResourceListProps) {
  const { kind, rows, columns, showNamespace, showStatus, sort, onSort, sortLabel, onClearSort, filterKey, selected, onToggle, onToggleAll, focusedKey, onFocus, actions, empty, loading, error, onHiddenColumns, besidePane, onOpenRow, compact, rowMenu, onContextMenu, showCluster, groups, otherData, rowHref, rowCluster } = props;

  // A list of several namespaces says each row's under its name where their
  // column isn't shown: on a phone, and where the list made way for the pane.
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const reportHidden = useCallback((ids: string[]) => {
    setHidden(ids);
    onHiddenColumns?.(ids);
  }, [onHiddenColumns]);
  const namespaceInName = showNamespace && (compact || hidden.includes("namespace"));

  // Where a row opens: its object's page, on the row's cluster.
  const href = useCallback((r: Row) => rowHref?.(r) ?? objectHref(kind, r.obj.metadata.namespace, r.obj.metadata.name), [rowHref, kind]);
  const otherObject = kind.primary?.link;

  const listColumns = useMemo<DataColumn<Row>[]>(() => {
    // The name's link covers the row and opens the object (beside the list
    // with the pane); or it is the other object's, on the row's cluster.
    const nameLink = (r: Row) => {
      if (!otherObject) return { href: href(r), onOpen: onOpenRow };
      const to = otherObject(r);
      return { link: to && withCluster(to, rowCluster?.(r)) };
    };
    // Another cluster's row reads its own cluster's usage, never the current
    // one's, and the links in its cells open on its cluster.
    const inRow = (r: Row, node: ReactNode) => {
      const data = otherData?.(r);
      const cluster = rowCluster?.(r);
      const inner = data ? <ListDataContext value={data}>{node}</ListDataContext> : node;
      return cluster ? <RowClusterContext value={cluster}>{inner}</RowClusterContext> : inner;
    };
    const cell = (c: Column) => (r: Row) => inRow(r, c.cell(r));
    if (compact) {
      // A kind can say more under the name than its state (an event's
      // reason and message), and show its own time in the age's place.
      const line = kind.primary?.phoneLine;
      const time = kind.columns?.find((c) => c.id === kind.primary?.phoneTime);
      return [
        { id: "name", header: kind.primary?.header() ?? t("resourceList.name"), width: "minmax(0, 1fr)", sortable: true, render: (r) => <NameCell row={r} withState text={kind.primary?.text(r)} {...nameLink(r)} namespace={namespaceInName ? r.obj.metadata.namespace : undefined} detail={line && inRow(r, line(r))} /> },
        ...(showCluster ? [{ id: "cluster", header: t("resourceList.clusterColumn"), width: "minmax(0, 7rem)", sortable: true, render: clusterCell }] : []),
        time
          ? { id: time.id, header: time.header(), width: "4.5rem", numeric: true, sortable: !!time.sort, render: cell(time) }
          : { id: "age", header: t("resourceList.age"), width: "4rem", numeric: true, sortable: true, render: (r) => <AgeCell row={r} /> },
      ];
    }
    // When the list is narrow, columns make way by priority: name and status
    // stay, then ready and age, restarts and namespace, CPU and memory, and
    // the rest go first. Beside the pane the state columns stay longest: the
    // age goes first, then the namespace. Of the room left, the name takes
    // the most: generated names tell replicas apart at their end.
    const out: DataColumn<Row>[] = [
      { id: "name", header: kind.primary?.header() ?? t("resourceList.name"), width: "minmax(14rem, 3fr)", priority: 1, sortable: true, render: (r) => <NameCell row={r} text={kind.primary?.text(r)} {...nameLink(r)} namespace={namespaceInName ? r.obj.metadata.namespace : undefined} /> },
    ];
    // Every row says its cluster, however narrow the list.
    if (showCluster) out.push({ id: "cluster", header: t("resourceList.clusterColumn"), width: "minmax(8rem, 0.8fr)", priority: 1, sortable: true, render: clusterCell });
    if (showNamespace) out.push({ id: "namespace", header: t("resourceList.namespace"), width: "minmax(7rem, 0.5fr)", priority: besidePane ? 4 : 3, sortable: true, render: (r) => <NamespaceCell kind={kind} row={r} /> });
    // Wide enough for the long states (CrashLoopBackOff, ContainerCreating) with their dot, so Name's spare width doesn't cut them.
    if (showStatus) out.push({ id: "status", header: t("resourceList.status"), width: "minmax(9.5rem, 0.6fr)", priority: 1, sortable: true, render: (r) => <StatusCell row={r} /> });
    for (const c of columns) {
      // The kind's right-aligned columns are numbers, durations and ages.
      out.push({ id: c.id, header: c.header(), width: c.width ?? "minmax(5rem, 1fr)", align: c.align, numeric: c.align === "end", priority: c.priority ?? 5, sortable: !!c.sort, wrap: c.wrap, render: cell(c) });
    }
    out.push({ id: "age", header: t("resourceList.age"), width: "4.5rem", numeric: true, priority: besidePane ? 4 : 2, sortable: true, render: (r) => <AgeCell row={r} /> });
    return out;
  }, [kind, columns, showNamespace, showStatus, compact, onOpenRow, besidePane, showCluster, otherData, href, otherObject, rowCluster, namespaceInName]);

  // What the rows are sorted by, said over them when the list doesn't show
  // that column: a phone's shows the name and the age, and the user may
  // have turned the column off. A phone's name shows the state.
  const sortName = compact && sort.column === "status" ? undefined : {
    name: kind.primary?.header() ?? t("resourceList.name"),
    cluster: t("resourceList.clusterColumn"),
    namespace: t("resourceList.namespace"),
    status: t("resourceList.status"),
    age: t("resourceList.age"),
  }[sort.column] ?? columns.find((c) => c.id === sort.column)?.header() ?? sortLabel;

  const rowActions = useCallback((row: Row, narrow: boolean) => <RowActions kind={kind} row={row} actions={actions} rowMenu={rowMenu} narrow={narrow} />, [kind, actions, rowMenu]);
  // Room for the kind's buttons: logs and a shell where it has them, and the menu; narrow, the menu only.
  const actionButtons = 1 + (actions.can.logs ? 1 : 0) + (actions.can.shell ? 1 : 0);
  const actionsWidth = useCallback((narrow: boolean) => `${(narrow ? 1 : actionButtons) * 1.75 + 0.75}rem`, [actionButtons]);

  // A right-click on a row opens its menu (Shift+F10 does from the keyboard).
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef({ rows, onContextMenu });
  useEffect(() => { latest.current = { rows, onContextMenu }; });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onMenu = (e: MouseEvent) => {
      const target = e.target as Element;
      // Fields and links keep the browser's own menu (copy, open in a new tab).
      if (target.closest("input, textarea, a:not([data-row-link]), [role=columnheader]")) return;
      const index = Number(target.closest("[role=row][data-index]")?.getAttribute("data-index"));
      const row = Number.isInteger(index) ? latest.current.rows[index] : undefined;
      if (!row) return;
      e.preventDefault();
      latest.current.onContextMenu(row, e.clientX, e.clientY);
    };
    el.addEventListener("contextmenu", onMenu);
    return () => el.removeEventListener("contextmenu", onMenu);
  }, []);

  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col">
    <DataList
      rows={rows}
      rowKey={rowKey}
      columns={listColumns}
      label={kind.label()}
      sort={sort}
      onSort={onSort}
      sortLabel={sortName}
      onClearSort={onClearSort}
      filterKey={filterKey}
      selection={{ selected, onToggle, onToggleAll, label: (r) => t("resourceList.select", { name: r.obj.metadata.name }) }}
      focusedKey={focusedKey}
      onFocus={onFocus}
      rowHref={otherObject ? href : undefined}
      onOpen={otherObject ? onOpenRow : undefined}
      tone={(r) => r.summary?.tone}
      actions={rowActions}
      actionsWidth={actionsWidth}
      estimateSize={(r) => (compact && kind.primary?.phoneLine ? ROW_WITH_DETAIL : r.summary?.problem || namespaceInName ? ROW_WITH_PROBLEM : ROW)}
      empty={empty}
      loading={loading}
      error={error}
      what={kind.label()}
      onHiddenColumns={reportHidden}
      compact={compact}
      groups={groups}
    />
    </div>
  );
});

/**
 * The row's buttons, in their own last column: logs and a shell as icons
 * (named in their tooltip and for screen readers), and the row's menu,
 * which has those too. Narrow, the menu only. The menu asks what the user
 * may do to the row while it is open (ahead, as the pointer nears it), and
 * a refused item says why under its label.
 */
function RowActions({ kind, row, actions, rowMenu, narrow }: { kind: KindDef; row: Row; actions: ObjectActions; rowMenu: ResourceListProps["rowMenu"]; narrow: boolean }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const access = useRowAccess(kind, open ? row : undefined);
  const items = open ? menuItems(rowMenu(row, access)) : [];
  const ahead = () => prefetchRowAccess(queryClient, kind, row);
  return (
    <>
      {!narrow && actions.can.logs && (
        // A workload's logs are its pods': checked, as Shell is, in the row's own namespace and cluster.
        <PermissionGate action="pod:logs" namespace={row.obj.metadata.namespace} cluster={row.cluster}>
          <button type="button" className="kg-list-action kg-list-action-icon" onClick={() => actions.openLogs(row)} aria-label={t("resourceList.logs")} title={t("resourceList.logsKey")}>
            <ScrollText className="size-3.5" aria-hidden />
          </button>
        </PermissionGate>
      )}
      {!narrow && actions.canShell(row) && (
        // Checked as the pod page checks it, in the pod's own namespace and cluster: disabled, with why, when the user may not exec there.
        <PermissionGate action="pod:exec" namespace={row.obj.metadata.namespace} cluster={row.cluster}>
          <button type="button" className="kg-list-action kg-list-action-icon" onClick={() => actions.openShell(row)} aria-label={t("resourceList.shell")} title={t("resourceList.shellKey")}>
            <SquareTerminal className="size-3.5" aria-hidden />
          </button>
        </PermissionGate>
      )}
      <DropdownMenu
        align="end"
        portal
        items={items}
        onOpenChange={setOpen}
        className={items.some((i) => i.type !== "separator" && i.description) ? "w-72" : undefined}
        trigger={
          <button type="button" className="kg-list-action kg-list-action-icon" aria-label={t("resourceList.moreActions")} title={t("resourceList.moreActionsKey")} onPointerEnter={ahead} onFocus={ahead}>
            <MoreHorizontal className="size-3.5" aria-hidden />
          </button>
        }
      />
    </>
  );
}
