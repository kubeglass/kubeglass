// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The map of a namespace, the cluster or one application: how its objects
 * fit together and what is broken along each chain. Search takes the map
 * to an object, "Only problems" keeps the chains that lead to one, the
 * arrows in the toolbar (or ] and [) go from problem to problem, and the
 * list view shows the same map as a tree. An object opens in the pane the
 * lists use, or in a card on narrow screens.
 */
import { AlertTriangle, Box, ChevronLeft, ChevronRight, ExternalLink, Network, Route, X } from "lucide-react";
import { type ElementType, type KeyboardEvent, memo, useCallback, useDeferredValue, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { centerOn, clampZoom, ensureVisible, fitRect, type Size, type Viewport } from "@/components/kg-canvas/math";
import { usePanZoom } from "@/components/kg-canvas/usePanZoom";
import { DetailPane, PaneSplitter, usePaneWidth } from "@/components/resource-list/DetailPane";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Select, ViewSwitch } from "@/components/ui";
import { useGraph, useGraphs } from "@/hooks/cluster/useGraph";
import { useDetailPaneEnabled } from "@/hooks/ui/useMediaQuery";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { TONE_TEXT } from "@/kinds/status";
import type { KindDef } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { useKeyView } from "@/lib/key-views";
import { leaveThen, useHasLeaveGuards } from "@/lib/leave-guard";
import { hasProblem, keepChains, problemChains, scopeGraph } from "@/lib/map/chains";
import { layoutMap, type MapLayout } from "@/lib/map/layout";
import { buildTree } from "@/lib/map/tree";
import type { GroupBy, MapGraph, MapNode } from "@/lib/map/types";
import { cn } from "@/lib/utils";

import { contentRect, MapCanvas } from "./MapCanvas";
import { MapSearch, searchNodes } from "./MapSearch";
import { MapTree } from "./MapTree";
import { describeNode, kindLabel, reasonText } from "./nodeText";

const GROUPS: readonly GroupBy[] = ["namespace", "app", "node"];
const MODES = ["map", "list"] as const;
type Mode = (typeof MODES)[number];
/** What the detail page in the pane keeps in the address, cleared when it closes. */
const PANE_PARAMS = ["pane", "view", "container", "previous", "checks"];
const FALLBACK_ICONS: Record<string, ElementType> = { Gateway: Network, HTTPRoute: Route, GRPCRoute: Route };
const EMPTY: MapGraph = { nodes: [], edges: [], groups: [], groupBy: "namespace", truncated: false, total: 0, unavailable: [] };
/**
 * Below this a whole map is too small to read (its 12px names under about
 * 11px on screen); it opens at the top left at this zoom instead.
 */
const READABLE = 0.9;

/**
 * Where the map opens: all of it when that is readable, from the top; else
 * the top left, where the lanes with problems are.
 */
export function initialView(layout: MapLayout, size: Size): Viewport {
  const world = contentRect(layout);
  const fit = fitRect(world, size, { padding: 16 });
  if (fit.k >= READABLE) return { ...fit, y: 12 };
  return { x: 16, y: 12, k: clampZoom(Math.max(READABLE, Math.min(1, (size.width - 32) / world.width))) };
}

/** "Kind/namespace/name" as far as a node without the graph can say. */
function parseId(id: string): Pick<MapNode, "kind" | "namespace" | "name"> | undefined {
  const [kind, namespace, ...rest] = id.split("/");
  return kind && rest.length > 0 ? { kind, namespace: namespace || undefined, name: rest.join("/") } : undefined;
}

function LegendLine({ className }: { className: string }) {
  return (
    <svg width={28} height={8} aria-hidden className="kg-map shrink-0">
      <path d="M1,4 L27,4" className={cn("kg-map-edge", className)} />
    </svg>
  );
}

/** The picked object, over the map, when there is no room for the pane. */
const NodeCard = memo(function NodeCard({ n, kind, onClose }: { n: MapNode; kind?: KindDef; onClose: () => void }) {
  const problem = hasProblem(n);
  return (
    <section
      aria-label={describeNode(n)}
      data-no-pan=""
      className="pointer-events-auto absolute inset-x-3 bottom-14 z-10 rounded-lg border border-border bg-surface-elevated p-3 shadow-dropdown sm:left-auto sm:w-80"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm text-content">{n.name}</p>
          <p className="text-xs text-content-tertiary">{kindLabel(n.kind)}{n.namespace ? ` · ${n.namespace}` : ""}{n.detail ? ` · ${n.detail}` : ""}</p>
        </div>
        <button type="button" onClick={onClose} aria-label={t("map.card.close")} className="kg-btn-ghost rounded p-1">
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {(problem || n.missing) && (
        <p className={cn("mt-2 text-sm", TONE_TEXT[n.problem?.summary.tone ?? "error"])}>{n.missing ? t("map.missing", { kind: n.kind, name: n.name }) : reasonText(n)}</p>
      )}
      {n.problem?.summary.message && <p className="mt-1 line-clamp-3 text-xs text-content-secondary">{n.problem.summary.message}</p>}
      {kind && !n.missing && (
        <Link to={objectHref(kind, n.namespace, n.name)} className="kg-btn mt-3 inline-flex items-center gap-1.5 px-2.5 py-1 text-xs">
          {t("map.card.open")} <ExternalLink className="size-3.5" aria-hidden />
        </Link>
      )}
    </section>
  );
});

export interface MapViewProps {
  /** "" for every namespace. */
  namespace: string;
  /** Several namespaces as one map (a project's), in place of namespace. */
  namespaces?: readonly string[];
  /** Only these objects, the traffic in front of them and what they use (an application's). */
  include?: (n: MapNode) => boolean;
  /** Lanes per namespace, application or node; off for one application. */
  grouping?: boolean;
  /** What the map is of, for screen readers: "production", "all namespaces", "notify". */
  scopeLabel: string;
  /** Set when the map is of one namespace and can widen to all. */
  onAllNamespaces?: () => void;
  className?: string;
}

export function MapView({ namespace, namespaces, include, grouping = true, scopeLabel, onAllNamespaces, className }: MapViewProps) {
  const registry = useKindRegistry();
  const kindOf = useCallback((n: Pick<MapNode, "kind"> & Partial<Pick<MapNode, "apiVersion" | "resource">>) =>
    registry.forObject(n.apiVersion, n.kind) ?? (n.resource ? registry.resolve(n.resource) : undefined) ?? registry.resolve(n.kind), [registry]);
  const iconFor = useCallback((n: MapNode): ElementType => kindOf(n)?.icon ?? FALLBACK_ICONS[n.kind] ?? Box, [kindOf]);

  const [mode, setMode] = useTabSearchParam<Mode>("mode", "map", MODES);
  const [problemsParam, setProblemsParam] = useSearchParam("problems");
  const onlyProblems = problemsParam === "1";
  const several = namespaces !== undefined;
  const [groupParam, setGroupBy] = useTabSearchParam<GroupBy>("group", namespace && !several ? "app" : "namespace", GROUPS);
  const groupBy = grouping ? groupParam : "namespace";
  const one = useGraph(namespace, groupBy, onlyProblems, !several);
  const merged = useGraphs(namespaces ?? [], groupBy, onlyProblems);
  const { data, error, refetch } = several ? merged : one;
  // The map before the grouping or Only problems changed, shown until the new one comes.
  const shownBefore = !several && one.isPlaceholderData;

  const scoped = useMemo(() => (data && include ? scopeGraph(data, include) : data), [data, include]);
  const chains = useMemo(() => problemChains(scoped ?? EMPTY), [scoped]);
  const graph = useMemo(() => (scoped && onlyProblems ? keepChains(scoped, chains) : scoped), [scoped, chains, onlyProblems]);
  const byId = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n])), [graph]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const layout = useMemo(() => layoutMap(graph ?? EMPTY, { boxes: grouping, expanded }), [graph, grouping, expanded]);
  const tree = useMemo(() => (mode === "list" ? buildTree(graph ?? EMPTY, { boxes: grouping }) : []), [graph, grouping, mode]);
  const orderIndex = useMemo(() => new Map(layout.order.map((id, i) => [id, i])), [layout]);
  const problemOrder = useMemo(() => layout.order.filter((id) => chains.problems.has(id)), [layout, chains]);

  // The picked object; the pane shows it (?sel=Kind/namespace/name), or a card on narrow screens.
  const paneEnabled = useDetailPaneEnabled();
  const [sel] = useSearchParam("sel");
  const updateParams = useUpdateSearchParams();
  const [active, setActive] = useState<string | undefined>(sel || undefined);
  const [card, setCard] = useState<string>();
  const paneNode = sel ? byId.get(sel) ?? parseId(sel) : undefined;
  const paneKind = paneNode && !("missing" in paneNode && paneNode.missing) ? kindOf(paneNode) : undefined;
  // A pane with unsaved work (lib/leave-guard) stays when the window gets too narrow for it, until the work is done.
  const paneWork = useHasLeaveGuards();
  const paneOpen = (paneEnabled || paneWork) && !!paneKind && !!paneNode;
  const [paneWidth, setPaneWidth] = usePaneWidth();
  const splitRef = useRef<HTMLDivElement>(null);

  const placed = active ? layout.nodes.get(active) : undefined;
  const keepVisible = useMemo(() => (placed ? { x: placed.x, y: placed.y, width: placed.w, height: placed.h } : undefined), [placed]);
  // Fitted once the map for these settings is in, not to the one shown while it loads.
  const fitKey = graph && !shownBefore ? `${several ? namespaces.join(",") : namespace}|${groupBy}|${onlyProblems}|${include ? "scoped" : ""}` : undefined;
  const initial = useCallback((size: Size) => initialView(layout, size), [layout]);
  const pz = usePanZoom({ fitKey, initial, keepVisible });

  const canvasId = useId();
  // The shortcut list (?) shows the map's keys first while it is on the page.
  useKeyView("map");
  const helpId = useId();
  const [announcement, setAnnouncement] = useState("");
  const [focusSignal, setFocusSignal] = useState(0);
  const follow = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Unsaved work in the pane asks before another object takes its place; kept, the pane's object stays the active one.
  const openNode = useCallback((id: string) => {
    setActive(id);
    const n = byId.get(id);
    if (!n || n.missing || !paneEnabled) {
      setCard(id);
      return;
    }
    leaveThen(() => {
      setCard(undefined);
      updateParams((p) => {
        p.set("sel", id);
        for (const k of PANE_PARAMS) p.delete(k);
      }, { replace: true });
    }, { to: id === sel ? { tab: "overview", view: "" } : undefined, stay: () => setActive(sel || undefined) });
  }, [byId, paneEnabled, updateParams, sel]);

  const closePane = useCallback(() => {
    updateParams((p) => {
      p.delete("sel");
      for (const k of PANE_PARAMS) p.delete(k);
    }, { replace: true });
  }, [updateParams]);

  const reveal = useCallback((id: string, how: "center" | "nearest", lay: MapLayout = layout) => {
    const p = lay.nodes.get(id);
    if (!p) return;
    const rect = { x: p.x, y: p.y, width: p.w, height: p.h };
    pz.setViewport((vp) => (how === "center" ? centerOn(rect, pz.size, Math.max(vp.k, 0.8)) : ensureVisible(vp, rect, pz.size, 48)), { animate: true });
  }, [layout, pz]);

  /** Move to an object from the keyboard or a search: show it, say it, and let the pane follow. */
  const goTo = useCallback((id: string, how: "center" | "nearest") => {
    let lay = layout;
    const owner = layout.folded.get(id);
    if (owner) {
      const next = new Set(expanded).add(owner);
      setExpanded(next);
      lay = layoutMap(graph ?? EMPTY, { boxes: grouping, expanded: next });
    }
    setActive(id);
    const n = byId.get(id);
    if (n) setAnnouncement(`${describeNode(n)}. ${t("map.position", { n: (lay.order.indexOf(id) + 1), count: lay.order.length })}`);
    if (mode === "map") reveal(id, how, lay);
    else setFocusSignal((s) => s + 1);
    if (paneOpen || card) {
      clearTimeout(follow.current);
      follow.current = setTimeout(() => openNode(id), 150);
    }
  }, [layout, expanded, graph, grouping, byId, mode, reveal, paneOpen, card, openNode]);

  const stepNode = (dir: 1 | -1) => {
    const at = active !== undefined ? orderIndex.get(active) ?? -1 : -1;
    const next = layout.order[at < 0 ? 0 : Math.min(layout.order.length - 1, Math.max(0, at + dir))];
    if (next) goTo(next, "nearest");
  };
  const stepProblem = (dir: 1 | -1) => {
    if (problemOrder.length === 0) return;
    const at = active !== undefined ? orderIndex.get(active) ?? -1 : -1;
    const next = dir === 1
      ? problemOrder.find((id) => (orderIndex.get(id) ?? 0) > at) ?? problemOrder[0]
      : [...problemOrder].reverse().find((id) => (orderIndex.get(id) ?? 0) < at) ?? problemOrder[problemOrder.length - 1];
    if (next) goTo(next, "center");
  };

  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const found = useMemo(() => searchNodes(graph?.nodes ?? [], deferredQuery), [graph, deferredQuery]);
  const matches = useMemo(() => (deferredQuery.trim() ? new Set(found.map((n) => n.id)) : null), [found, deferredQuery]);
  const searchRef = useRef<HTMLInputElement>(null);
  useFilterFocus(searchRef);
  const pickFound = (id: string) => {
    goTo(id, "center");
    if (mode === "map") document.getElementById(canvasId)?.focus();
  };

  const toggleMore = useCallback((owner: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(owner)) next.delete(owner);
      else next.add(owner);
      return next;
    });
  }, []);

  const onCanvasKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.metaKey || e.ctrlKey || e.target !== e.currentTarget) return;
    const step = e.shiftKey ? 240 : 60;
    switch (e.key) {
      case "ArrowLeft": pz.panBy(step, 0); break;
      case "ArrowRight": pz.panBy(-step, 0); break;
      case "ArrowUp": pz.panBy(0, step); break;
      case "ArrowDown": pz.panBy(0, -step); break;
      case "+": case "=": pz.zoomBy(1.25); break;
      case "-": case "_": pz.zoomBy(0.8); break;
      case "0": pz.setViewport(fitRect(contentRect(layout), pz.size), { animate: true }); break;
      case "j": stepNode(1); break;
      case "k": stepNode(-1); break;
      case "]": stepProblem(1); break;
      case "[": stepProblem(-1); break;
      case "Enter": case " ":
        if (!active) return;
        openNode(active);
        break;
      case "Escape":
        if (card) setCard(undefined);
        else if (paneOpen) leaveThen(closePane);
        else if (active) setActive(undefined);
        else return;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const cardNode = card && !paneOpen ? byId.get(card) : undefined;
  const ungrouped = t(`map.ungrouped.${groupBy}`);
  const problemCount = chains.problems.size;
  const problemAt = active ? problemOrder.indexOf(active) : -1;
  const label = t("map.canvasLabel", { scope: scopeLabel });

  let content;
  if (error && !data) {
    content = <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("map.errorLoad") }} />;
  } else if (!graph) {
    content = <div className="h-full animate-pulse rounded-lg bg-surface-secondary" aria-busy aria-label={t("map.loading")} />;
  } else if (graph.nodes.length === 0) {
    // The server sends only the problem chains, so with none the map is empty: nothing is wrong, not nothing there.
    const noProblems = onlyProblems;
    content = (
      <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-border bg-surface px-6 py-10 text-center">
        <p className="kg-section-title">{noProblems ? t("map.noProblems.title", { scope: scopeLabel }) : t("map.empty.title", { scope: scopeLabel })}</p>
        <p className="max-w-prose text-sm text-content-secondary">{noProblems ? t("map.noProblems.body") : t("map.empty.body")}</p>
        {noProblems && <Button size="sm" onClick={() => setProblemsParam("")}>{t("map.noProblems.action")}</Button>}
      </div>
    );
  } else if (mode === "list") {
    content = (
      <MapTree
        lanes={tree}
        byId={byId}
        active={active}
        focusSignal={focusSignal}
        boxes={grouping}
        ungrouped={ungrouped}
        label={label}
        iconFor={iconFor}
        onActive={setActive}
        onOpen={openNode}
      />
    );
  } else {
    content = (
      <MapCanvas
        layout={layout}
        byId={byId}
        chains={chains}
        pz={pz}
        active={active}
        matches={matches}
        boxes={grouping}
        ungrouped={ungrouped}
        label={label}
        describedBy={helpId}
        iconFor={iconFor}
        onPick={openNode}
        onToggleMore={toggleMore}
        onBackground={() => {
          setCard(undefined);
          if (!paneOpen) setActive(undefined);
        }}
        onKeyDown={onCanvasKey}
        canvasId={canvasId}
      />
    );
  }

  return (
    <div className={cn("flex min-h-0 flex-col gap-2", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <MapSearch query={query} onQuery={setQuery} matches={found} onPick={pickFound} inputRef={searchRef} iconFor={iconFor} />
        {/* Beside the search on a phone, at the end of the row on wider screens. */}
        <ViewSwitch className="sm:order-last sm:ml-auto" value={mode} onChange={setMode} label={t("map.view.label")} options={[{ value: "map", label: t("map.view.map") }, { value: "list", label: t("map.view.list") }]} />
        {grouping && (
          <Select
            aria-label={t("map.groupBy.label")}
            value={groupBy}
            onChange={(v) => setGroupBy(v as GroupBy)}
            options={GROUPS.map((g) => ({ value: g, label: t(`map.groupBy.${g}`) }))}
            className="h-8 py-0 text-xs"
          />
        )}
        <button
          type="button"
          onClick={() => setProblemsParam(onlyProblems ? "" : "1")}
          aria-pressed={onlyProblems}
          className={cn(
            "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs",
            onlyProblems ? "border-status-warning bg-status-warning-muted text-status-warning" : "border-border text-content-secondary hover:border-border-secondary hover:text-content",
          )}
        >
          <AlertTriangle className="size-3.5" aria-hidden />
          {t("map.onlyProblems")}
          {problemCount > 0 && <span className="tabular-nums">{problemCount}</span>}
        </button>
        {problemCount > 0 && (
          <div role="group" aria-label={t("map.problemNav.label")} className="hidden h-8 items-center rounded-md border border-border sm:inline-flex">
            <button type="button" onClick={() => stepProblem(-1)} aria-label={t("map.problemNav.previous")} aria-keyshortcuts="[" title={`${t("map.problemNav.previous")} ([)`} className="flex h-full items-center px-1.5 text-content-secondary hover:text-content">
              <ChevronLeft className="size-4" aria-hidden />
            </button>
            <span className="hidden min-w-[5.5rem] px-1 text-center text-xs tabular-nums text-content-secondary sm:inline">
              {problemAt >= 0 ? t("map.problemNav.position", { n: problemAt + 1, count: problemOrder.length }) : t("map.problemNav.count", { count: problemOrder.length })}
            </span>
            <button type="button" onClick={() => stepProblem(1)} aria-label={t("map.problemNav.next")} aria-keyshortcuts="]" title={`${t("map.problemNav.next")} (])`} className="flex h-full items-center px-1.5 text-content-secondary hover:text-content">
              <ChevronRight className="size-4" aria-hidden />
            </button>
          </div>
        )}
        {namespace && onAllNamespaces && (
          <span className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-content-secondary">
            {t("map.inNamespace", { namespace })}
            <button type="button" onClick={onAllNamespaces} aria-label={t("common.allNamespaces")} className="text-content-tertiary hover:text-content">
              <X className="size-3.5" aria-hidden />
            </button>
          </span>
        )}
      </div>

      {(data?.truncated || (data?.unavailable.length ?? 0) > 0 || (data?.unanswered?.length ?? 0) > 0) && (
        <div className="space-y-0.5 text-xs text-content-tertiary">
          {data?.truncated && <p>{t("map.truncated", { shown: data.nodes.length, total: data.total })}</p>}
          {(data?.unavailable.length ?? 0) > 0 && <p>{t("map.unavailable", { kinds: data?.unavailable.join(", ") })}</p>}
          {/* Not a permission: a list that broke off, which asking again may bring. */}
          {(data?.unanswered?.length ?? 0) > 0 && <p>{t("map.unanswered", { kinds: data?.unanswered?.join(", ") })}</p>}
        </div>
      )}

      <div ref={splitRef} className="flex min-h-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {content}
          {cardNode && <NodeCard n={cardNode} kind={kindOf(cardNode)} onClose={() => setCard(undefined)} />}
        </div>
        {paneOpen && paneKind && paneNode && (
          <>
            <PaneSplitter width={paneWidth} onWidth={setPaneWidth} container={splitRef} />
            <DetailPane kind={paneKind} namespace={paneNode.namespace} name={paneNode.name} width={paneWidth} onWidth={setPaneWidth} onClose={closePane} tabParam="pane" />
          </>
        )}
      </div>

      {mode === "map" && graph && graph.nodes.length > 0 && (
        <div className="hidden flex-wrap items-center gap-x-4 gap-y-1 text-xs text-content-tertiary md:flex">
          <span className="inline-flex items-center gap-1.5"><LegendLine className="" />{t("map.legend.flow")}</span>
          <span className="inline-flex items-center gap-1.5"><LegendLine className="is-config" />{t("map.legend.config")}</span>
          <span className="inline-flex items-center gap-1.5"><LegendLine className="is-error" />{t("map.legend.problem")}</span>
          <span className="ml-auto">{t("map.keys")}</span>
        </div>
      )}
      <p id={helpId} className="sr-only">{t("map.help")}</p>
      <div aria-live="polite" className="sr-only">{announcement}</div>
    </div>
  );
}
