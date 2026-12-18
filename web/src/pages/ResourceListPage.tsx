// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The list of any kind: /resources/<kind>. Filter with text, labels
 * (app=web), a server-side selector (-l), a fuzzy name (-f), !exclusions or
 * a /regex/; sort by any column; select rows for bulk actions; and drive it
 * all from the keyboard with k9s's keys, or from each row's menu.
 *
 * When the user picked other clusters for lists (the cluster switcher's Show
 * in lists), their rows come in too, each with its cluster, and each row is
 * acted on on its own cluster.
 */
import { AlertTriangle, Download, FileCode, Plus, RotateCw, Trash2 } from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { NavigationType, useLocation, useNavigate, useNavigationType } from "react-router";

import type { DataListGroups } from "@/components/data-list/DataList";
import { ColumnPicker, FilterInput, ListMessage } from "@/components/data-list/parts";
import { ListCount } from "@/components/data-list/states";
import { seekFirstMatch, useListKeyboard } from "@/components/data-list/useListKeyboard";
import { useExtensionActionKeys } from "@/components/extensions/useExtensionActionKeys";
import { LOG_VIEW_PARAMS } from "@/components/logs/log-model";
import { kubeToast } from "@/components/notifications/Toast";
import { PrinterCell, printerCellText } from "@/components/resource-list/cells";
import { ClusterHeading, ClusterStrip } from "@/components/resource-list/ClusterParts";
import { copyText } from "@/components/resource-list/copyText";
import { DetailPane, PaneSplitter, usePaneWidth } from "@/components/resource-list/DetailPane";
import { matchesFilter, parseFilter } from "@/components/resource-list/filter";
import { listArrivalOf, rememberListKind, rememberListSearch } from "@/components/resource-list/lastListKind";
import { exportCsv, exportYaml, filterChips, ROOT_CAUSE_KINDS, sortsDescFirst, withRootCause } from "@/components/resource-list/listHelpers";
import { loadPrefs, rowKey, rowTextCache, savePrefs, sortRows, type SortState } from "@/components/resource-list/listState";
import { NamespaceChips, useNamespaceFavorites, useNamespaceKeys } from "@/components/resource-list/namespaceFavorites";
import { ResourceList } from "@/components/resource-list/ResourceList";
import { type RowAnswer, useRowAccess } from "@/components/resource-list/rowAccess";
import { type MenuEntry, RowContextMenu } from "@/components/resource-list/RowContextMenu";
import { rowMenu } from "@/components/resource-list/rowMenu";
import { objectScene } from "@/components/resource-list/runExtensionAction";
import { UnknownKind } from "@/components/resource-list/UnknownKind";
import { useObjectActions } from "@/components/resource-list/useObjectActions";
import { useRowCommands } from "@/components/resource-list/useRowCommands";
import { Button } from "@/components/ui/Button";
import { DropdownMenu } from "@/components/ui/DropdownMenu";
import { Tooltip } from "@/components/ui/Tooltip";
import { useContextsHealth } from "@/hooks/cluster/useContextsHealth";
import { usePageShowsData } from "@/hooks/cluster/useHealthCheck";
import { answeredDown, useOtherClustersProblems, useProblems } from "@/hooks/cluster/useProblems";
import { usePollInterval } from "@/hooks/kube-query/polling";
import { useAllowedNamespaces, useClusterInfo } from "@/hooks/kube-query/resource-hooks";
import { USAGE_ON_SCREEN_MS, useNamespacePodMetrics, useNodeMetrics, useOtherClustersUsage, useUsageAgainWhereListed } from "@/hooks/observability/useMetrics";
import { useCanIResult } from "@/hooks/security/useCanI";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useDetailPaneEnabled } from "@/hooks/ui/useMediaQuery";
import { usePageVisible } from "@/hooks/ui/usePageVisible";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useExtensions } from "@/hooks/useExtensions";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { useLatest } from "@/hooks/useLatest";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { sentenceGap, t } from "@/i18n";
import { ListDataContext, useServiceAccountRoles } from "@/kinds/columns";
import { useServiceEndpoints } from "@/kinds/columns/network";
import { createEmphasis } from "@/kinds/create";
import { listHref, objectHref } from "@/kinds/paths";
import { needsAttention, problemCountLabel } from "@/kinds/status";
import type { ActionNeed, Column, KindDef, ListData, Row } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { type TableColumn, useObjects } from "@/kinds/useObjects";
import { ApiError, isDemoMode } from "@/lib/api";
import { HEATMAP_POLL_INTERVAL } from "@/lib/constants";
import { keyHere } from "@/lib/extension-keys";
import { actionsForKind, columnsFor, type ExtensionColumn, fieldAt, fieldText, whenMatches } from "@/lib/extensions";
import { joinWords } from "@/lib/kinds-text";
import { leaveThen, useHasLeaveGuards } from "@/lib/leave-guard";
import { isOtherCluster, useListClusters, withCluster } from "@/lib/list-clusters";
import { refusedIdentity } from "@/lib/plain-error";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";

const CreateResourceDialog = lazy(() => import("@/components/dialogs/CreateResourceDialog").then((m) => ({ default: m.CreateResourceDialog })));

/**
 * The detail page's own parameters, reset when the pane shows another object
 * (tab stays, so j and k flip through logs): another pod's logs open
 * unfiltered, on their own containers and latest lines.
 */
const PANE_PARAMS = ["view", "checks", "reveal", ...LOG_VIEW_PARAMS];

/** Shift and a letter sorts by that column, as in k9s. */
const SORT_KEYS: Record<string, string> = { N: "name", A: "age", S: "status", R: "restarts", C: "cpu", M: "memory" };

/** Below this width the list beside a pane shows rows as on a phone; above it, its columns make way by priority. */
const NARROW_LIST = 480;

/** What another cluster's rows read when that cluster gave nothing (no metrics source). */
const NO_DATA: ListData = {};

/**
 * Rows in groups of their cluster, the current one first and then the
 * others in the order they were picked; within each, the order they had.
 */
export function byCluster(rows: Row[], clusters: readonly string[]): Row[] {
  const rank = new Map(clusters.map((c, i) => [c, i]));
  return rows.map((row, i) => ({ row, i, at: rank.get(row.cluster ?? "") ?? clusters.length }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.row);
}

/** Columns every list shows itself; the server's copies are dropped. */
const OWN_PRINTER_COLUMNS = new Set(["name", "namespace", "age"]);

/** Numbers and dates are short; messages and descriptions get the room. */
function printerWidth(c: TableColumn): string {
  if (c.type === "integer" || c.type === "number" || c.type === "boolean") return "minmax(4.5rem, 0.5fr)";
  if (c.type === "date" || c.format === "date") return "6rem";
  if (/message|description|reason|status|condition/i.test(c.name)) return "minmax(10rem, 2fr)";
  return "minmax(6rem, 1fr)";
}

/**
 * Columns from the extensions file: the value at each one's path, in the
 * rows its when: (cluster, namespaces, labels) lets it.
 */
function extensionColumns(cols: ExtensionColumn[], kind: KindDef, context: string): Column[] {
  return cols.map((c) => {
    const text = (r: Row) => (whenMatches(c.when, objectScene(kind, r.obj, r.cluster ?? context)) ? fieldText(fieldAt(r.obj, c.path)) : "");
    return {
      id: `ext:${c.name}`,
      header: () => c.name,
      sort: (r) => text(r) || undefined,
      text,
      cell: (r) => <span className="truncate" title={text(r)}>{text(r) || "–"}</span>,
      width: "minmax(6rem, 1fr)",
      hideEmpty: true,
    };
  });
}

/** Printer columns from the API server as list columns. */
function printerColumns(cols: TableColumn[] | undefined): Column[] {
  if (!cols) return [];
  const out: Column[] = [];
  cols.forEach((c, i) => {
    if (OWN_PRINTER_COLUMNS.has(c.name.toLowerCase())) return;
    out.push({
      id: `printer:${c.name}`,
      header: () => c.name,
      wide: (c.priority ?? 0) > 0,
      sort: (r) => {
        const v = r.cells?.[i];
        return typeof v === "number" || typeof v === "string" ? v : undefined;
      },
      text: (r) => printerCellText(r.cells?.[i]),
      cell: (r) => <PrinterCell column={c} value={r.cells?.[i]} />,
      align: c.type === "integer" || c.type === "number" ? "end" : undefined,
      width: printerWidth(c),
    });
  });
  return out;
}

export default function ResourceListPage({ kindName }: { kindName: string }) {
  const registry = useKindRegistry();
  const kind = registry.resolve(kindName);
  const navigate = useNavigate();

  // Short names and kind names (po, Pod) go to the canonical address.
  useEffect(() => {
    if (kind && kind.id !== kindName) void navigate({ pathname: listHref(kind), search: window.location.search }, { replace: true });
  }, [kind, kindName, navigate]);

  if (!kind) return <UnknownKind kindName={kindName} />;
  return <KindList key={kind.id} kind={kind} />;
}

const KindList = memo(function KindList({ kind }: { kind: KindDef }) {
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  const context = useAppStore((s) => s.currentContext);
  const namespace = kind.namespaced && currentNamespace !== "all" ? currentNamespace : "";
  // The box shows every keystroke; the address (and a -l selector, which the
  // server applies) follows once typing rests.
  const { draft: query, setDraft: setQuery, committed: committedQuery } = useDraftSearchParam("q");
  // ?sort=-cpu opens the list sorted (here by CPU, highest first); a header click takes over.
  const [sortParam, setSortParam] = useSearchParam("sort");
  const [problemsParam, setProblemsParam] = useSearchParam("problems");
  const problemsOnly = problemsParam === "1";
  // ?fold=<key>, from Open the list: a row of Needs attention for several
  // alike objects, whose objects the list shows. By their names, the
  // address was 8 to 46 KB.
  const [foldParam, setFoldParam] = useSearchParam("fold");
  const filter = useMemo(() => parseFilter(query), [query]);
  const labelSelector = useMemo(() => parseFilter(committedQuery).selector ?? "", [committedQuery]);
  useEffect(() => rememberListKind(kind.id), [kind.id]);
  // Esc on one of its objects comes back to the list as it was.
  useEffect(() => rememberListSearch(kind.id, { q: committedQuery, sort: sortParam, problems: problemsParam, fold: foldParam }), [kind.id, committedQuery, sortParam, problemsParam, foldParam]);

  const [prefs, setPrefs] = useState(() => loadPrefs(kind.id));
  useEffect(() => savePrefs(kind.id, prefs), [kind.id, prefs]);

  // Other clusters the user picked for lists; none by default.
  const { all: listClusters, others: otherClusters } = useListClusters();
  const multi = otherClusters.length > 0;
  const groupByCluster = useFleetStore((s) => s.groupByCluster) && multi;
  const setGroupByCluster = useFleetStore((s) => s.setGroupByCluster);
  const { data, error, live, pollMs, updatedAt, refetch, clusters: clusterStates } = useObjects(kind, { namespace, labelSelector, clusters: otherClusters });
  // On a slow API server the rows show while the first connection check is on its way.
  usePageShowsData(data !== undefined);
  // CPU and memory refresh faster while the list shows them in a visible tab.
  const visible = usePageVisible();
  const usageShown = (kind.columns ?? []).some((c) => (c.id === "cpu" || c.id === "memory") && !prefs.hidden?.includes(c.id));
  const usageInterval = usePollInterval(usageShown && visible ? USAGE_ON_SCREEN_MS : HEATMAP_POLL_INTERVAL);
  const metricsQuery = useNamespacePodMetrics(namespace || "all", kind.id === "pods", usageInterval);
  const usageFailed = kind.id === "pods" ? metricsQuery.data?.failed : undefined;
  // A namespace the list starts reading has its usage asked again too.
  useUsageAgainWhereListed(namespace || "all", kind.id === "pods" && data ? data.refused ?? [] : undefined);
  const serviceEndpoints = useServiceEndpoints(namespace, kind.id === "services");
  const nodeMetricsQuery = useNodeMetrics(kind.id === "nodes", usageInterval);
  const serviceAccountRoles = useServiceAccountRoles(kind.id === "serviceaccounts");
  const rootCause = ROOT_CAUSE_KINDS.has(kind.kind) && kind.group === "apps";
  const { data: problems, isError: problemsFailed, failureCount: problemsFailures } = useProblems(namespace || "all", rootCause || !!foldParam);
  const fold = useMemo(() => (foldParam ? problems?.data.find((p) => p.alike?.key === foldParam && p.kind === kind.kind) : undefined), [foldParam, problems?.data, kind.kind]);
  const foldNames = useMemo(() => (fold?.alike ? new Set(fold.alike.names) : undefined), [fold]);
  // Its objects aren't known until Needs attention comes; gone (or unread),
  // every object shows. A cluster that doesn't answer keeps Problems
  // trying, never failed: one failed try, or the list's own error, is unread.
  const foldState = !foldParam ? undefined : fold ? "found" : problems ? "gone" : problemsFailed || problemsFailures > 0 || !!error ? "unread" : "finding";
  // Another namespace than the fold's, picked: its Problems haven't the
  // fold, which would read as gone. The fold goes; all namespaces keep it.
  const foldNamespace = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!foldParam) foldNamespace.current = undefined;
    else if (fold) foldNamespace.current = fold.namespace ?? "";
    else if (namespace && foldNamespace.current !== undefined && namespace !== foldNamespace.current) setFoldParam("");
  }, [foldParam, fold, namespace, setFoldParam]);
  const listData = useMemo<ListData>(
    () => ({ podMetrics: metricsQuery.data, nodeMetrics: nodeMetricsQuery.data, serviceAccountRoles, serviceEndpoints }),
    [metricsQuery.data, nodeMetricsQuery.data, serviceAccountRoles, serviceEndpoints],
  );
  // Another cluster's rows read that cluster's usage and problems, never the current one's.
  const otherUsage = useOtherClustersUsage(kind.id === "pods" ? "pods" : kind.id === "nodes" ? "nodes" : undefined, otherClusters, namespace || "all", usageInterval);
  const otherProblems = useOtherClustersProblems(otherClusters, namespace || "all", rootCause && multi);
  const otherData = useMemo(
    () => (multi ? (r: Row) => (isOtherCluster(r, context) ? otherUsage.get(r.cluster) ?? NO_DATA : undefined) : undefined),
    [multi, context, otherUsage],
  );
  const dataFor = useMemo(() => (otherData ? (r: Row) => otherData(r) ?? listData : listData), [otherData, listData]);
  const rowData = useCallback((r: Row) => (typeof dataFor === "function" ? dataFor(r) : dataFor), [dataFor]);
  const allProblems = useMemo(() => (multi
    ? [...(problems?.data ?? []).map((p) => ({ ...p, cluster: context })), ...otherProblems.flatMap((o) => o.data?.data ?? [])]
    : problems?.data), [multi, problems?.data, otherProblems, context]);
  const sort = useMemo<SortState>(
    () => (sortParam ? { column: sortParam.replace(/^-/, ""), dir: sortParam.startsWith("-") ? "desc" : "asc" } : prefs.sort ?? kind.defaultSort ?? { column: "name", dir: "asc" }),
    [sortParam, prefs.sort, kind.defaultSort],
  );

  const { data: extensions } = useExtensions();
  const allColumns = useMemo(
    () => {
      // The file's columns for any cluster the list shows; each row has a value where its own cluster matches.
      const here = new Set(listClusters.flatMap((c) => columnsFor(extensions, kind, c)));
      const cols = (extensions?.columns ?? []).filter((c) => here.has(c));
      return [...(kind.columns ?? printerColumns(data?.columns)), ...extensionColumns(cols, kind, context)];
    },
    [kind, data?.columns, extensions, context, listClusters],
  );
  // The file's actions this kind may have on the clusters the list shows; each row's menu keeps the ones its cluster, namespace and labels match.
  const extensionActions = useMemo(() => {
    const here = new Set(listClusters.flatMap((c) => actionsForKind(extensions, kind, c)));
    return (extensions?.actions ?? []).filter((a) => here.has(a));
  }, [extensions, kind, listClusters]);
  const { data: clusterInfo } = useClusterInfo();
  const localShell = clusterInfo?.localShellEnabled === true;
  const localShellOff = clusterInfo?.localShellOff;
  const rows = useMemo(() => (rootCause ? withRootCause(data?.rows, allProblems, kind.kind) : data?.rows), [rootCause, data?.rows, allProblems, kind.kind]);
  // CPU and memory go while no row has any, as on a cluster without
  // metrics-server, but stay while this cluster's usage is on its way (the
  // first read, or another namespace's), so they don't come and go as it arrives.
  const usageQuery = kind.id === "pods" ? metricsQuery : kind.id === "nodes" ? nodeMetricsQuery : undefined;
  const usageReading = !!usageQuery?.isFetching && (usageQuery.isPending || usageQuery.isPlaceholderData);
  const visibleColumns = useMemo(
    () => allColumns.filter((c) => {
      if (c.wide ? !prefs.wide?.includes(c.id) : prefs.hidden?.includes(c.id)) return false;
      if (usageReading && (c.id === "cpu" || c.id === "memory")) return true;
      return !c.hideEmpty || !!rows?.some((r) => c.sort?.(r, rowData(r)) !== undefined && c.sort?.(r, rowData(r)) !== "");
    }),
    [allColumns, prefs.wide, prefs.hidden, rows, rowData, usageReading],
  );

  // The server's verdict, or the kind's own: an event that isn't Normal.
  const needs = useCallback((r: Row) => needsAttention(r.summary) || !!kind.attention?.(r), [kind]);
  const attention = useMemo(() => rows?.filter(needs).length ?? 0, [rows, needs]);
  const showStatus = useMemo(() => !!rows?.some((r) => r.summary?.state), [rows]);
  // Sorted when the rows or the order change, not on every filter keystroke;
  // filtering keeps that order.
  const sorted = useMemo(() => {
    const list = sortRows(rows ?? [], sort, allColumns, dataFor, kind.primary);
    return groupByCluster ? byCluster(list, listClusters) : list;
  }, [rows, sort, allColumns, dataFor, kind.primary, groupByCluster, listClusters]);
  // Each row's searchable text, kept until the row or the columns change, so
  // a keystroke only compares strings.
  const textOf = useMemo(() => rowTextCache(visibleColumns, dataFor, kind.primary, kind.kind), [visibleColumns, dataFor, kind.primary, kind.kind]);
  const shown = useMemo(() => {
    let list = sorted;
    if (foldState === "finding") return [];
    if (fold && foldNames) list = list.filter((r) => foldNames.has(r.obj.metadata.name) && (r.obj.metadata.namespace ?? "") === (fold.namespace ?? "") && !isOtherCluster(r, context));
    if (problemsOnly) list = list.filter(needs);
    if (filter.terms.length) list = list.filter((r) => matchesFilter(r, filter.terms, textOf(r), kind.primary ? kind.primary.text(r) : r.obj.metadata.name));
    return list;
  }, [sorted, foldState, fold, foldNames, context, problemsOnly, needs, filter.terms, textOf, kind.primary]);
  const shownRef = useRef(shown);
  useLayoutEffect(() => { shownRef.current = shown; }, [shown]);

  // Back to the kind's own order, from the line over rows sorted by a column the list doesn't show.
  const defaultSort = kind.defaultSort ?? { column: "name", dir: "asc" };
  const ownOrder = sort.column === defaultSort.column && sort.dir === defaultSort.dir;
  const clearSort = useCallback(() => {
    setPrefs((p) => ({ ...p, sort: undefined }));
    if (sortParam) setSortParam("");
  }, [sortParam, setSortParam]);
  const onSort = useCallback((column: string) => {
    const firstDir = sortsDescFirst(column, allColumns) ? "desc" : "asc";
    const dir = sort.column === column ? (sort.dir === "asc" ? "desc" : "asc") : firstDir;
    setPrefs((p) => ({ ...p, sort: { column, dir } }));
    if (sortParam) setSortParam("");
  }, [sort, sortParam, setSortParam, allColumns]);

  const toggleColumn = useCallback((id: string) => {
    const c = allColumns.find((col) => col.id === id);
    if (!c) return;
    setPrefs((p) => {
      if (c.wide) {
        const wide = new Set(p.wide ?? []);
        if (wide.has(c.id)) wide.delete(c.id); else wide.add(c.id);
        return { ...p, wide: [...wide] };
      }
      const hidden = new Set(p.hidden ?? []);
      if (hidden.has(c.id)) hidden.delete(c.id); else hidden.add(c.id);
      return { ...p, hidden: [...hidden] };
    });
  }, [allColumns]);
  // w, as kubectl -o wide: every wide column on, or all off again.
  const wideIds = useMemo(() => allColumns.filter((c) => c.wide).map((c) => c.id), [allColumns]);
  const toggleWide = useCallback(() => {
    setPrefs((p) => ({ ...p, wide: wideIds.every((id) => p.wide?.includes(id)) ? [] : wideIds }));
  }, [wideIds]);

  // Selection survives filtering; rows that disappear drop out of it.
  const [picked, setSelected] = useState<ReadonlySet<string>>(new Set());
  const lastToggled = useRef<string | undefined>(undefined);
  const selected = useMemo<ReadonlySet<string>>(() => {
    if (!rows || picked.size === 0) return picked;
    const present = new Set(rows.map(rowKey));
    return [...picked].every((k) => present.has(k)) ? picked : new Set([...picked].filter((k) => present.has(k)));
  }, [rows, picked]);
  const selectedRows = useMemo(() => shown.filter((r) => selected.has(rowKey(r))), [shown, selected]);

  // Stable (reads the shown rows from a ref), so filtering or a watch update
  // doesn't re-render every row on screen.
  const onToggle = useCallback((row: Row, range: boolean) => {
    const key = rowKey(row);
    const keys = range ? shownRef.current.map(rowKey) : [];
    // Read now: the updater runs later, after lastToggled has moved on to this row.
    const anchor = lastToggled.current;
    setSelected((prev) => {
      const next = new Set(prev);
      if (range && anchor) {
        const [a, b] = [keys.indexOf(anchor), keys.indexOf(key)].sort((x, y) => x - y);
        if (a! >= 0) for (const k of keys.slice(a, b! + 1)) next.add(k);
      } else if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    lastToggled.current = key;
  }, []);
  const onToggleAll = useCallback(() => {
    setSelected((prev) => (shown.length > 0 && shown.every((r) => prev.has(rowKey(r))) ? new Set() : new Set(shown.map(rowKey))));
  }, [shown]);

  const [focusedKey, setFocusedKey] = useState<string>();
  const [actions, actionDialog] = useObjectActions(kind);
  const readOnly = useReadOnly();
  const filterRef = useRef<HTMLInputElement>(null);
  useFilterFocus(filterRef);
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);

  // On wide screens an object opens beside the list (?sel=namespace/name);
  // the pane follows the row the keys move to. Unsaved work in the pane
  // (lib/leave-guard) asks before another object, or none, takes its place.
  const paneEnabled = useDetailPaneEnabled();
  // A pane with unsaved work stays when the window gets too narrow for it, until the work is done.
  const paneWork = useHasLeaveGuards();
  const [sel] = useSearchParam("sel");
  const [paneTab] = useSearchParam("tab");
  const paneAt = useLatest({ sel, tab: paneTab });
  // A pane for another cluster's row waits until the app has switched to it (?ctx=).
  const [ctxParam] = useSearchParam("ctx");
  const updateParams = useUpdateSearchParams();
  const selOf = useCallback((r: Row) => (kind.namespaced ? `${r.obj.metadata.namespace ?? ""}/${r.obj.metadata.name}` : r.obj.metadata.name), [kind.namespaced]);
  const paneObject = useMemo(() => {
    if (!sel) return undefined;
    const slash = kind.namespaced ? sel.indexOf("/") : -1;
    return slash > 0 ? { namespace: sel.slice(0, slash), name: sel.slice(slash + 1) } : { namespace: undefined, name: sel };
  }, [sel, kind.namespaced]);
  // The row the keys moved to; the pane follows it once they rest. A pointer only marks a row.
  const [keyedKey, setKeyedKey] = useState<string>();
  const moveFocus = useCallback((key: string | undefined) => {
    setFocusedKey(key);
    setKeyedKey(key);
  }, []);
  // Esc from an object's page this list didn't open (a link, the palette)
  // brings the object: the cursor starts on its row, which the list scrolls
  // to. Back finds the list's own place (DataList), so it is left to that.
  const location = useLocation();
  const navigation = useNavigationType();
  const arrival = useRef(navigation === NavigationType.Pop ? undefined : listArrivalOf(location.state));
  useEffect(() => {
    const on = arrival.current;
    if (!on) return;
    if (focusedKey !== undefined) {
      arrival.current = undefined;
      return;
    }
    const row = shown.find((r) => r.obj.metadata.name === on.name && (r.obj.metadata.namespace ?? "") === on.namespace && !isOtherCluster(r, context));
    if (!row) return;
    arrival.current = undefined;
    setFocusedKey(rowKey(row));
  }, [shown, focusedKey, context]);
  const openPane = useCallback((row: Row, tab?: string, more?: Record<string, string>) => {
    setKeyedKey(undefined);
    const { sel: shownSel, tab: shownTab } = paneAt.current;
    // The same object on another tab or view keeps what that still shows.
    const same = selOf(row) === shownSel && !isOtherCluster(row, context);
    leaveThen(() => {
      updateParams((p) => {
        p.set("sel", selOf(row));
        for (const k of PANE_PARAMS) p.delete(k);
        if (tab) p.set("tab", tab);
        for (const [k, v] of Object.entries(more ?? {})) p.set(k, v);
        // Another cluster's object: the app switches to its cluster, and the list then shows it as the current one's.
        if (isOtherCluster(row, context)) p.set("ctx", row.cluster);
      }, { replace: true });
      setFocusedKey(rowKey(row));
    }, {
      to: same ? { tab: tab ?? (shownTab || "overview"), view: more?.view ?? "" } : undefined,
      // Kept: the mark goes back to the object the pane still shows.
      stay: () => {
        const shownRow = shownRef.current.find((r) => selOf(r) === shownSel && !isOtherCluster(r, context));
        if (shownRow) setFocusedKey(rowKey(shownRow));
      },
    });
  }, [updateParams, selOf, context, paneAt]);
  const closePane = useCallback(() => {
    updateParams((p) => {
      p.delete("sel");
      p.delete("tab");
      for (const k of PANE_PARAMS) p.delete(k);
    }, { replace: true });
  }, [updateParams]);
  const paneOpen = (paneEnabled || paneWork) && !!paneObject && (!ctxParam || ctxParam === context);
  // A list opened with a pane (a link, Shift-J) moves on from the object in the pane: the current cluster's.
  const paneKey = useMemo(() => (paneOpen ? rows?.find((r) => selOf(r) === sel && !isOtherCluster(r, context)) : undefined), [paneOpen, rows, selOf, sel, context]);
  const activeKey = focusedKey ?? (paneKey ? rowKey(paneKey) : undefined);
  const activeKeyRef = useLatest(activeKey);
  // A shared address with a pane, opened on a narrow screen: the object's own page.
  useEffect(() => {
    if (!paneEnabled && !paneWork && paneObject) {
      const tab = new URLSearchParams(window.location.search).get("tab") ?? undefined;
      void navigate(objectHref(kind, paneObject.namespace, paneObject.name, tab ? { tab } : undefined), { replace: true });
    }
  }, [paneEnabled, paneWork, paneObject, kind, navigate]);
  // Moving through the list with the keys moves the pane, once they rest.
  useEffect(() => {
    if (!paneOpen || !keyedKey) return;
    const row = shownRef.current.find((r) => rowKey(r) === keyedKey);
    // The pane shows the current cluster's objects; moving onto another cluster's row doesn't switch to it.
    if (!row || isOtherCluster(row, context) || selOf(row) === sel) return;
    const id = setTimeout(() => openPane(row), 150);
    return () => clearTimeout(id);
  }, [paneOpen, keyedKey, sel, selOf, openPane, context]);
  const onOpenRow = useCallback((row: Row) => openPane(row), [openPane]);

  // 0 lists every namespace and 1 to 9 the favorites: starred, then recent, as k9s's.
  const favorites = useNamespaceFavorites();
  useNamespaceKeys(favorites, kind.namespaced);

  const [paneWidth, setPaneWidth] = usePaneWidth();
  const splitRef = useRef<HTMLDivElement>(null);
  const [listWidth, setListWidth] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || !paneOpen) return;
    const ro = new ResizeObserver(([e]) => setListWidth(e?.contentRect.width ?? 0));
    ro.observe(el);
    return () => ro.disconnect();
  }, [paneOpen]);

  // What a row's keys and its menu do; Shift-F forwards a port of a pod, a
  // Service, or a ready pod of a workload, as in k9s.
  const [commands, forwardDialog] = useRowCommands(kind, { enabled: paneEnabled, open: openPane });

  // The row menu is built when it opens, and again as what the user may do to the row comes in.
  const buildMenu = useCallback((row: Row, access?: (need: ActionNeed) => RowAnswer) => rowMenu(row, { kind, actions, commands, extensionActions, context, localShell, localShellOff, access }), [kind, actions, commands, extensionActions, context, localShell, localShellOff]);
  const [menu, setMenu] = useState<{ row: Row; x: number; y: number }>();
  const onContextMenu = useCallback((row: Row, x: number, y: number) => {
    setFocusedKey(rowKey(row));
    setMenu({ row, x, y });
  }, []);
  // Shift+F10 and the context menu key open the focused row's menu under it.
  const menuFromKeys = useRef(0);
  const openMenuAt = useCallback((row: Row) => {
    const el = listRef.current?.querySelector("[role=row][data-focused]");
    const box = el?.getBoundingClientRect() ?? listRef.current?.getBoundingClientRect();
    menuFromKeys.current = Date.now();
    setMenu({ row, x: (box?.left ?? 0) + 48, y: box ? (el ? box.bottom : box.top + 80) : 80 });
  }, []);
  useEffect(() => {
    // The browser's own menu follows the key; this one has taken its place.
    const onNative = (e: MouseEvent) => { if (Date.now() - menuFromKeys.current < 500) e.preventDefault(); };
    document.addEventListener("contextmenu", onNative, true);
    return () => document.removeEventListener("contextmenu", onNative, true);
  }, []);

  const switchToNamespace = useCallback((row: Row) => {
    const use = actions.kindActions.find((a) => a.id === "use");
    if (use) actions.run(use, [row]);
  }, [actions]);

  useListKeyboard({
    rows: shown,
    rowKey,
    focusedKey: activeKey,
    setFocusedKey: moveFocus,
    // The list's element: with no cursor, j starts from its first row on screen, and Page Down moves its screen.
    root: listRef,
    open: (r) => commands.open(r),
    toggle: (r, range) => onToggle(r, !!range),
    clear: () => {
      if (query) setQuery("");
      else if (selected.size) setSelected(new Set());
      else if (paneOpen) leaveThen(closePane);
      else setFocusedKey(undefined);
    },
    // The kind's own keys, as in k9s: l logs, s shell (or scale), y YAML, e edit, r restart, Ctrl-D delete…
    extra: (e, row) => {
      // Sort keys, as in k9s: Shift and the column's letter; again for the other way.
      const sortBy = !e.ctrlKey && !e.metaKey ? SORT_KEYS[e.key] : undefined;
      if (sortBy && (sortBy === "name" || sortBy === "age" || (sortBy === "status" && showStatus) || allColumns.some((c) => c.id === sortBy))) {
        e.preventDefault();
        onSort(sortBy);
        return true;
      }
      if (!e.ctrlKey && !e.metaKey && (e.key === "z" || (e.key === "w" && wideIds.length > 0))) {
        e.preventDefault();
        if (e.key === "z") setProblemsParam(problemsOnly ? "" : "1");
        else toggleWide();
        return true;
      }
      if (!row) return false;
      const many = selectedRows.length ? selectedRows : [row];
      if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
        e.preventDefault();
        openMenuAt(row);
        return true;
      }
      // Never Ctrl-W: that closes the browser's tab.
      if (e.ctrlKey || e.metaKey) {
        if (e.ctrlKey && e.key === "d") {
          e.preventDefault();
          void actions.remove(many);
          return true;
        }
        // ⌘/Ctrl-Enter on a namespace opens its page; Enter switches to it.
        if (e.key === "Enter" && kind.id === "namespaces") {
          e.preventDefault();
          commands.open(row);
          return true;
        }
        return false;
      }
      const pod = kind.kind === "Pod" && !kind.group;
      switch (e.key) {
        case "Enter":
          // Another cluster's namespace opens there: its namespace isn't one of this cluster's.
          if (kind.id !== "namespaces" || isOtherCluster(row, context)) return false;
          switchToNamespace(row);
          break;
        case "l": if (!actions.can.logs) return false; commands.show(row, "logs"); break;
        case "L": if (!actions.can.logs) return false; commands.dockLogs(row); break;
        case "E": commands.dockYaml(row); break;
        case "p": if (!actions.can.logs || !pod) return false; commands.show(row, "logs", { previous: "1" }); break;
        case "s":
          if (!pod) return runKey(e, many);
          if (actions.canShell(row)) commands.show(row, "shell");
          else if (actions.can.shell) kubeToast.info(t("resourceList.shellFinished", { name: row.obj.metadata.name }));
          else return false;
          break;
        case "y": commands.show(row, "yaml"); break;
        case "e": commands.show(row, "yaml", actions.may(row, "delete") ? { view: "edit" } : undefined); break;
        case "d": commands.show(row, "yaml", { view: "describe" }); break;
        case "F": if (!commands.canForward(row)) return false; commands.forward(row); break;
        case "J": if (!commands.owner(row)) return false; commands.goToOwner(row); break;
        case "x": if (!commands.canRevealValues(row)) return false; commands.show(row, "overview", { reveal: "1" }); break;
        case "r": if (!many.some((r) => actions.may(r, "restart"))) return false; void actions.restart(many); break;
        case "c": copyText(row.obj.metadata.name); break;
        default: return runKey(e, many);
      }
      e.preventDefault();
      return true;
    },
  });

  /** A kind action on its key (s scales, t runs a CronJob, Shift-K kills a pod), for the rows it applies to. */
  function runKey(e: KeyboardEvent, rows: Row[]): boolean {
    const action = actions.actionsFor(rows).find((a) => a.key === e.key);
    if (!action) return false;
    e.preventDefault();
    actions.run(action, rows);
    return true;
  }

  // The extensions file's keys act on the row the keyboard is on, after the list's own keys.
  const focusedRow = useMemo(() => (activeKey ? shown.find((r) => rowKey(r) === activeKey) : undefined), [shown, activeKey]);
  useExtensionActionKeys(kind, focusedRow?.obj, "lists", true, focusedRow?.cluster);

  // RBAC refused the list; not Act As or a pasted token, which the error panel names.
  const forbidden = error instanceof ApiError && error.status === 403 && !refusedIdentity(error);
  const mobile = useIsMobile();
  const compact = mobile || (paneOpen && listWidth > 0 && listWidth < NARROW_LIST);
  const label = kind.label();
  const total = rows?.length ?? 0;
  const chips = useMemo(() => filterChips(filter.modes, filter.selector, filter.selectorError), [filter]);
  // Until the first answer the count is unknown, not 0.
  const loading = (!data && !error) || foldState === "finding";
  const countKnown = !!data;
  const [noRoom, setNoRoom] = useState<readonly string[]>([]);

  // A list of several clusters: each row opens its object on its cluster, and grouped rows get a heading per cluster.
  const rowHref = useMemo(() => (multi
    ? (r: Row) => (isOtherCluster(r, context) ? withCluster(objectHref(kind, r.obj.metadata.namespace, r.obj.metadata.name), r.cluster) : undefined)
    : undefined), [multi, context, kind]);
  // And the links in its cells (an owner, a node, a Service, an event's object) open there too.
  const rowCluster = useMemo(() => (multi ? (r: Row) => (isOtherCluster(r, context) ? r.cluster : undefined) : undefined), [multi, context]);
  // A cluster that doesn't answer takes a while to fail its list; the health check knows sooner.
  const { data: health } = useContextsHealth(multi);
  const down = useMemo(() => new Set(otherClusters.filter((c) => health?.[c] && answeredDown(health[c]) && !health[c].notChecked)), [otherClusters, health]);
  // Live when every cluster that answers is: one that doesn't has nothing to be live about.
  const allLive = clusterStates ? clusterStates.every((c) => c.live || !!c.error || down.has(c.cluster)) : live;
  const groups = useMemo<DataListGroups<Row> | undefined>(() => {
    if (!groupByCluster) return undefined;
    const states = new Map(clusterStates?.map((c) => [c.cluster, c]));
    return {
      key: (r) => r.cluster ?? context,
      heading: (cluster, count) => <ClusterHeading cluster={cluster} rows={count} current={cluster === context} state={states.get(cluster)} />,
    };
  }, [groupByCluster, clusterStates, context]);

  // A cluster-wide kind has no namespace to pick instead.
  const empty = forbidden && !data ? (
    kind.namespaced ? (
      <ListMessage
        title={t("resourceList.forbiddenTitle", { kind: label, namespace: namespace || t("resourceList.anyNamespace") })}
        body={t("resourceList.forbiddenBody")}
      />
    ) : (
      <ListMessage title={t("resourceList.forbiddenClusterTitle", { kind: label })} body={t("resourceList.forbiddenClusterBody", { kind: label })} />
    )
  ) : total === 0 && !labelSelector ? (
    <ListMessage
      title={namespace ? t("resourceList.noneInNamespace", { kind: label, namespace }) : t("resourceList.none", { kind: label })}
      action={namespace ? <Button size="sm" onClick={() => setCurrentNamespace("all")}>{t("resourceList.allNamespaces")}</Button> : undefined}
    />
  ) : (
    <ListMessage
      title={problemsOnly && !query ? t("resourceList.noProblems", { kind: label }) : t("resourceList.noMatch", { query })}
      action={<Button size="sm" onClick={() => { setQuery(""); setProblemsParam(""); setFoldParam(""); }}>{t("resourceList.clearFilter")}</Button>}
    />
  );

  return (
    <ListDataContext value={listData}>
      <div ref={splitRef} className="flex h-full min-h-0">
      <div ref={listRef} className="flex min-w-0 flex-1 flex-col gap-3">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <kind.icon className="size-5 text-content-secondary" aria-hidden />
          <h1 className="text-lg font-semibold text-content">{label}</h1>
          {countKnown ? <ListCount shown={total} total={total} className="text-sm text-content-secondary" /> : loading && <span className="kg-skeleton inline-block h-3.5 w-16" aria-hidden />}
          {attention > 0 && (
            <button
              type="button"
              onClick={() => setProblemsParam(problemsOnly ? "" : "1")}
              aria-pressed={problemsOnly}
              aria-keyshortcuts="z"
              title={t("resourceList.needAttentionKey")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs",
                problemsOnly ? "border-status-warning bg-status-warning-muted text-status-warning" : "border-border text-status-warning hover:border-status-warning",
              )}
            >
              <AlertTriangle className="size-3.5" aria-hidden />
              {t("resourceList.needAttention", { count: attention })}
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {!mobile && (
              <ColumnPicker
                columns={allColumns.map((c) => ({ id: c.id, label: c.header(), shown: visibleColumns.includes(c), note: noRoom.includes(c.id) ? t("dataList.noRoom") : c.wide ? t("resourceList.wide") : undefined }))}
                onToggle={toggleColumn}
              />
            )}
            {!mobile && (
              <DropdownMenu
                align="end"
                portal
                items={() => [
                  { label: t("resourceList.export.csv", { count: shown.length }), icon: <Download className="size-3.5" />, onClick: () => exportCsv(kind, shown, { namespace: kind.namespaced && !namespace, status: showStatus, columns: visibleColumns, data: dataFor }), disabled: shown.length === 0 },
                  { label: selectedRows.length ? t("resourceList.export.yamlSelected", { count: selectedRows.length }) : t("resourceList.export.yamlNone"), icon: <FileCode className="size-3.5" />, onClick: () => exportYaml(kind, selectedRows), disabled: selectedRows.length === 0 },
                ]}
                trigger={
                  <button type="button" className="kg-btn-ghost min-h-7 gap-1.5 px-2.5 py-0 text-xs" disabled={total === 0}>
                    <Download className="size-4" aria-hidden />
                    {t("resourceList.export.button")}
                  </button>
                }
              />
            )}
            {createEmphasis(kind) !== "none" && !readOnly && <CreateButton kind={kind} namespace={namespace} onCreate={() => setCreating(true)} />}
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-2">
          <FilterInput
            inputRef={filterRef}
            value={query}
            onChange={setQuery}
            placeholder={t("resourceList.filterSyntax")}
            label={t("resourceList.filterLabel", { kind: label })}
            help={t("resourceList.filter.help")}
            chips={chips}
            onLeave={() => seekFirstMatch({ root: () => listRef.current, rows: () => shownRef.current, rowKey, focusedKey: () => activeKeyRef.current, setFocusedKey: moveFocus })}
          />
          {kind.namespaced && <NamespaceChips favorites={favorites} current={currentNamespace} onPick={setCurrentNamespace} className="max-w-full" />}
        </div>

        {/* Allowed namespaces the list couldn't list, so the count isn't read as all of them, and those whose usage it couldn't read. */}
        {(data?.refused?.length || data?.failed?.length || usageFailed?.length) ? (
          <p className="text-xs text-content-tertiary">
            {[
              data?.refused?.length && t("resourceList.refusedIn", { count: data.refused.length, kind: label, namespaces: joinWords(data.refused) }),
              data?.failed?.length && t("resourceList.unlistedIn", { count: data.failed.length, kind: label, namespaces: joinWords(data.failed) }),
              usageFailed?.length && t("resourceList.usageUnreadIn", { namespaces: joinWords(usageFailed) }),
            ].filter(Boolean).join(sentenceGap())}
          </p>
        ) : null}
        {foldState && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface-secondary px-3 py-1.5 text-sm">
            <span role="status" className="text-content">
              {foldState === "found" && fold
                ? fold.count > (fold.alike?.names.length ?? 0)
                  ? t("resourceList.fold.showingFirst", { what: problemCountLabel(fold.summary, fold.count), shown: fold.alike?.names.length ?? 0 })
                  : t("resourceList.fold.showing", { what: problemCountLabel(fold.summary, fold.count) })
                : t(`resourceList.fold.${foldState as "gone" | "unread" | "finding"}`)}
            </span>
            <Button size="xs" onClick={() => setFoldParam("")}>{t("resourceList.fold.showAll")}</Button>
          </div>
        )}

        {clusterStates && <ClusterStrip states={clusterStates} current={context} grouped={groupByCluster} onGroup={setGroupByCluster} down={down} />}

        {selectedRows.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface-secondary px-3 py-1.5 text-sm" role="toolbar" aria-label={t("resourceList.selection")}>
            <span className="text-content">{t("resourceList.selected", { count: selectedRows.length })}</span>
            {selectedRows.some((r) => actions.may(r, "restart")) && <Button size="xs" iconLeft={<RotateCw className="size-3.5" />} onClick={() => void actions.restart(selectedRows)}>{t("resourceList.restart")}</Button>}
            {actions.actionsFor(selectedRows).filter((a) => a.bulk).map((a) => (
              <Button key={a.id} size="xs" variant={a.danger ? "danger" : undefined} iconLeft={a.icon ? <a.icon className="size-3.5" /> : undefined} onClick={() => actions.run(a, selectedRows)}>{a.label()}</Button>
            ))}
            <Button size="xs" onClick={() => copyText(selectedRows.map((r) => r.obj.metadata.name).join("\n"))}>{t("resourceList.copyNames")}</Button>
            <Button size="xs" iconLeft={<FileCode className="size-3.5" />} onClick={() => exportYaml(kind, selectedRows)}>{t("resourceList.export.yaml")}</Button>
            {selectedRows.some((r) => actions.may(r, "delete")) && <Button size="xs" variant="danger" iconLeft={<Trash2 className="size-3.5" />} onClick={() => void actions.remove(selectedRows)}>{t("resourceList.delete")}</Button>}
            <button type="button" className="ml-auto text-xs text-content-secondary hover:text-content" onClick={() => setSelected(new Set())}>{t("resourceList.clearSelection")}</button>
          </div>
        )}

        <ResourceList
          kind={kind}
          rows={shown}
          columns={visibleColumns}
          showNamespace={kind.namespaced && !namespace}
          showStatus={showStatus}
          sort={sort}
          onSort={onSort}
          sortLabel={allColumns.find((c) => c.id === sort.column)?.header()}
          onClearSort={ownOrder ? undefined : clearSort}
          // The filter's text and z pick the rows.
          filterKey={`${query}\n${problemsOnly ? "z" : ""}`}
          selected={selected}
          onToggle={onToggle}
          onToggleAll={onToggleAll}
          focusedKey={activeKey}
          onFocus={setFocusedKey}
          actions={actions}
          empty={empty}
          loading={loading}
          // With several clusters, one's error is in the strip over the rows the others gave.
          error={error && !(forbidden && !data) && !(multi && data) ? { error, onRetry: refetch, updatedAt } : undefined}
          onHiddenColumns={setNoRoom}
          onOpenRow={paneEnabled ? onOpenRow : undefined}
          besidePane={paneOpen}
          compact={compact}
          rowMenu={buildMenu}
          onContextMenu={onContextMenu}
          showCluster={multi}
          groups={groups}
          otherData={otherData}
          rowHref={rowHref}
          rowCluster={rowCluster}
        />

        {countKnown && (
          <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-content-tertiary">
            <ListCount shown={shown.length} total={total} />
            {!isDemoMode() && (
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className={cn("size-1.5 rounded-full", allLive ? "bg-status-success" : "bg-content-tertiary")} />
                {allLive ? t("resourceList.live") : pollMs ? t("resourceList.notLiveEvery", { seconds: Math.round(pollMs / 1000) }) : t("resourceList.notLivePaused")}
              </span>
            )}
            <span className="ml-auto hidden md:inline">{keyHints(kind, paneOpen)}</span>
          </footer>
        )}
      </div>
      {paneOpen && paneObject && (
        <>
          <PaneSplitter width={paneWidth} onWidth={setPaneWidth} container={splitRef} />
          <DetailPane kind={kind} namespace={paneObject.namespace} name={paneObject.name} width={paneWidth} onWidth={setPaneWidth} onClose={closePane} />
        </>
      )}
      </div>
      {menu && <RowMenuAt kind={kind} {...menu} build={buildMenu} onClose={() => setMenu(undefined)} />}
      {actionDialog}
      {creating && (
        <Suspense fallback={null}>
          <CreateResourceDialog open onClose={() => setCreating(false)} initialTemplateKey={kind.id} />
        </Suspense>
      )}
      {forwardDialog}
    </ListDataContext>
  );
});

/** A row's menu at the pointer or under the row, asking what the user may do to it while it is open. */
function RowMenuAt({ kind, row, x, y, build, onClose }: { kind: KindDef; row: Row; x: number; y: number; build: (row: Row, access: (need: ActionNeed) => RowAnswer) => MenuEntry[]; onClose: () => void }) {
  const access = useRowAccess(kind, row);
  return <RowContextMenu x={x} y={y} label={t("resourceList.menu.label", { name: row.obj.metadata.name })} entries={build(row, access)} onClose={onClose} />;
}

/**
 * Create, for a kind the user may create in the namespace the dialog
 * starts in; otherwise disabled, saying why.
 */
function CreateButton({ kind, namespace, onCreate }: { kind: KindDef; namespace: string; onCreate: () => void }) {
  // Primary only where people write the objects by hand (kinds/create).
  const variant = createEmphasis(kind) === "primary" ? "primary" : "default";
  const allowed = useAllowedNamespaces();
  const target = kind.namespaced ? namespace || allowed[0] || "default" : "";
  const answer = useCanIResult({ verb: "create", resource: kind.resource, group: kind.group, namespace: target });
  const denied = answer?.allowed === false;
  const button = (
    <Button
      size="sm"
      variant={variant}
      iconLeft={<Plus className="size-4" />}
      onClick={denied ? undefined : onCreate}
      aria-disabled={denied || undefined}
      className={cn(denied && "cursor-not-allowed opacity-50")}
    >
      {t("resourceList.create")}
    </Button>
  );
  if (!denied) return button;
  const why = answer.readOnly
    ? t("permissionGate.readOnly")
    : target ? t("resourceList.createDenied", { kinds: kind.label(), namespace: target }) : t("resourceList.createDeniedCluster", { kinds: kind.label() });
  return <Tooltip placement="bottom-end" content={answer.requiredBinding ? `${why}\n\n${answer.requiredBinding}` : why}>{button}</Tooltip>;
}

/** The footer's key hints, leaving out logs and shell for kinds that have neither. */
function keyHints(kind: KindDef, pane: boolean): string {
  const keys = ["move", "open", kind.features.logs && "logs", kind.features.shell && "shell", "yaml", "select", "filter", "menuKey", pane && "closePane", "more"].filter(Boolean);
  return keys.map((k) => t(`resourceList.hints.${k}`, { key: keyHere("Shift-F10") })).join(" · ");
}
