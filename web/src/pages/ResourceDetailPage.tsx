// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ResourceDetailPage - Universal resource detail view.
 *
 * Tabs (Overview, Logs, Shell, YAML, Events, History) that adapt to the
 * resource kind. Supports inline YAML editing, scale/restart/rollback/delete
 * operations, port forwarding, the keys of its list (l s y d e F r, Ctrl-D,
 * 1-9 for the tabs, Esc or Backspace up to the list) and recent resource
 * tracking.
 */
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { dump } from "js-yaml";
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpCircle,
  Bug,
  ChevronLeft,
  Clock,
  Columns2,
  GitBranch,
  Info,
  LogOut,
  Maximize2,
  PanelBottomOpen,
  PauseCircle,
  Play,
  PlayCircle,
  RotateCcw,
  Server,
  TerminalSquare,
  Trash2,
  X,
} from "lucide-react";
import { type ComponentProps, lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, type Path, useLocation, useNavigate, useParams, useSearchParams } from "react-router";

import { ResourceChanges } from "@/components/changes/ResourceChanges";
import { type AnyKubeResource, EventsTab, OverviewTab } from "@/components/detail";
import { AskAgentButton } from "@/components/detail/AskAgentButton";
import { CopyForAiButton } from "@/components/detail/CopyForAiButton";
import { DescribeView } from "@/components/detail/DescribeView";
import { type ActionRefusal, type DetailAction, DetailHeader } from "@/components/detail/DetailHeader";
import { type DetailKey, KEY_HINTS, useDetailKeys } from "@/components/detail/detailKeys";
import { DrillableNamespace, DrillableNode } from "@/components/detail/DrillableLink";
import { GitOpsOwnershipBanner } from "@/components/detail/GitOpsOwnershipBanner";
import { GoneBanner } from "@/components/detail/GoneBanner";
import { LeaveGuardContext, type RegisterLeaveGuard, useLeaveGuard } from "@/components/detail/leaveGuard";
import { ProblemBanner } from "@/components/detail/ProblemBanner";
import { RollbackDialog } from "@/components/detail/RollbackDialog";
import { useTabFocusKept } from "@/components/detail/useTabFocusKept";
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { PortForwardDialog } from "@/components/dialogs/PortForwardDialog";
import { clearDraft, yamlDraftKey } from "@/components/editor/yamlDrafts";
import { type ApplyResult, type DryRunOutcome, YamlEditor } from "@/components/editor/YamlEditor";
import { YamlSymbolOutline } from "@/components/editor/YamlSymbolOutline";
import { useExtensionActionKeys } from "@/components/extensions/useExtensionActionKeys";
import { Breadcrumb } from "@/components/layout/Breadcrumb";
import { WORKLOAD_LOG_KINDS } from "@/components/logs/workload-log-kinds";
import { NodeAllocationPanel } from "@/components/NodeAllocationPanel";
import { kubeToast } from "@/components/notifications/Toast";
import { deleteObjects } from "@/components/resource-list/deleteObjects";
import { ExtensionActionsMenu } from "@/components/resource-list/ExtensionActionsMenu";
import { isListEntry, listAfterGonePath, type ListArrival, listReturnPath } from "@/components/resource-list/lastListKind";
import { ScaleDialog } from "@/components/resource-list/ScaleDialog";
import { KubectlCommandBar } from "@/components/resources/KubectlCommandBar";
import { PodFileBrowser } from "@/components/resources/PodFileBrowser";
import { ResourceDiffViewer } from "@/components/resources/ResourceDiffViewer";
import { detectResourceReferences, ResourcePeekView } from "@/components/resources/ResourcePeekView";
import { SectionErrorBoundary } from "@/components/shared/ErrorBoundary";
import { PageSyncStatus } from "@/components/shared/PageSyncStatus";
import { QueryError } from "@/components/shared/QueryError";
import { DebugContainerDialog, type DebugPod } from "@/components/terminal/DebugContainerDialog";
import { openInDockFromKeys } from "@/components/terminal/dockFocus";
import { Kbd, Tooltip } from "@/components/ui";
import { Button, Select, TabBar, ViewSwitch } from "@/components/ui";
import { useHealthCheck, usePageShowsData } from "@/hooks/cluster/useHealthCheck";
import { kubeRetry, useClusterInfo } from "@/hooks/kube-query";
import { RECORDED_KINDS } from "@/hooks/observability/useChanges";
import { portForwardTarget, usePortForwardAvailable } from "@/hooks/operations/usePortForwards";
import { useXray } from "@/hooks/resources/useXray";
import { useObjectAccess } from "@/hooks/security/useObjectAccess";
import { askPermission, useReadOnly } from "@/hooks/security/usePermissions";
import { previousEntry } from "@/hooks/ui/useHistoryTrail";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useLatest } from "@/hooks/useLatest";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { t } from "@/i18n";
import { listHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { stateLabel, TONE_DOT, TONE_TEXT } from "@/kinds/status";
import type { KindDef, KubeObject, Row, Summary } from "@/kinds/types";
import { isOtherClusterList } from "@/kinds/useObjects";
import { useObjectWatch } from "@/kinds/useObjectWatch";
import { apiClient, ApiError, P } from "@/lib/api";
import { gitopsNote, gitopsOwner } from "@/lib/change-guard";
import { clusterIfMoved, currentClusterMarks, useClusterMarks } from "@/lib/cluster-marks";
import { DETAIL_POLL_INTERVAL, DETAIL_WATCH_FALLBACK } from "@/lib/constants";
import { formatDateTime } from "@/lib/date-format";
import { detailQueryKey, summaryQueryKey } from "@/lib/detail-key";
import { toastJobStarted } from "@/lib/job-started";
import { apiKindOf, deletionWait, eventsUID, holdingFinalizers, immutableNote } from "@/lib/kube-objects";
import { leaveThen, leaveWithoutAsking, type PagePlace, setLeaveGuard } from "@/lib/leave-guard";
import { cordonNode, drainNode, uncordonNode } from "@/lib/node-drain";
import { type PageCommand, usePageCommand } from "@/lib/page-commands";
import { markPending } from "@/lib/pending-rollouts";
import { type PodLike, podStatus, podSummary } from "@/lib/pod-status";
import { debuggerReadsTargetFiles, debuggerTarget, shellOrDebugger, TARGET_ROOT } from "@/lib/terminal/debug-container";
import { dockObject } from "@/lib/terminal/dock";
import { useKnownNoShell } from "@/lib/terminal/no-shell";
import { deleteUndoSnapshot, type UndoObject } from "@/lib/undo";
import { holdUnload } from "@/lib/unload-guard";
import { cn, formatAge, kindToRouteSection, parseResourceStatus, pluralizeKind } from "@/lib/utils";
import { daemonSetStatus, deploymentStatus, statefulSetStatus } from "@/lib/workload-status";
import { dryRunError, type EditConflict, editConflictOf, objectYaml, rebaseEdit, sendEdit } from "@/lib/yaml-edit";
import { useAppStore } from "@/stores/appStore";
import { shellTabs, useTerminalStore } from "@/stores/terminalStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import type { Pod } from "@/types/kubernetes";
import { type KubeAction, kubeActionLabel, neededGrant, resolveAction } from "@/types/permissions";

// The log and terminal tabs load xterm and friends only when opened.
const MultiLogViewer = lazy(() => import("@/components/logs/MultiLogViewer").then((m) => ({ default: m.MultiLogViewer })));
const WorkloadLogs = lazy(() => import("@/components/logs/WorkloadLogs").then((m) => ({ default: m.WorkloadLogs })));
/** The pods a Job counts as failed or succeeded. */
const jobFinished = (job: unknown) => {
  const st = (job as { status?: { failed?: number; succeeded?: number } } | undefined)?.status;
  return (st?.failed ?? 0) + (st?.succeeded ?? 0);
};
const InlinePodTerminal = lazy(() => import("@/components/terminal/InlinePodTerminal").then((m) => ({ default: m.InlinePodTerminal })));

/** The cluster's answer for an object it doesn't have. */
function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

function TabLoading() {
  return <div className="kg-card-flat h-64 animate-pulse" role="status" aria-label={t("common.loading")} />;
}

/**
 * The object from a cached list of `plural`, if one holds it: a kind's list
 * (with the server's summary of it) or an older hook's array. Only the
 * current cluster's: a list that shows several keeps the others' lists
 * under the same prefix, and their rows name their cluster.
 */
function findInListCache(queryClient: QueryClient, plural: string, namespace: string, name: string, group = ""): { object: unknown; updatedAt: number; summary?: Summary } | undefined {
  const same = (o: { metadata?: { name?: string; namespace?: string } }) => o.metadata?.name === name && (o.metadata?.namespace ?? "") === namespace;
  for (const [key, data] of queryClient.getQueriesData<{ rows?: { obj: { metadata?: { name?: string; namespace?: string } }; summary?: Summary; cluster?: string }[] }>({ queryKey: ["objects", group, plural] })) {
    if (isOtherClusterList(key)) continue;
    const row = data?.rows?.find((r) => !r.cluster && same(r.obj));
    if (row) return { object: row.obj, updatedAt: queryClient.getQueryState(key)?.dataUpdatedAt ?? 0, summary: row.summary };
  }
  for (const [key, data] of queryClient.getQueriesData<Array<{ metadata?: { name?: string; namespace?: string } }>>({ queryKey: [plural] })) {
    if (!Array.isArray(data)) continue;
    const hit = data.find(same);
    if (hit) return { object: hit, updatedAt: queryClient.getQueryState(key)?.dataUpdatedAt ?? 0 };
  }
  return undefined;
}

const CLUSTER_SCOPED_KINDS = new Set([
  "node", "namespace", "persistentvolume", "storageclass",
  "clusterrole", "clusterrolebinding",
]);

type DetailTab = "overview" | "logs" | "shell" | "yaml" | "events" | "history" | "allocation";
const DETAIL_TAB_KEYS = ["overview", "logs", "shell", "yaml", "events", "history", "allocation"] as const;

/**
 * Tabs that were folded into others, so old links and bookmarks still land
 * in the right place: Describe and Files became views of YAML and Shell,
 * Metrics, Troubleshoot and X-ray became cards on the Overview.
 */
const FOLDED_TABS: Record<string, { tab: DetailTab; view?: string; checks?: boolean }> = {
  describe: { tab: "yaml", view: "describe" },
  terminal: { tab: "shell" },
  files: { tab: "shell", view: "files" },
  metrics: { tab: "overview" },
  xray: { tab: "overview" },
  troubleshoot: { tab: "overview", checks: true },
};

type TabGroup = "core" | "dev" | "ops";

const tabs: { key: DetailTab; label: string; group: TabGroup }[] = [
  { key: "overview", get label() { return t("resourceDetail.overview"); }, group: "core" },
  { key: "logs", get label() { return t("resourceDetail.logs"); }, group: "dev" },
  { key: "shell", get label() { return t("resourceDetail.shell"); }, group: "dev" },
  { key: "yaml", label: "YAML", group: "dev" },
  { key: "events", get label() { return t("resourceDetail.events"); }, group: "ops" },
  { key: "history", get label() { return t("resourceDetail.history"); }, group: "ops" },
  { key: "allocation", get label() { return t("resourceDetail.allocation"); }, group: "ops" },
];

/** What a /resources address resolved to, for the detail page. */
interface DetailRoute {
  /** Lowercase kind for built-in kinds ("pod"); absent for discovered kinds. */
  kind?: string;
  /** "_" for cluster-scoped objects. */
  namespace: string;
  name: string;
  group?: string;
  resource?: string;
  kindDef: KindDef;
}

/** Set when the object opens beside its list instead of on a page of its own. */
export interface DetailPane {
  onClose: () => void;
  /** Steps the pane to its next width. */
  widen: () => void;
  /** The object's own page. */
  fullHref: string;
  /** The address parameter for the tabs, "tab" unless the page around the pane has tabs of its own. */
  tabParam?: string;
}

/** Whether a one-object GET answered with an object, not a list or nothing. */
function isOneObject(obj: unknown): obj is AnyKubeResource {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const o = obj as { items?: unknown; metadata?: { name?: unknown } };
  return !Array.isArray(o.items) && typeof o.metadata?.name === "string" && o.metadata.name !== "";
}

export const ResourceDetailPage = memo(function ResourceDetailPage({ route, pane }: { route?: DetailRoute; pane?: DetailPane }) {
  const urlParams = useParams<{ kind?: string; namespace: string; name: string; group?: string; resource?: string }>();
  const params = route ?? urlParams;
  const { namespace, name } = params;
  // Custom resources open as /custom-resources/{group}/{version}/{resource}/{namespace}/{name};
  // everything else as /{section}/{kind}/{namespace}/{name}.
  const crdResource = params.resource;
  const kind = params.kind ?? (crdResource ? "customresource" : undefined);
  const apiGroup = params.group && params.group !== "_core" ? params.group : "";
  // Cluster-scoped resources have "_" (or "-") in the namespace segment of the URL.
  const resourceNamespace = namespace === "_" || namespace === "-" ? "" : (namespace ?? "");
  const tabParam = pane?.tabParam ?? "tab";
  const [activeTab, setActiveTab] = useTabSearchParam<DetailTab>(tabParam, "overview", DETAIL_TAB_KEYS);
  // In a side pane the list's l and y switch the tab under the focus.
  const tabPanelRef = useRef<HTMLDivElement>(null);
  useTabFocusKept(tabPanelRef, activeTab);
  const [view, setView] = useSearchParam("view");
  // Opened from another cluster's row (?ctx=), the page waits until the app
  // has switched there, as the pane beside a list does: until then it would
  // load the current cluster's object of that name, and open its shell.
  const [ctxParam] = useSearchParam("ctx");
  const appContext = useAppStore((s) => s.currentContext);
  const switching = !pane && !!ctxParam && ctxParam !== appContext;
  const updateParams = useUpdateSearchParams();
  const [searchParams] = useSearchParams();
  const foldedTab = FOLDED_TABS[searchParams.get(tabParam) ?? ""];
  useLayoutEffect(() => {
    if (!foldedTab) return;
    updateParams((p) => {
      if (foldedTab.tab === "overview") p.delete(tabParam); else p.set(tabParam, foldedTab.tab);
      if (foldedTab.view) p.set("view", foldedTab.view);
      if (foldedTab.checks) p.set("checks", "run");
    }, { replace: true });
  }, [foldedTab, updateParams, tabParam]);
  const navigate = useNavigate();
  const location = useLocation();
  const [showScale, setShowScale] = useState(false);
  const [showPortForward, setShowPortForward] = useState(false);
  const [showDebug, setShowDebug] = useState(false);
  const portForwardAvailable = usePortForwardAvailable();
  const [showOutline, setShowOutline] = useState(false);
  const [showLastAppliedDiff, setShowLastAppliedDiff] = useState(false);
  const [filesContainer, setFilesContainer] = useState<string>("");
  const queryClient = useQueryClient();
  const { data: clusterInfo } = useClusterInfo();
  const isMobile = useIsMobile();

  // The list the object is in, for the breadcrumbs and the way up.
  const kindDef = params === route ? route.kindDef : undefined;
  const section = useMemo(() => {
    if (kindDef) return { label: kindDef.label(), path: listHref(kindDef) };
    if (crdResource) return { label: t("resourceDetail.customResources"), path: "/resources" };
    const routeSection = kindToRouteSection(kind ?? "");
    return routeSection ? { label: routeSection.label, path: routeSection.path } : { label: t("resourceDetail.workloads"), path: "/resources/pods" };
  }, [kindDef, crdResource, kind]);
  const resolvedKind = kindDef ?? currentRegistry().resolve(crdResource ?? kind ?? "");

  // What the page's parts report (the YAML tab's edits, the values
  // editor's changes, the Files view's transfers) is kept for the whole app
  // (lib/leave-guard): leaving where it is asks first, here and wherever
  // else the page would close. A route change asks there, and the page
  // says where on it an address is: a tab and view of this page, or off it
  // for another page, this page on another cluster and, beside a list,
  // another object in the pane (on a page with tabs of its own, such as an
  // application's map, also another of its tabs).
  const pageId = useId();
  const here = useLatest(location);
  const inPane = !!pane;
  const placeOf = useCallback((to: Path): PagePlace | undefined => {
    const next = new URLSearchParams(to.search);
    const ctx = next.get("ctx");
    if (to.pathname !== here.current.pathname || (ctx && ctx !== useAppStore.getState().currentContext)) return undefined;
    if (inPane) {
      const now = new URLSearchParams(here.current.search);
      if (next.get("sel") !== now.get("sel") || (tabParam !== "tab" && next.get("tab") !== now.get("tab"))) return undefined;
    }
    const tab = next.get(tabParam) ?? "";
    const folded = FOLDED_TABS[tab];
    return {
      tab: folded?.tab ?? ((DETAIL_TAB_KEYS as readonly string[]).includes(tab) ? tab : "overview"),
      view: folded?.view ?? next.get("view") ?? "",
    };
  }, [here, inPane, tabParam]);
  const registerGuard = useCallback<RegisterLeaveGuard>((id, guard) => setLeaveGuard(id, guard && { ...guard, page: pageId, placeOf }), [pageId, placeOf]);
  const draftKey = yamlDraftKey({ cluster: appContext, group: apiGroup, resource: resolvedKind?.resource ?? crdResource ?? kind ?? "", namespace: resourceNamespace, name: name ?? "" });

  // Up to the list the object is in, as it was last shown (its filter kept);
  // beside a list, the pane closes. Esc, Backspace, the back button and the
  // pane's close; unsaved work asks first, as on any route change. Opened
  // from that list, it goes back to it, as the browser's Back does, so the
  // list keeps its scroll and cursor (as k9s's Esc does); from anywhere
  // else the list opens with its cursor on this object.
  const leave = useCallback(() => {
    if (pane) {
      pane.onClose();
      return;
    }
    const to = kindDef ? listReturnPath(kindDef.id, section.path) : section.path;
    if (isListEntry(previousEntry(), to)) void navigate(-1);
    else void navigate(to, { state: { cursorOn: { namespace: resourceNamespace, name: name ?? "" } } satisfies ListArrival });
  }, [pane, navigate, kindDef, section, resourceNamespace, name]);
  // After a delete or an eviction there is nothing left to ask about. The
  // list keeps its filter only when that shows the object, so what the
  // delete did (the object going, its replacement) is in sight.
  const leaveGone = useCallback((gone: Row | undefined) => leaveWithoutAsking(() => {
    if (pane) pane.onClose();
    else void navigate(kindDef ? listAfterGonePath(kindDef.id, section.path, gone) : section.path);
  }), [pane, navigate, kindDef, section]);

  // Track recent resources + open workspace tab
  const addRecentResource = useAppStore((s) => s.addRecentResource);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const pushUndo = useWorkspaceStore((s) => s.pushUndo);
  // A custom resource is remembered by its kind ("Addon"), as lists name it.
  const recentKind = kind === "customresource" ? (resolvedKind?.kind ?? crdResource ?? kind) : kind;
  useEffect(() => {
    if (kind && name && namespace) {
      openTab({
        title: `${name} (${kind})`,
        path: location.pathname,
        kind,
      });
    }
  }, [kind, name, namespace, openTab, location.pathname]);

  // Fetch real resource data
  const isClusterScoped = resourceNamespace === "" || (kind ? CLUSTER_SCOPED_KINDS.has(kind) : false);
  const plural = crdResource ?? (kind ? pluralizeKind(kind) : "");
  // The generic endpoints serve any type, including custom resources.
  const resourceBase = isClusterScoped
    ? `/api/v1/cluster/${P(plural)}/${P(name ?? "")}`
    : `/api/v1/namespaces/${P(resourceNamespace)}/${P(plural)}/${P(name ?? "")}`;
  const withGroup = useCallback(
    (path: string) => (apiGroup ? `${path}${path.includes("?") ? "&" : "?"}group=${encodeURIComponent(apiGroup)}` : path),
    [apiGroup],
  );
  const resourcePath = kind ? withGroup(resourceBase) : "";
  // What the user may do with this object, asked about its own namespace:
  // the namespace picker can show another one.
  const access = useObjectAccess(kind && name ? {
    group: resolvedKind?.group ?? apiGroup,
    resource: resolvedKind?.resource ?? plural,
    namespace: isClusterScoped ? "" : resourceNamespace,
    name,
    logs: kind === "pod" || !!WORKLOAD_LOG_KINDS[kind],
    exec: kind === "pod",
  } : undefined);

  // Delete is asked of the object's own resource and group, as the list's
  // row asks it, so it holds for every kind, custom resources too.
  const markedReadOnly = useClusterMarks().readOnly;
  const readOnly = useReadOnly();
  const deleteReadOnly = readOnly ? t(markedReadOnly ? "permissionGate.markedReadOnly" : "permissionGate.readOnly") : undefined;
  const deleteRefused = useMemo((): ActionRefusal | undefined => {
    const r = access.deleteRefusal;
    if (!r || r.readOnly) return undefined;
    const known = resolveAction(`${kind ?? ""}:delete` as KubeAction);
    return {
      action: known ? kubeActionLabel(known) : `delete ${r.resource}${r.group ? `.${r.group}` : ""}`,
      needs: neededGrant(r),
      reason: r.requiredBinding || r.reason || undefined,
    };
  }, [access.deleteRefusal, kind]);

  // Use watch-aware polling: if a WebSocket watch covers this resource,
  // drop to 5-minute consistency checks instead of 30s polling.
  const pluralKind = kind ? pluralizeKind(kind) : "";
  // The overview's relationship tree (same query as OverviewTab) loads with
  // the object instead of after it, so Related resources doesn't grow once
  // the page has drawn.
  // With the kind's group, as OverviewTab asks; a kind the registry doesn't know waits for the object's apiVersion there.
  useXray(activeTab === "overview" && resolvedKind ? resolvedKind.resource : "", name ?? "", resourceNamespace || undefined, resolvedKind?.group);
  const hasWatch = useAppStore((s) => {
    const ns = namespace ?? "";
    return s.activeWatchResources.has(`${pluralKind}/${ns}`) || s.activeWatchResources.has(`${pluralKind}/`);
  });
  // Kinds without such a watch watch this one object while the page is open.
  // The cache entry is the object's by group and resource: a Kustomization
  // and a GitRepository of one name are two objects.
  const objectGroup = resolvedKind?.group ?? apiGroup;
  const objectResource = resolvedKind?.resource ?? plural;
  const detailKey = useMemo(() => detailQueryKey(objectGroup, objectResource, resourceNamespace, name ?? ""), [objectGroup, objectResource, resourceNamespace, name]);
  const objectLive = useObjectWatch(route?.kindDef, resourceNamespace, name ?? "", !hasWatch && !!route?.kindDef, useCallback((rv: string | null) => {
    const shown = queryClient.getQueryData<AnyKubeResource>(detailKey);
    if (rv !== null && shown?.metadata?.resourceVersion === rv) return;
    // Reload through the API, which shapes the object for the page (a
    // Secret's values, the summary); a deleted object then shows as gone.
    void queryClient.invalidateQueries({ queryKey: detailKey, exact: true });
  }, [queryClient, detailKey]));
  const detailInterval = hasWatch || objectLive ? DETAIL_WATCH_FALLBACK : DETAIL_POLL_INTERVAL;
  // Gone from the cluster, it is asked about as often as an unwatched one:
  // a name often comes back (a StatefulSet's pod, a ConfigMap Helm applies again).
  const refetchInterval = useCallback(
    (query: { state: { error: unknown } }) => (isNotFound(query.state.error) ? DETAIL_POLL_INTERVAL : detailInterval),
    [detailInterval],
  );

  // The server's verdict comes with the object; it's kept beside the
  // object's cache entry, which watch events replace.
  const summaryKey = summaryQueryKey(objectGroup, objectResource, resourceNamespace, name ?? "");
  const { data: serverSummary } = useQuery<Summary | null>({ queryKey: summaryKey, queryFn: () => null, enabled: false, staleTime: Infinity });

  const { data: resourceData, isLoading, isFetching, isError, error: resourceError, refetch: refetchResource, dataUpdatedAt, isPlaceholderData } = useQuery<AnyKubeResource | undefined>({
    queryKey: detailKey,
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<{ data?: AnyKubeResource; summary?: Summary }>(resourcePath, { signal });
      const obj = (res?.data ?? res) as unknown;
      // A list for one object's path (a demo route without the object, a
      // proxy answering the list) is that object not being there: the page
      // says so instead of failing on a list where it reads an object.
      if (!isOneObject(obj)) throw new ApiError(404, "Not Found", { error: "not_found", message: `${name ?? ""} not found` });
      queryClient.setQueryData(summaryKey, res?.summary ?? null);
      return obj;
    },
    enabled: !!kind && !!namespace && !!name && !switching,
    staleTime: Math.min(detailInterval / 2, 30_000),
    refetchInterval,
    retry: kubeRetry,
    // Show the copy from an already loaded list while the full object loads.
    placeholderData: () => (switching ? undefined : findInListCache(queryClient, plural, resourceNamespace, name ?? "", resolvedKind?.group ?? apiGroup)?.object as AnyKubeResource | undefined),
  });
  // Recently opened keeps it with the cluster it is in, once that cluster has
  // answered with it: switching cluster on this page doesn't record it in the
  // other cluster, where it may not exist. Once per visit, not per refetch.
  const recordedVisit = useRef("");
  const answeredHere = !!resourceData && !isPlaceholderData && !switching;
  // On a slow API server the object shows while the first connection check is on its way.
  usePageShowsData(answeredHere);
  // The cluster answered 404 after the page had the object: it was deleted.
  // The page keeps what it last read and says so, nothing on it changes the
  // object, and it shows the object again once one of the name is back.
  const gone = !!resourceData && isNotFound(resourceError);
  const goneWhat = { kind: apiKindOf(resourceData) ?? resolvedKind?.kind ?? kind ?? "", name: name ?? "" };
  const goneReason = gone ? t("resourceDetail.gone.reason", goneWhat) : undefined;
  useEffect(() => {
    if (!kind || !name || !namespace || !appContext || !answeredHere) return;
    const visit = `${appContext}\n${location.pathname}`;
    if (recordedVisit.current === visit) return;
    recordedVisit.current = visit;
    addRecentResource({ cluster: appContext, kind: recentKind ?? kind, namespace, name, visitedAt: Date.now(), path: location.pathname });
  }, [kind, recentKind, namespace, name, addRecentResource, location.pathname, appContext, answeredHere]);

  // The list's copy was loaded when the list was, so the sync strip treats it
  // like loaded data instead of showing "waiting for the first data" for a
  // moment and then collapsing, which moved the whole page up.
  // A pod's copy from a list comes without the server's verdict; the same
  // rules give it here, so its problem shows with the page instead of after.
  // Until the object's own answer comes, the list's row speaks for it with
  // the server's verdict, so the header doesn't say one word and then another.
  const listSummary = isPlaceholderData ? findInListCache(queryClient, plural, resourceNamespace, name ?? "", resolvedKind?.group ?? apiGroup)?.summary : undefined;
  const summary = useMemo(
    () => serverSummary ?? listSummary ?? (kind === "pod" && resourceData ? podSummary(resourceData as PodLike) : serverSummary),
    [serverSummary, listSummary, kind, resourceData],
  );
  const shownUpdatedAt = useMemo(
    () => dataUpdatedAt || (isPlaceholderData ? findInListCache(queryClient, plural, resourceNamespace, name ?? "", resolvedKind?.group ?? apiGroup)?.updatedAt ?? 0 : 0),
    [dataUpdatedAt, isPlaceholderData, queryClient, plural, resourceNamespace, name, resolvedKind?.group, apiGroup],
  );

  const status = useMemo(() => {
    if (!resourceData) return "Unknown";
    const rd = resourceData as unknown as Record<string, Record<string, unknown>>;
    if (kind === "pod") return podStatus(resourceData as PodLike).reason;
    if (kind === "deployment") return deploymentStatus(rd);
    if (kind === "statefulset") return statefulSetStatus(rd);
    if (kind === "daemonset") return daemonSetStatus(rd);
    if (kind === "cronjob") return rd.spec?.suspend ? "Suspended" : "Active";
    if (kind === "node") {
      // As kubectl get nodes: Ready or NotReady, plus SchedulingDisabled when cordoned.
      const ready = (rd.status?.conditions as Array<{ type?: string; status?: string }> | undefined)
        ?.find((c) => c.type === "Ready")?.status === "True";
      const base = ready ? "Ready" : "NotReady";
      return rd.spec?.unschedulable ? `${base},SchedulingDisabled` : base;
    }
    if (kind === "ingress") {
      const ingresses = (rd.status?.loadBalancer as Record<string, unknown>)?.ingress as unknown[] | undefined;
      return ingresses && ingresses.length > 0 ? "" : "Pending";
    }
    if (kind === "persistentvolumeclaim") return (rd.status?.phase as string) ?? "Unknown";
    // A Service, ConfigMap or Secret has no state worth a badge.
    return "";
  }, [resourceData, kind]);
  const statusStyle = parseResourceStatus(status);
  const statusText = summary ? stateLabel(summary) : status;
  // Without the server's verdict yet, a copy from an old list says nothing
  // rather than the browser's own word for it (NotReady where the server
  // says Degraded). Servers that send no summary at all get the browser's.
  const ownStatus = isPlaceholderData ? "" : status;

  // The server returns the object with apiVersion and kind and without
  // managedFields, so it can be edited and applied back as is.
  const yamlData = useMemo(() => {
    if (!resourceData) return undefined;
    return dump(resourceData, { lineWidth: -1, noRefs: true });
  }, [resourceData]);

  const lockedNote = immutableNote(resourceData, apiKindOf(resourceData) ?? resolvedKind?.kind);

  // Detect resource references (for Peek View / Go-to-Definition).
  // The editor's text as it is now (the server's, a kept draft or the edits),
  // so the outline's and the references' lines are the editor's.
  const [editorText, setEditorText] = useState<string>();
  const outlineYaml = useDeferredValue(editorText ?? yamlData);
  const resourceRefs = useMemo(() => {
    if (!outlineYaml) return [];
    return detectResourceReferences(outlineYaml, namespace);
  }, [outlineYaml, namespace]);
  // A line to show in the editor: an outline entry's or a reference's.
  const [revealRequest, setRevealRequest] = useState<{ line: number; n: number }>();
  const revealLine = useCallback((line: number) => setRevealRequest((r) => ({ line, n: (r?.n ?? 0) + 1 })), []);

  // Extract container names for file browser selector; debug containers
  // too, through which an image without a shell has its files browsed.
  const podContainers = useMemo(() => {
    if (kind !== "pod" || !resourceData) return [];
    const rd = resourceData as unknown as { spec?: { containers?: Array<{ name: string }>; initContainers?: Array<{ name: string }>; ephemeralContainers?: Array<{ name: string }> } };
    const names: string[] = [];
    for (const c of rd.spec?.initContainers ?? []) names.push(c.name);
    for (const c of rd.spec?.containers ?? []) names.push(c.name);
    for (const c of rd.spec?.ephemeralContainers ?? []) names.push(c.name);
    return names;
  }, [resourceData, kind]);

  // A link may name the container (?container=) and, for files, where to start (?path=).
  const linkedContainer = searchParams.get("container") ?? "";
  // Until the user picks one, browse the linked container or the first
  // regular (non-init) one; one without a shell through its running debug
  // container, which sees its files under /proc/1/root.
  const linkedFilesContainer = linkedContainer && podContainers.includes(linkedContainer) ? linkedContainer : undefined;
  const firstRegular = (resourceData as unknown as { spec?: { containers?: Array<{ name: string }> } } | undefined)?.spec?.containers?.[0]?.name ?? podContainers[0] ?? "";
  const firstHasNoShell = useKnownNoShell(appContext, resourceNamespace, name ?? "", firstRegular);
  const firstRegularContainer = linkedFilesContainer
    ?? (kind === "pod" ? shellOrDebugger(resourceData as Parameters<typeof shellOrDebugger>[0], firstRegular, firstHasNoShell) : firstRegular);
  const activeFilesContainer = filesContainer || firstRegularContainer;
  // Through a debug container, Files starts at its target's root, when it may read it.
  const filesDebugPod = kind === "pod" ? (resourceData as Parameters<typeof debuggerTarget>[0]) : undefined;
  const filesTarget = debuggerTarget(filesDebugPod, activeFilesContainer);
  const filesReadsTarget = !!filesTarget && debuggerReadsTargetFiles(filesDebugPod, activeFilesContainer);
  const filesInitialPath = activeFilesContainer === linkedContainer && searchParams.get("path")
    ? searchParams.get("path") ?? undefined
    : filesReadsTarget ? TARGET_ROOT : undefined;
  // Files are read by running commands in the container, so it has to be up.
  const filesContainerRunning = useMemo(() => {
    const st = (resourceData as { status?: unknown } | undefined)?.status as { containerStatuses?: Array<{ name: string; state?: { running?: unknown } }>; initContainerStatuses?: Array<{ name: string; state?: { running?: unknown } }>; ephemeralContainerStatuses?: Array<{ name: string; state?: { running?: unknown } }> } | undefined;
    const all = [...(st?.containerStatuses ?? []), ...(st?.initContainerStatuses ?? []), ...(st?.ephemeralContainerStatuses ?? [])];
    return !!all.find((c) => c.name === activeFilesContainer)?.state?.running;
  }, [resourceData, activeFilesContainer]);

  // What kubectl apply last sent, as YAML like the live object it is diffed with.
  const lastAppliedConfig = useMemo(() => {
    if (!resourceData?.metadata?.annotations) return null;
    const raw = resourceData.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"];
    if (!raw) return null;
    try {
      return dump(JSON.parse(raw), { lineWidth: -1, noRefs: true });
    } catch {
      return null;
    }
  }, [resourceData]);

  const invalidateResource = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: detailKey, exact: true });
    void queryClient.invalidateQueries({ queryKey: ["pods"] });
    void queryClient.invalidateQueries({ queryKey: ["deployments"] });
  }, [queryClient, detailKey]);

  const handleRestart = useCallback(async () => {
    // On the cluster it was asked on, whichever the tab shows by the time it is confirmed.
    const cluster = useAppStore.getState().currentContext || undefined;
    // The same words as the lists' restart (confirmRestart), but a
    // StatefulSet that updates on delete replaces no pod by itself.
    const onDelete = (resourceData as { spec?: { updateStrategy?: { type?: string } } } | undefined)?.spec?.updateStrategy?.type === "OnDelete";
    const confirmed = await confirm({
      title: t("resourceList.restartOne", { kind: resolvedKind?.kind ?? kind, name }),
      description: t(onDelete ? "resourceList.restartOnDeleteBody" : "resourceList.restartBody", { names: name }),
      confirmLabel: t("resourceList.restart"),
      variant: "warning",
      guard: {},
    });
    if (!confirmed) return;
    // The Rollout card counts the pods being replaced until the status catches up.
    const generation = (resourceData?.metadata as { generation?: number } | undefined)?.generation ?? 0;
    const replicas = (resourceData as { spec?: { replicas?: number } } | undefined)?.spec?.replicas ?? 1;
    try {
      await apiClient.post(`/api/v1/namespaces/${P(namespace)}/${P(pluralizeKind(kind ?? ""))}/${P(name)}/restart`, undefined, { cluster: clusterIfMoved(cluster) });
      // A DaemonSet has no replica count; its page shows no rollout card.
      if (resolvedKind && kind !== "daemonset") markPending(resolvedKind.kind, resourceNamespace, name ?? "", { action: "restart", replicas, generation });
      invalidateResource();
      kubeToast.success(t("resourceList.restarted", { count: 1, name }));
    } catch (e: unknown) {
      kubeToast.apiError(t("resourceList.restartFailed", { count: 1, name }), e);
    }
  }, [namespace, kind, name, invalidateResource, resourceData, resolvedKind, resourceNamespace]);

  // The list's delete dialog (grace period, cascade, what goes with it);
  // here it can be undone, for the kinds that come back from their YAML
  // (lib/undo). The others get the list's "deleted" toast.
  const objectRow = useMemo(() => (resourceData ? [{ obj: resourceData as unknown as KubeObject, summary: summary ?? undefined }] : []), [resourceData, summary]);
  const handleDelete = useCallback(async () => {
    if (!resolvedKind || objectRow.length === 0) return;
    const snapshot = deleteUndoSnapshot(resolvedKind.kind, resourceData && {
      apiVersion: resolvedKind.group ? `${resolvedKind.group}/${resolvedKind.version}` : resolvedKind.version,
      kind: resolvedKind.kind,
      ...(resourceData as unknown as UndoObject),
    });
    // deleteObjects deletes on the cluster the dialog opened on; Undo puts it back there.
    const cluster = useAppStore.getState().currentContext;
    if (!(await deleteObjects(resolvedKind, objectRow, { toast: !snapshot, undoable: !!snapshot }))) return;
    if (snapshot) pushUndo({ action: "delete", resourceKind: kind ?? "", resourceName: name ?? "", namespace: namespace ?? "", cluster, snapshot, objectPath: resourcePath });
    // Its finalizers keep it, Terminating, until they are removed: the page says what it waits for.
    if (holdingFinalizers(resourceData).length > 0) {
      invalidateResource();
      return;
    }
    leaveGone(objectRow[0]);
  }, [resolvedKind, objectRow, resourceData, pushUndo, kind, name, namespace, leaveGone, resourcePath, invalidateResource]);

  // The scale dialog is the list's; here a scale can be undone, through the
  // scale subresource, so nothing else of the object is touched.
  const onScaled = useCallback((replicas: number) => {
    const previousReplicas = (resourceData as { spec?: { replicas?: number } } | undefined)?.spec?.replicas;
    invalidateResource();
    if (resolvedKind && previousReplicas !== undefined) {
      const scalePath = `/api/v1/namespaces/${P(resourceNamespace)}/${P(resolvedKind.resource)}/${P(name ?? "")}/scale`;
      pushUndo({ action: "scale", resourceKind: kind ?? "", resourceName: name ?? "", namespace: namespace ?? "", cluster: useAppStore.getState().currentContext, snapshot: "", previousReplicas, replicas, scalePath });
    } else {
      kubeToast.success(t("resourceDetail.scaledToReplicas", { name, replicas }));
    }
  }, [resourceData, invalidateResource, resolvedKind, resourceNamespace, pushUndo, kind, name, namespace]);

  const handleApplyYaml = useCallback(async (yaml: string, base: string, opts?: { overwrite?: boolean }): Promise<ApplyResult> => {
    if (currentClusterMarks().production) {
      const ok = await confirm({
        title: t("resourceDetail.applyTitle", { name }),
        description: t("resourceDetail.applyBody"),
        confirmLabel: t("yamlEditor.apply"),
        variant: "warning",
        guard: { objects: [{ metadata: resourceData?.metadata }] },
      });
      if (!ok) return false;
    }
    try {
      // Only what changed from base goes, as kubectl edit sends it.
      await sendEdit(withGroup(`${resourceBase}/yaml`), { yaml, base, overwrite: opts?.overwrite });
      invalidateResource();
      kubeToast.success(t("resourceDetail.appliedYamlFor", { name }));
      return true;
    } catch (e: unknown) {
      // The object changed the same fields since: the editor names them and asks.
      const conflict = editConflictOf(e);
      if (conflict) {
        invalidateResource();
        return { conflict };
      }
      kubeToast.apiError(t("resourceDetail.couldnTApplyYaml"), e);
      return false;
    }
  }, [name, invalidateResource, withGroup, resourceBase, resourceData]);

  const handleDryRunYaml = useCallback(async (yaml: string, base: string): Promise<DryRunOutcome> => {
    try {
      const data = await sendEdit(withGroup(`${resourceBase}/yaml?dryRun=true`), { yaml, base });
      // Formatted like the YAML tab, so the diff shows only real changes.
      return { result: data ? objectYaml(data) : undefined };
    } catch (e: unknown) {
      const conflict = editConflictOf(e);
      return conflict ? { conflict } : dryRunError(e);
    }
  }, [withGroup, resourceBase]);

  const handleRebaseYaml = useCallback(async (yaml: string, base: string): Promise<EditConflict | undefined> => {
    try {
      return await rebaseEdit(withGroup(`${resourceBase}/yaml`), { yaml, base });
    } catch (e: unknown) {
      kubeToast.apiError(t("yamlEdit.moveFailed"), e);
      return undefined;
    }
  }, [withGroup, resourceBase]);

  const visibleTabs = useMemo(() => tabs.filter((tab) => {
    if (tab.key === "shell" && (kind !== "pod" || !access.exec)) return false;
    if (tab.key === "logs" && ((kind !== "pod" && !WORKLOAD_LOG_KINDS[kind ?? ""]) || !access.logs)) return false;
    if (tab.key === "allocation" && kind !== "node") return false;
    // KubeGlass records changes to the kinds people change; not pods.
    if (tab.key === "history" && !RECORDED_KINDS[kind ?? ""]) return false;
    return true;
  }), [kind, access.exec, access.logs]);

  const detailTabs = useMemo(() => visibleTabs.map((tab, index) => ({
    id: tab.key,
    label: tab.label,
    groupSeparator: index > 0 && visibleTabs[index - 1]?.group !== tab.group,
  })), [visibleTabs]);

  useEffect(() => {
    // Until the server answers, every tab shows; only a refusal drops the
    // tab a link asked for (?tab=logs).
    if (!access.known) return;
    if (!visibleTabs.some((tab) => tab.key === activeTab)) {
      setActiveTab("overview");
    }
  }, [activeTab, setActiveTab, visibleTabs, access.known]);

  const nodeCordoned = kind === "node" && !!(resourceData as { spec?: { unschedulable?: boolean } } | undefined)?.spec?.unschedulable;

  // As the lists restart them (kinds/builtin.ts), with r.
  const kindCanRestart = kind === "deployment" || kind === "statefulset" || kind === "daemonset";
  const kindCanScale = kind === "deployment" || kind === "statefulset";
  const kindCanRollback = kind === "deployment";

  const [showRollback, setShowRollback] = useState(false);
  const handleRollback = useCallback(() => setShowRollback(true), []);
  const yamlOwner = gitopsOwner(resourceData?.metadata);
  const currentRevision = Number(resourceData?.metadata?.annotations?.["deployment.kubernetes.io/revision"] ?? 0) || undefined;

  // A pod stuck terminating because its node is gone goes with a zero
  // grace period, as kubectl delete --force does; one a finalizer holds
  // stays until the finalizer is removed, which force doesn't do.
  const podTerminating = kind === "pod" && !!(resourceData?.metadata as { deletionTimestamp?: string } | undefined)?.deletionTimestamp;
  const handleForceDelete = useCallback(async () => {
    if (!resolvedKind || !(await deleteObjects(resolvedKind, objectRow, { force: true }))) return;
    // A zero grace period doesn't get past finalizers: the page says what keeps it.
    if (holdingFinalizers(resourceData).length > 0) {
      invalidateResource();
      return;
    }
    leaveGone(objectRow[0]);
  }, [resolvedKind, objectRow, leaveGone, resourceData, invalidateResource]);

  // Eviction respects PodDisruptionBudgets, unlike delete.
  const handleEvict = useCallback(async () => {
    const confirmed = await confirm({
      title: t("resourceDetail.evictTitle", { name }),
      description: t("resourceDetail.evictBody"),
      confirmLabel: t("resourceDetail.evict"),
      variant: "warning",
      guard: { destructive: true, typeName: name },
    });
    if (!confirmed) return;
    try {
      await apiClient.post(`/api/v1/namespaces/${P(namespace)}/pods/${P(name)}/eviction`);
      kubeToast.success(t("resourceDetail.evicted", { name }));
      leaveGone(objectRow[0]);
    } catch (e: unknown) {
      kubeToast.apiError(t("resourceDetail.evictFailed", { name }), e);
    }
  }, [namespace, name, leaveGone, objectRow]);

  const cronSuspended = kind === "cronjob" && !!(resourceData as { spec?: { suspend?: boolean } } | undefined)?.spec?.suspend;
  // Both ask first, as in the list, and say when the cluster is production.
  const handleSuspendToggle = useCallback(async () => {
    const what = cronSuspended ? "resume" : "suspend";
    const ok = await confirm({
      title: t(`resourceList.actions.${what}Title`, { count: 1, name }),
      description: t(`resourceList.actions.${what}Body`, { names: name }),
      confirmLabel: t(`resourceList.actions.${what}`),
      guard: { objects: resourceData ? [resourceData] : undefined },
    });
    if (!ok) return;
    try {
      await apiClient.post(`/api/v1/namespaces/${P(namespace)}/cronjobs/${P(name)}/${cronSuspended ? "resume" : "suspend"}`);
      kubeToast.success(cronSuspended ? t("resourceDetail.cronResumed", { name }) : t("resourceDetail.cronSuspended", { name }));
      invalidateResource();
    } catch (e: unknown) {
      kubeToast.apiError(cronSuspended ? t("resourceDetail.cronResumeFailed") : t("resourceDetail.cronSuspendFailed"), e);
    }
  }, [namespace, name, cronSuspended, invalidateResource, resourceData]);
  const handleRunNow = useCallback(async () => {
    const ok = await confirm({
      title: t("resourceList.actions.triggerTitle", { count: 1, name }),
      description: t("resourceList.actions.triggerBody", { names: name }),
      confirmLabel: t("resourceList.actions.trigger"),
      guard: {},
    });
    if (!ok) return;
    try {
      const res = await apiClient.post<{ data?: { job?: string } }>(`/api/v1/namespaces/${P(namespace)}/cronjobs/${P(name)}/trigger`, {});
      toastJobStarted({ cronJob: name ?? "", namespace: namespace ?? "", job: res?.data?.job }, (href) => void navigate(href));
    } catch (e: unknown) {
      kubeToast.apiError(t("resourceDetail.cronRunFailed"), e);
    }
  }, [namespace, name, navigate]);

  // A tab change or another view closes what the tab shows: unsaved work
  // there asks first, once for the tab and its view together.
  const changeTab = useCallback((tab: DetailTab, nextView = "") => {
    if (tab === activeTab && nextView === view) return;
    leaveThen(() => {
      setView(nextView);
      setActiveTab(tab);
    }, { page: pageId, to: { tab, view: nextView } });
  }, [activeTab, view, pageId, setView, setActiveTab]);
  // A debug container a Files view started, for an image without a shell:
  // the pod is read again, so the container is listed and its files open.
  const browseFilesOf = useCallback((container: string) => {
    setFilesContainer(container);
    void refetchResource();
  }, [refetchResource]);
  // Another container for Files is another file browser, and the transfers of this one stop.
  const changeFilesContainer = useCallback((container: string) => {
    leaveThen(() => setFilesContainer(container), { page: pageId, to: { tab: "shell", view: "files", part: container } });
  }, [pageId]);
  // e: the YAML editor with the caret in it.
  const [focusRequest, setFocusRequest] = useState(0);
  const openEditor = useCallback(() => {
    changeTab("yaml", access.edit ? "edit" : "");
    setFocusRequest((n) => n + 1);
  }, [changeTab, access.edit]);

  // What the header offers, each with its key where it has one.
  // On the Shell tab already: its shell again when it has ended, else the keyboard for it.
  const openShell = useCallback(() => {
    const shellTab = activeTab === "shell" && view !== "files" ? shellTabs[`${resourceNamespace}/${name ?? ""}`] : undefined;
    if (shellTab) shellTab();
    else changeTab("shell");
  }, [changeTab, activeTab, view, resourceNamespace, name]);
  const openScale = useCallback(() => setShowScale(true), []);
  const openPortForward = useCallback(() => setShowPortForward(true), []);
  // A pod's or Service's ports, or a workload's, whose forward goes to one of its ready pods.
  const forwardTarget = useMemo(
    () => (resolvedKind && resourceData && portForwardAvailable ? portForwardTarget(resolvedKind, resourceData as unknown as KubeObject) : undefined),
    [resolvedKind, resourceData, portForwardAvailable],
  );
  const canForward = !!forwardTarget;
  const openDebug = useCallback(() => setShowDebug(true), []);
  // A debug container joins a pod that runs; its shell is an exec like any other.
  const podRunning = kind === "pod" && (resourceData as Pod | undefined)?.status?.phase === "Running";
  // A shell needs a container that runs now (init or main), and a port
  // forward a running pod, which the API server refuses otherwise.
  const { shellOff, forwardOff } = useMemo(() => {
    if (kind !== "pod" || !resourceData) return {};
    const pod = resourceData as unknown as PodLike & Pod;
    const runs = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])].some((c) => c.state?.running);
    const state = podStatus(pod).reason;
    return {
      shellOff: runs ? undefined : t("resourceDetail.shellNotRunning", { state }),
      forwardOff: pod.status?.phase === "Running" ? undefined : t("resourceDetail.forwardNotRunning", { state }),
    };
  }, [kind, resourceData]);
  // KubeGlass or its cluster not answering, once a check says so, as PageSyncStatus shows it.
  const { data: health, isError: healthFailed } = useHealthCheck();
  const offlineReason = health?.healthy === false || healthFailed
    ? (health?.reason === "cluster" ? t("resourceDetail.offlineCluster", { cluster: appContext }) : t("resourceDetail.offlineServer"))
    : undefined;
  // The extensions' commands run in KubeGlass's local shell, which needs KubeGlass, not the cluster.
  const commandsOff = offlineReason && health?.reason !== "cluster" ? t("resourceDetail.offlineCommand") : undefined;
  const actions = useMemo<DetailAction[]>(() => {
    const list: DetailAction[] = [];
    if (kind === "pod" && access.exec) {
      list.push({ id: "shell", label: t("resourceDetail.execShell"), icon: TerminalSquare, run: openShell, key: "s", pinned: true, unavailable: shellOff });
      if (podRunning && !podTerminating) list.push({ id: "debug", label: t("resourceDetail.debug"), icon: Bug, run: openDebug, permission: "pod:debug", pinned: true, iconOnlyNarrow: true });
    }
    if (canForward) {
      // A forward goes to a pod, as the user (create on pods/portforward), as the other actions are checked.
      list.push({ id: "forward", label: t("resourceDetail.portForward"), icon: ArrowLeftRight, run: openPortForward, key: "F", permission: "pod:portforward", pinned: true, iconOnlyNarrow: true, unavailable: forwardOff });
    }
    if (kind === "node" && name) {
      list.push(nodeCordoned
        ? { id: "uncordon", label: t("cluster.uncordon"), icon: PlayCircle, run: () => void uncordonNode(name, queryClient), permission: "node:cordon", pinned: true }
        : { id: "cordon", label: t("cluster.cordon"), icon: PauseCircle, run: () => void cordonNode(name, queryClient), permission: "node:cordon", pinned: true });
      list.push({ id: "drain", label: t("cluster.drain"), icon: ArrowDownToLine, run: () => void drainNode(name, queryClient), permission: "node:drain", pinned: true });
    }
    if (kind === "cronjob") {
      list.push({ id: "trigger", label: t("resourceDetail.runNow"), icon: Play, run: () => void handleRunNow(), key: "t", permission: "cronjob:trigger", pinned: true });
      list.push({ id: "suspend", label: cronSuspended ? t("resourceDetail.resume") : t("resourceDetail.suspend"), icon: cronSuspended ? PlayCircle : PauseCircle, run: () => void handleSuspendToggle(), key: "s", permission: "cronjob:suspend", pinned: true });
    }
    if (kindCanRestart) list.push({ id: "restart", label: t("resourceDetail.restart2"), icon: RotateCcw, run: () => void handleRestart(), key: "r", permission: `${kind}:restart` as KubeAction });
    if (kindCanScale) list.push({ id: "scale", label: t("resourceDetail.scale2"), icon: ArrowUpCircle, run: openScale, key: "s", permission: `${kind}:scale` as KubeAction });
    // u, as kubectl rollout undo; k9s's Deployment view has no key there.
    if (kindCanRollback) list.push({ id: "rollback", label: t("resourceDetail.rollback2"), icon: RotateCcw, run: handleRollback, key: "u", permission: "deployment:rollback" });
    if (kind === "pod" && !podTerminating) list.push({ id: "evict", label: t("resourceDetail.evict"), icon: LogOut, run: () => void handleEvict(), permission: "pod:evict" });
    // Not offered at all where nothing may change (the key says why).
    if (!deleteReadOnly) {list.push({
      id: "delete",
      label: podTerminating ? t("resourceDetail.forceDelete") : t("common.delete"),
      icon: Trash2,
      run: podTerminating ? () => void handleForceDelete() : () => void handleDelete(),
      key: "ctrl+d",
      refused: deleteRefused,
      danger: true,
    });}
    // Each acts on the object, which isn't there any more.
    if (goneReason) return list.map((a) => ({ ...a, unavailable: goneReason }));
    // Each sends a change, which can only fail now; the Shell tab says itself why it can't connect.
    return offlineReason ? list.map((a) => (a.id === "shell" ? a : { ...a, unavailable: offlineReason })) : list;
  }, [kind, name, access.exec, canForward, nodeCordoned, queryClient, cronSuspended, kindCanRestart, kindCanScale, kindCanRollback, podTerminating, podRunning,
    openShell, openDebug, openPortForward, openScale, handleRunNow, handleSuspendToggle, handleRestart, handleRollback, handleEvict, handleForceDelete, handleDelete, goneReason,
    offlineReason, shellOff, forwardOff, deleteReadOnly, deleteRefused]);

  // Shift-L and Shift-E: the logs and the YAML in a dock tab, as in the list.
  const openDockLogs = useCallback(() => {
    if (!resolvedKind || !name) return;
    if (kind === "pod") useTerminalStore.getState().requestPodLogs(resourceNamespace, name);
    else useTerminalStore.getState().openObjectTab("workload-logs", dockObject(resolvedKind, resourceNamespace || undefined, name));
  }, [resolvedKind, kind, resourceNamespace, name]);
  const openDockYaml = useCallback(() => {
    if (resolvedKind && name) openInDockFromKeys("yaml-edit", dockObject(resolvedKind, resourceNamespace || undefined, name));
  }, [resolvedKind, resourceNamespace, name]);

  // The keys run what the header offers where the user may, and where not
  // say why, as the header's gated buttons do: asked the same way, they get
  // the same answer. A pod's shell and the logs, whose tabs are left out for
  // a user who may not open them, say so too.
  const allowedThen = useCallback((action: KubeAction | undefined, go: () => void, ctx: { name?: string } = { name: name ?? "" }) => {
    if (!action) {
      go();
      return;
    }
    void askPermission(queryClient, action, { namespace: resourceNamespace, ...ctx }).then((answer) => {
      if (answer.allowed) go();
      else kubeToast.refused(answer.title ?? "", answer.reason);
    });
  }, [queryClient, resourceNamespace, name]);
  // An action from a key or the palette: said why not where it can't be done, else asked about, as its button.
  const gated = useCallback((a: DetailAction) => {
    const { unavailable, refused } = a;
    if (unavailable) return () => kubeToast.refused(a.label, unavailable);
    if (refused) return () => kubeToast.refused(t("permissionGate.noPermissionFor", { action: refused.action }), refused.reason);
    return () => allowedThen(a.permission, a.run);
  }, [allowedThen]);
  const hasLogs = kind === "pod" || !!WORKLOAD_LOG_KINDS[kind ?? ""];
  const keyHandlers = useMemo(() => {
    const h: Partial<Record<DetailKey, () => void>> = {
      up: leave,
      y: () => changeTab("yaml"),
      d: () => changeTab("yaml", "describe"),
      e: openEditor,
    };
    if (resolvedKind && name) h.E = openDockYaml;
    // A shell runs in this pod, so it is asked about by name, as the Shell tab is; logs in the namespace.
    // Off as its button is when nothing in the pod runs.
    const shell = actions.find((a) => a.id === "shell");
    if (kind === "pod") h.s = shell?.unavailable ? () => kubeToast.refused(shell.label, shell.unavailable) : () => allowedThen("pod:exec", openShell);
    if (hasLogs) {
      h.l = () => allowedThen("pod:logs", () => changeTab("logs"), {});
      if (resolvedKind && name) h.L = () => allowedThen("pod:logs", openDockLogs, {});
    }
    for (const a of actions) {
      if (!a.key || h[a.key]) continue;
      h[a.key] = gated(a);
    }
    if (deleteReadOnly && !h["ctrl+d"]) h["ctrl+d"] = () => kubeToast.refused(deleteReadOnly);
    return h;
  }, [leave, changeTab, openEditor, openDockYaml, openDockLogs, openShell, resolvedKind, name, kind, hasLogs, actions, allowedThen, gated, deleteReadOnly]);
  useDetailKeys(!pane, keyHandlers);
  // Roll back in the palette, named as its button, while the page offers it,
  // also in the pane beside a list, as the problem banner's Revert change is;
  // run as its key is.
  const pageCommandId = useId();
  const rollback = actions.find((a) => a.id === "rollback");
  const rollbackCommand = useMemo<PageCommand | undefined>(() => (rollback && name
    ? { label: rollback.label, description: `${resolvedKind?.kind ?? kind}/${name}`, words: "rollback rollout undo revision", icon: rollback.icon, shortcut: rollback.key && KEY_HINTS[rollback.key].label, run: gated(rollback) }
    : undefined), [rollback, name, resolvedKind, kind, gated]);
  usePageCommand(`${pageCommandId}:rollback`, rollbackCommand);
  // The extensions file's action keys act on this object; beside a list, the list's row has them.
  useExtensionActionKeys(kindDef, resourceData, "pages", !pane, undefined, goneReason, commandsOff);

  // A phone on the Logs or Shell tab: the header is one line, so they start near the top.
  const compactHeader = !pane && isMobile && (activeTab === "logs" || activeTab === "shell");

  if (switching) return <TabLoading />;

  if (isError && !resourceData) {
    const what = { kind: resolvedKind?.kind ?? kind ?? "", name: name ?? "" };
    // A 403 here is a get of this object, in its own namespace: the namespace picker can't help.
    const plural = resolvedKind?.resource ?? crdResource ?? kind ?? "";
    const resource = apiGroup ? `${plural}.${apiGroup}` : plural;
    const forbiddenCause = resourceNamespace ? t("resourceDetail.forbiddenCause", { resource, namespace: resourceNamespace }) : t("resourceDetail.forbiddenCauseCluster", { resource });
    return <QueryError page object={(resolvedKind ? resolvedKind.namespaced === false : !resourceNamespace) ? "cluster" : true} error={resourceError} onRetry={() => void refetchResource()} headings={{ failed: t("resourceDetail.errorLoad", what), forbidden: t("resourceDetail.forbidden", what), notFound: t("resourceDetail.notFound", what) }} forbiddenCause={forbiddenCause} action={<Link to={section.path} className="kg-btn inline-flex h-8 items-center px-3 text-xs">{t("resourceDetail.backTo", { list: section.label })}</Link>} />;
  }

  const backTip = <span className="flex items-center gap-2 whitespace-nowrap">{t("resourceDetail.backTo", { list: section.label })}<Kbd>{KEY_HINTS.up.label}</Kbd></span>;
  const backButton = (
    <Tooltip content={backTip} placement="right">
      <Button
        onClick={leave}
        className="shrink-0 p-1.5"
        aria-label={t("resourceDetail.backTo", { list: section.label })}
        aria-keyshortcuts={KEY_HINTS.up.aria}
        iconLeft={<ChevronLeft className="size-4" aria-hidden />}
      />
    </Tooltip>
  );

  // What a deletion waits for: Terminating alone doesn't say what keeps it.
  // Finalizers that may hold it for good by name; for those Kubernetes
  // removes by itself, what they wait for (a claim's pods, a volume's claim).
  const holding = holdingFinalizers(resourceData);
  const wait = deletionWait(resourceData);
  const waitingText = !(resourceData?.metadata as { deletionTimestamp?: string } | undefined)?.deletionTimestamp ? undefined
    : holding.length > 0 ? t("resourceDetail.waitingForFinalizers", { finalizers: holding.join(", ") })
    : wait ? t(`resourceDetail.waitingFor.${wait}`)
    : undefined;
  const waitingFor = waitingText
    ? <><span className="text-content-tertiary" aria-hidden>·</span><span className="text-content-secondary">{waitingText}</span></>
    : null;
  const statusNode = summary ? statusText && (
    <span className={cn("inline-flex flex-wrap items-center gap-x-1.5 text-sm", TONE_TEXT[summary.tone])}>
      <span className={cn("size-1.5 rounded-full", TONE_DOT[summary.tone])} aria-hidden />
      {statusText}
      {waitingFor}
    </span>
  ) : ownStatus && (
    <span className={cn("kg-badge", statusStyle.color, statusStyle.bgColor)}>
      <span className={cn("size-1.5 rounded-full", statusStyle.bgColor.replace("/15", ""))} aria-hidden />
      {ownStatus}
    </span>
  );

  const meta = (
    <>
      {resourceNamespace && (
        <span className="flex items-center gap-1.5">
          <Server className="size-3.5 shrink-0" aria-hidden />
          {t("resourceDetail.namespace")} <DrillableNamespace namespace={resourceNamespace} />
        </span>
      )}
      <span className="flex items-center gap-1.5">
        <Clock className="size-3.5 shrink-0" aria-hidden />
        {t("resourceDetail.age")} {resourceData?.metadata?.creationTimestamp
          ? <time className="text-content-secondary" dateTime={resourceData.metadata.creationTimestamp} title={formatDateTime(resourceData.metadata.creationTimestamp, { seconds: true })}>{formatAge(resourceData.metadata.creationTimestamp)}</time>
          : <span className="text-content-secondary">-</span>}
      </span>
      {kind === "pod" && (resourceData as Pod)?.spec?.nodeName && (
        <span className="flex items-center gap-1.5">
          <Info className="size-3.5 shrink-0" aria-hidden />
          {t("resourceDetail.node")} <DrillableNode name={(resourceData as Pod).spec.nodeName!} />
        </span>
      )}
    </>
  );

  return (
    <LeaveGuardContext value={registerGuard}>
    <div className={cn("@container animate-fade-in", compactHeader ? "space-y-2" : "space-y-3")}>
      {pane ? (
        <div className="flex items-center justify-end gap-1">
          <Tooltip content={t("resourceDetail.paneWidth")}>
            <Button onClick={pane.widen} className="p-1.5" aria-label={t("resourceDetail.paneWidth")} iconLeft={<Columns2 className="size-4" />} />
          </Tooltip>
          <Tooltip content={t("resourceDetail.openFullPage")}>
            <Link to={pane.fullHref} className="kg-btn p-1.5" aria-label={t("resourceDetail.openFullPage")}>
              <Maximize2 className="size-4" aria-hidden />
            </Link>
          </Tooltip>
          <Tooltip content={t("resourceDetail.closePane")}>
            <Button onClick={leave} className="p-1.5" aria-label={t("resourceDetail.closePane")} iconLeft={<X className="size-4" />} />
          </Tooltip>
        </div>
      ) : !compactHeader && (
        <div className="flex items-center gap-3">
          {backButton}
          <Breadcrumb items={[
            { label: section.label, path: section.path },
            ...(namespace && namespace !== "_" ? [{ label: namespace }] : []),
            { label: name ?? "" },
          ]} />
        </div>
      )}

      {/* Skeleton loading state, as tall as the header it stands for */}
      {isLoading && !resourceData ? (
        <div className="space-y-3 motion-safe:animate-pulse" role="status" aria-label={t("common.loading")}>
          <div className="kg-card-flat space-y-2 px-4 py-3">
            <div className="flex items-center gap-2">
              <div className="h-6 w-14 rounded bg-surface-inset" />
              <div className="h-7 w-64 rounded bg-surface-inset" />
              <div className="ml-auto h-6 w-40 rounded bg-surface-inset" />
            </div>
            <div className="flex gap-4">
              <div className="h-4 w-32 rounded bg-surface-inset" />
              <div className="h-4 w-24 rounded bg-surface-inset" />
            </div>
          </div>
          <div className="flex gap-1 overflow-x-auto border-b border-border pb-px">
            {[80, 60, 70, 90, 60].map((w, i) => (
              <div key={i} className="h-8 rounded bg-surface-inset" style={{ width: w }} />
            ))}
          </div>
          <div className="kg-card-flat space-y-3 p-4">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="space-y-2">
                <div className="h-4 w-24 rounded bg-surface-inset" />
                <div className="h-4 w-full max-w-md rounded bg-surface-inset" />
              </div>
            ))}
          </div>
        </div>
      ) : (
      <>

      <DetailHeader
        kindLabel={apiKindOf(resourceData) ?? kindDef?.kind ?? kind ?? ""}
        name={name ?? ""}
        namespace={resourceNamespace}
        status={statusNode || undefined}
        meta={meta}
        actions={actions}
        compact={compactHeader}
        back={backButton}
        extras={
          <>
            <CopyForAiButton kind={apiKindOf(resourceData) ?? resolvedKind?.kind ?? ""} name={name ?? ""} namespace={resourceNamespace} object={gone ? undefined : resourceData} summary={summary} />
            <AskAgentButton kind={apiKindOf(resourceData) ?? resolvedKind?.kind ?? ""} name={name ?? ""} namespace={resourceNamespace} object={gone ? undefined : resourceData} summary={summary} unavailable={goneReason} offline={commandsOff} />
            {kindDef && <ExtensionActionsMenu kind={kindDef} obj={resourceData} unavailable={goneReason} offline={commandsOff} />}
            <div className="hidden @5xl:block">
              <KubectlCommandBar
                kind={kind ?? ""}
                kindDef={resolvedKind}
                name={name ?? ""}
                namespace={resourceNamespace}
                context={appContext || undefined}
                capabilities={{
                  hasMetricsServer: clusterInfo?.hasMetricsServer,
                  isOpenShift: clusterInfo?.isOpenShift,
                  hasIstio: clusterInfo?.hasIstio,
                  hasVelero: clusterInfo?.hasVelero,
                }}
              />
            </div>
          </>
        }
        sync={
          <PageSyncStatus
            className="mt-2"
            dataUpdatedAt={shownUpdatedAt}
            isRefreshing={isFetching}
            // A refresh that failed says so; a 404 has the banner below.
            error={gone ? undefined : resourceError}
            idleLabel={resourceError && resourceData ? t("resourceDetail.showingTheLastSuccessful") : t("resourceDetail.resourceIsCurrent")}
          />
        }
      />

      {gone && (
        <GoneBanner {...goneWhat} namespace={resourceNamespace} owners={(resourceData?.metadata as { ownerReferences?: ComponentProps<typeof GoneBanner>["owners"] } | undefined)?.ownerReferences} labels={resourceData?.metadata?.labels} back={section} />
      )}

      {resourceData && !gone && (
        <ProblemBanner kindDef={resolvedKind} namespace={resourceNamespace} name={name ?? ""} resource={resourceData} summary={summary} showLogTail={activeTab !== "logs"} compact={activeTab !== "overview"} />
      )}

      {kind === "deployment" && name && (
        <RollbackDialog
          open={showRollback}
          onClose={() => setShowRollback(false)}
          namespace={resourceNamespace}
          name={name}
          currentRevision={currentRevision}
          metadata={resourceData?.metadata}
          onDone={invalidateResource}
        />
      )}

      {/* GitOps ownership banner - shows when this resource is managed by ArgoCD / Flux */}
      <GitOpsOwnershipBanner kind={kind} namespace={resourceNamespace} name={name} />

      {/* Tabs */}
      <div className="relative">
        <div data-tour="detail-tabs">
          <TabBar
            tabs={detailTabs}
            activeTab={activeTab}
            onTabChange={(id) => changeTab(id as DetailTab)}
            variant="underline"
            ariaLabel={t("resourceDetail.resourceDetailViews")}
            numberKeys={!pane}
          />
        </div>
      </div>

      {/* Tab content */}
      <div ref={tabPanelRef} className="min-h-[400px]" role="tabpanel" id={`panel-${activeTab}`} aria-labelledby={`tab-${activeTab}`}>
        {activeTab === "overview" && resourceData && (
          <OverviewTab kind={kind ?? ""} resource={resolvedKind?.resource} group={resolvedKind?.group} namespace={resourceNamespace} name={name ?? ""} resourceData={resourceData} onChanged={invalidateResource} onShowEvents={() => changeTab("events")} kindDef={kindDef} listId={resolvedKind?.id} readOnly={gone} />
        )}
        {activeTab === "yaml" && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <ViewSwitch
              label={t("resourceDetail.yamlViews")}
              value={view === "describe" ? "describe" : "yaml"}
              onChange={(v) => changeTab("yaml", v === "yaml" ? "" : v)}
              options={[{ value: "yaml", label: "YAML" }, { value: "describe", label: t("resourceDetail.describe") }]}
            />
            {/* The editor in a dock tab, which stays open while the page changes. */}
            {resolvedKind && name && (
              <Tooltip content={<span className="flex items-center gap-2">{t("dock.editInDockHint")}<Kbd>{KEY_HINTS.E.label}</Kbd></span>}>
                <Button
                  size="xs"
                  className="ml-auto"
                  iconLeft={<PanelBottomOpen className="size-3.5" />}
                  aria-keyshortcuts={KEY_HINTS.E.aria}
                  onClick={openDockYaml}
                >
                  {t("dock.editInDock")}
                </Button>
              </Tooltip>
            )}
          </div>
        )}
        {activeTab === "yaml" && view === "describe" && resourceData && (
          <SectionErrorBoundary name="Describe">
            <DescribeView resource={resourceData} namespace={resourceNamespace} name={name ?? ""} />
          </SectionErrorBoundary>
        )}
        {activeTab === "yaml" && view !== "describe" && (
          <SectionErrorBoundary>
          <div className="space-y-4">
            {yamlOwner && access.edit && (
              <p className="flex items-start gap-2 text-xs text-content-secondary">
                <GitBranch className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
                {gitopsNote(yamlOwner)}
              </p>
            )}
            {/* YAML Editor with optional Symbol Outline */}
            <div className="flex gap-0">
              <div className={cn("transition-all duration-200", showOutline ? "flex-1 min-w-0" : "w-full")}>
                <div className="h-[clamp(400px,60vh,800px)]">
                  {yamlData !== undefined ? (
                    <GuardedYamlEditor
                      name={name ?? ""}
                      value={yamlData}
                      onApply={handleApplyYaml}
                      onDryRun={handleDryRunYaml}
                      onRebase={handleRebaseYaml}
                      // An immutable ConfigMap or Secret: the server refuses any change to its data.
                      // A deleted object: the edits stay to read and copy.
                      readOnly={!access.edit || !!lockedNote || gone}
                      readOnlyNote={gone ? t("resourceDetail.gone.yamlNote", goneWhat) : lockedNote}
                      focusOnOpen={view === "edit"}
                      focusRequest={focusRequest}
                      revealRequest={revealRequest}
                      onTextChange={setEditorText}
                      draftKey={draftKey}
                    />
                  ) : (
                    <div className="h-full kg-card-flat animate-pulse" role="status" aria-label={t("yamlEditor.loadingEditor")} />
                  )}
                </div>
              </div>
              {showOutline && outlineYaml && (
                <div className="w-64 shrink-0">
                  <YamlSymbolOutline
                    yaml={outlineYaml}
                    onNavigate={revealLine}
                    className="h-[clamp(400px,60vh,800px)]"
                  />
                </div>
              )}
            </div>

            {/* Outline toggle + Last Applied diff */}
            <div className="flex items-center gap-2">
              <Button
                onClick={() => setShowOutline((o) => !o)}
                size="xs"
                className={cn(showOutline && "bg-accent/10 text-accent")}
                aria-expanded={showOutline}
              >
                {showOutline ? t("resourceDetail.hideOutline") : t("resourceDetail.showOutline")}
              </Button>
              {lastAppliedConfig && (
                <Tooltip content={t("resourceDetail.compareCurrentStateWith")}>
                <Button
                  onClick={() => setShowLastAppliedDiff((o) => !o)}
                  size="xs"
                  className={cn(showLastAppliedDiff && "bg-accent/10 text-accent")}
                  aria-expanded={showLastAppliedDiff}
                  iconLeft={<ArrowLeftRight className="w-3.5 h-3.5" />}
                >
                  {showLastAppliedDiff ? t("resourceDetail.hideDiff") : t("resourceDetail.diffVsLastApplied")}
                </Button>
                </Tooltip>
              )}
            </div>

            {/* Last-applied-configuration diff viewer */}
            {showLastAppliedDiff && lastAppliedConfig && yamlData && (
              <ResourceDiffViewer
                leftYaml={lastAppliedConfig}
                rightYaml={yamlData}
                leftLabel={t("resourceDetail.lastApplied")}
                rightLabel={t("resourceDetail.liveState")}
                className="h-[clamp(400px,60vh,800px)]"
              />
            )}

            {/* Resource References / Peek View */}
            {resourceRefs.length > 0 && (
              <ResourcePeekView
                references={resourceRefs}
                namespace={resourceNamespace || "default"}
                onHighlightLine={revealLine}
              />
            )}
          </div>
          </SectionErrorBoundary>
        )}

        {activeTab === "logs" && (
          <SectionErrorBoundary>
          <Suspense fallback={<TabLoading />}>
            {kind === "pod"
              ? <MultiLogViewer namespace={resourceNamespace} podName={name ?? ""} />
              : <WorkloadLogs kind={kind ?? ""} namespace={resourceNamespace} name={name ?? ""} finishedPods={kind === "job" ? jobFinished(resourceData) : 0} />}
          </Suspense>
          </SectionErrorBoundary>
        )}

        {activeTab === "shell" && kind === "pod" && (
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <ViewSwitch
              label={t("resourceDetail.shellViews")}
              value={view === "files" ? "files" : "terminal"}
              onChange={(v) => changeTab("shell", v === "terminal" ? "" : v)}
              options={[{ value: "terminal", label: t("resourceDetail.terminal") }, { value: "files", label: t("resourceDetail.files") }]}
            />
            {view === "files" && podContainers.length > 1 && (
              <span className="flex items-center gap-2">
                <label htmlFor="file-browser-container" className="text-xs text-content-secondary">{t("resourceDetail.container")}</label>
                <Select
                  id="file-browser-container"
                  value={activeFilesContainer}
                  onChange={changeFilesContainer}
                  className="text-xs"
                  options={podContainers.map((c) => {
                    const target = debuggerTarget(filesDebugPod, c);
                    return { value: c, label: target ? t("resourceDetail.debuggerOf", { name: c, target }) : c };
                  })}
                />
              </span>
            )}
          </div>
        )}
        {activeTab === "shell" && kind === "pod" && view !== "files" && (
          <SectionErrorBoundary>
            <Suspense fallback={<TabLoading />}>
              <InlinePodTerminal namespace={resourceNamespace} podName={name ?? ""} containerName={linkedContainer || undefined} />
            </Suspense>
          </SectionErrorBoundary>
        )}
        {activeTab === "shell" && kind === "pod" && view === "files" && (
          <SectionErrorBoundary>
            {filesContainerRunning ? (
              <>
                {filesTarget && !filesReadsTarget && (
                  <p className="mb-3 flex items-start gap-2 rounded-md border border-status-warning/30 bg-status-warning-muted px-3 py-2 text-xs text-content" role="note">
                    <Info className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
                    {t("resourceDetail.debuggerCantRead", { name: activeFilesContainer, target: filesTarget })}
                  </p>
                )}
                <PodFileBrowser
                  key={activeFilesContainer}
                  namespace={resourceNamespace}
                  podName={name ?? ""}
                  containerName={activeFilesContainer}
                  initialPath={filesInitialPath}
                  canUpload={access.exec}
                  onUseContainer={browseFilesOf}
                />
              </>
            ) : (
              <div className="kg-card-flat p-6 text-center text-sm text-content-tertiary">
                {t("resourceDetail.filesNeedRunningContainer", { container: activeFilesContainer })}
              </div>
            )}
          </SectionErrorBoundary>
        )}
        {activeTab === "events" && (
          <SectionErrorBoundary name="Events">
            <EventsTab namespace={resourceNamespace} kind={apiKindOf(resourceData)} name={name ?? ""} uid={eventsUID(resourceData)} />
          </SectionErrorBoundary>
        )}

        {activeTab === "history" && kind && name && (
          <SectionErrorBoundary name="History">
            <ResourceChanges kind={kind} namespace={namespace === "_" ? undefined : namespace} name={name} />
          </SectionErrorBoundary>
        )}

        {activeTab === "allocation" && kind === "node" && (
          <SectionErrorBoundary name="Allocation">
            <NodeAllocationPanel nodeName={name ?? ""} />
          </SectionErrorBoundary>
        )}
      </div>

      {kind === "pod" && name && showDebug && (
        <DebugContainerDialog
          open
          onClose={() => setShowDebug(false)}
          namespace={resourceNamespace}
          pod={name}
          container={summary?.container}
          podData={resourceData as DebugPod | undefined}
        />
      )}

      {showPortForward && forwardTarget && (
        <PortForwardDialog open onClose={() => setShowPortForward(false)} target={forwardTarget} />
      )}

      {/* Scale dialog */}
      {showScale && resolvedKind && objectRow.length > 0 && (
        <ScaleDialog kind={resolvedKind} rows={objectRow} onClose={() => setShowScale(false)} onDone={onScaled} />
      )}
      </>
      )}
    </div>
    </LeaveGuardContext>
  );
});

/** The views of the YAML tab that show the editor: its own and the one e opens it in. */
const EDITOR_VIEWS = ["", "edit"];

/**
 * The YAML tab's editor. Its unsaved edits ask before they are lost, as the
 * page's other parts' work does, and so does closing the browser tab.
 */
function GuardedYamlEditor({ name, draftKey, ...props }: ComponentProps<typeof YamlEditor> & { name: string; draftKey: string }) {
  const [dirty, setDirty] = useState(false);
  useLeaveGuard(dirty ? {
    tab: "yaml",
    views: EDITOR_VIEWS,
    ask: {
      title: t("resourceDetail.discardTitle"),
      description: t("resourceDetail.discardBody", { name }),
      confirmLabel: t("resourceDetail.discardEdits"),
      cancelLabel: t("resourceDetail.keepEditing"),
    },
    onDiscard: () => clearDraft(draftKey),
  } : null);
  useEffect(() => {
    if (!dirty) return;
    return holdUnload();
  }, [dirty]);
  return <YamlEditor {...props} draftKey={draftKey} onDirtyChange={setDirty} />;
}

export default ResourceDetailPage;

