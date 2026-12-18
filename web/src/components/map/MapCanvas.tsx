// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The map drawn: lanes, objects and the lines between them, with what is
 * wrong in color and the reason written where a chain turns bad. Pans and
 * zooms with usePanZoom; the page that owns it handles picking and keys.
 */
import "./map.css";

import { type ElementType, type KeyboardEvent, memo, type PointerEvent, type ReactNode, useId, useMemo, useState } from "react";

import { CanvasControls } from "@/components/kg-canvas/CanvasControls";
import { fitRect, type Rect } from "@/components/kg-canvas/math";
import { Minimap, type MinimapItem } from "@/components/kg-canvas/Minimap";
import type { PanZoom } from "@/components/kg-canvas/usePanZoom";
import { t } from "@/i18n";
import { type Chains, problemTone } from "@/lib/map/chains";
import { type Column, type Lane, type MapLayout, type MoreTile, type PlacedEdge, type PlacedNode, SIZES } from "@/lib/map/layout";
import type { MapNode } from "@/lib/map/types";
import { cn } from "@/lib/utils";

import { describeNode, factText, reasonText } from "./nodeText";
import { fitText, textWidth } from "./text";

/** Below this zoom the words are hidden. */
const FAR = 0.45;

const NodeShape = memo(function NodeShape({ n, p, active, dim, Icon }: { n: MapNode; p: PlacedNode; active: boolean; dim: boolean; Icon: ElementType }) {
  const tone = problemTone(n);
  const sub = tone ? reasonText(n) : n.missing ? t("map.reason.notFound") : factText(n);
  // The dot says the same as the outline: a broken workload that is also rolling out is broken.
  const dotTone = tone ?? n.summary.tone;
  const dot = dotTone !== "neutral" && !n.missing;
  return (
    <g
      className={cn("kg-map-node", tone && `is-${tone}`, n.missing && "is-missing", active && "is-active", dim && "is-dim")}
      transform={`translate(${p.x} ${p.y})`}
      data-map-node={n.id}
    >
      <title>{describeNode(n)}</title>
      <rect className="kg-map-ring" x={-3.5} y={-3.5} width={p.w + 7} height={p.h + 7} rx={10} />
      <rect className="kg-map-card" width={p.w} height={p.h} rx={7} />
      {tone && <rect className="kg-map-tint" width={p.w} height={p.h} rx={7} />}
      {p.compact ? (
        <>
          <circle className={`kg-map-dot tone-${dotTone}`} cx={14} cy={p.h / 2} r={3.5} />
          <text className="kg-map-name" x={26} y={p.h / 2 + 4}>{fitText(n.name, p.w - 36, "mono", "middle")}</text>
        </>
      ) : (
        <>
          <Icon className="kg-map-icon" x={11} y={p.h / 2 - 8} width={16} height={16} strokeWidth={1.75} aria-hidden />
          <text className="kg-map-name" x={36} y={20}>{fitText(n.name, p.w - (dot ? 58 : 46), "mono", "middle")}</text>
          <text className="kg-map-sub" x={36} y={37}>{fitText(sub, p.w - 46, "sans")}</text>
          {dot && <circle className={`kg-map-dot tone-${dotTone}`} cx={p.w - 13} cy={15} r={3.5} />}
        </>
      )}
    </g>
  );
});

const MoreShape = memo(function MoreShape({ tile }: { tile: MoreTile }) {
  const text = tile.hidden.length > 0
    ? `${t("map.more", { count: tile.hidden.length })} · ${t("map.moreReady", { count: tile.ready })}`
    : t("map.fewer");
  return (
    <g className="kg-map-more" transform={`translate(${tile.x} ${tile.y})`} data-map-more={tile.owner}>
      <rect width={tile.w} height={tile.h} rx={7} />
      <text x={14} y={tile.h / 2 + 4}>{fitText(text, tile.w - 24, "sans")}</text>
    </g>
  );
});

/** How much a lane's title grows when zoomed out, so it stays about 12 px on screen. */
const titleScale = (k: number) => Math.min(Math.max(0.9 / k, 1), 3.6);

const Lanes = memo(function Lanes({ lanes, boxes, ungrouped, columns, k }: { lanes: Lane[]; boxes: boolean; ungrouped: string; columns: { column: Column; x: number }[]; k: number }) {
  const scale = titleScale(k);
  return (
    <>
      {columns.map((c) => (
        <text key={c.column} className="kg-map-caption" x={c.x + 2} y={SIZES.captionH - 12}>{t(`map.columns.${c.column}`)}</text>
      ))}
      {boxes && lanes.map((lane) => {
        const title = lane.group?.label ?? ungrouped;
        // Semibold and a size up from what textWidth measures.
        const titleW = textWidth(title, "sans") * 1.16 * scale;
        return (
          <g key={lane.id || "~"}>
            <rect className="kg-map-lane" x={lane.x} y={lane.y} width={lane.w} height={lane.h} rx={12} />
            <text className="kg-map-lane-title" x={lane.x + SIZES.lanePadX} y={lane.y + 27} style={scale > 1 ? { fontSize: `calc(var(--text-section-title) * ${scale.toFixed(2)})` } : undefined}>{title}</text>
            <text className="kg-map-lane-meta" x={lane.x + SIZES.lanePadX + titleW + 14} y={lane.y + 27}>
              {t("map.lane.count", { count: lane.count })}
              {lane.problems > 0 && <tspan className="is-error">{` · ${t("map.lane.problems", { count: lane.problems })}`}</tspan>}
            </text>
          </g>
        );
      })}
    </>
  );
});

const Edges = memo(function Edges({ edges, chains, matches }: { edges: PlacedEdge[]; chains: Chains; matches: ReadonlySet<string> | null }) {
  return (
    <g>
      {edges.map((e) => {
        if (e.quiet) return null;
        const tone = chains.edges.get(e.key);
        const dim = matches && !matches.has(e.edge.from) && !matches.has(e.edge.to);
        return (
          <path
            key={e.key}
            d={e.d}
            className={cn("kg-map-edge", (e.edge.type === "mounts" || e.edge.type === "uses") && "is-config", tone && `is-${tone}`, !tone && e.crossLane && "is-faint", dim && "is-dim")}
          />
        );
      })}
    </g>
  );
});

const Labels = memo(function Labels({ edges, chains, byId, matches }: { edges: PlacedEdge[]; chains: Chains; byId: ReadonlyMap<string, MapNode>; matches: ReadonlySet<string> | null }) {
  const max = SIZES.gapX - 8;
  return (
    <g>
      {edges.map((e) => {
        if (e.quiet || !chains.labeled.has(e.key)) return null;
        const target = byId.get(e.edge.to);
        const text = fitText(reasonText(target, true), max - 12, "sans");
        const w = Math.min(max, textWidth(text, "sans") + 12);
        const dim = matches && !matches.has(e.edge.from) && !matches.has(e.edge.to);
        return (
          <g key={e.key} className={cn("kg-map-label", `is-${problemTone(target) ?? "error"}`, dim && "is-dim")} transform={`translate(${e.mid.x - w / 2} ${e.mid.y - 10})`}>
            <rect width={w} height={20} rx={10} />
            <text x={w / 2} y={14} textAnchor="middle">{text}</text>
          </g>
        );
      })}
    </g>
  );
});

const Nodes = memo(function Nodes({ layout, byId, active, matches, iconFor }: {
  layout: MapLayout;
  byId: ReadonlyMap<string, MapNode>;
  active?: string;
  matches: ReadonlySet<string> | null;
  iconFor: (n: MapNode) => ElementType;
}) {
  return (
    <g>
      {[...layout.nodes.values()].map((p) => {
        const n = byId.get(p.id);
        if (!n) return null;
        return <NodeShape key={p.id} n={n} p={p} active={active === p.id} dim={!!matches && !matches.has(p.id)} Icon={iconFor(n)} />;
      })}
      {layout.more.map((m) => <MoreShape key={m.id} tile={m} />)}
    </g>
  );
});

export interface MapCanvasProps {
  layout: MapLayout;
  byId: ReadonlyMap<string, MapNode>;
  chains: Chains;
  pz: PanZoom;
  /** The picked object. */
  active?: string;
  /** While searching, the objects that match; the rest are dimmed. */
  matches: ReadonlySet<string> | null;
  boxes: boolean;
  /** The title of the lane of objects in no group. */
  ungrouped: string;
  label: string;
  /** The ID of the text that says how to use the map from the keyboard. */
  describedBy: string;
  iconFor: (n: MapNode) => ElementType;
  onPick: (id: string) => void;
  onToggleMore: (owner: string) => void;
  onBackground: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  /** The canvas element's ID, so a search can move the focus to it. */
  canvasId: string;
  /** Drawn over the canvas, such as the picked object's card on a phone. */
  children?: ReactNode;
}

export function contentRect(layout: MapLayout): Rect {
  return { x: 0, y: 0, width: Math.max(layout.width, 1), height: Math.max(layout.height, 1) };
}

export const MapCanvas = memo(function MapCanvas({
  layout, byId, chains, pz, active, matches, boxes, ungrouped, label, describedBy, iconFor, onPick, onToggleMore, onBackground, onKeyDown, canvasId, children,
}: MapCanvasProps) {
  const gridId = useId();
  const [hover, setHover] = useState<string>();
  const { viewport: vp } = pz;
  const hot = hover ?? active;
  const hotEdges = useMemo(() => (hot ? layout.edges.filter((e) => e.edge.from === hot || e.edge.to === hot) : []), [hot, layout.edges]);
  const minimapItems = useMemo<MinimapItem[]>(() => [
    ...[...layout.nodes.values()].map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, tone: problemTone(byId.get(p.id)) })),
    ...layout.more.map((m) => ({ x: m.x, y: m.y, w: m.w, h: m.h })),
  ], [layout, byId]);
  const areas = useMemo(() => (boxes ? layout.lanes.map((l) => ({ x: l.x, y: l.y, width: l.w, height: l.h })) : []), [layout.lanes, boxes]);
  const world = useMemo(() => contentRect(layout), [layout]);

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (pz.wasDrag()) return;
    const target = e.target as Element;
    const more = target.closest("[data-map-more]")?.getAttribute("data-map-more");
    if (more) {
      onToggleMore(more);
      return;
    }
    const id = target.closest("[data-map-node]")?.getAttribute("data-map-node");
    if (id) onPick(id);
    else if (!target.closest("[data-no-pan]")) onBackground();
  };
  const onPointerOver = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse") return;
    const id = (e.target as Element).closest("[data-map-node]")?.getAttribute("data-map-node") ?? undefined;
    if (id !== hover) setHover(id);
  };

  /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- an application region takes its own keys and pointer gestures; the list view is the same map as a tree */
  return (
    <div
      ref={pz.attach}
      id={canvasId}
      data-map-canvas=""
      role="application"
      aria-roledescription={t("map.roleDescription")}
      aria-label={label}
      aria-describedby={describedBy}
      tabIndex={0}
      className={cn(
        "relative h-full min-h-0 w-full touch-none select-none overflow-hidden rounded-lg border border-border bg-surface-secondary focus-visible:outline-offset-[-2px]",
        pz.dragging ? "cursor-grabbing" : "cursor-grab",
      )}
      {...pz.handlers}
      onClick={onClick}
      onPointerOver={onPointerOver}
      onPointerLeave={() => setHover(undefined)}
      onKeyDown={onKeyDown}
    >
      <svg
        aria-hidden
        className="kg-map absolute inset-0 block size-full"
        data-zoom={vp.k < FAR ? "far" : undefined}
      >
        <defs>
          <pattern id={gridId} width={24} height={24} patternUnits="userSpaceOnUse">
            <circle className="kg-map-grid" cx={12} cy={12} r={1} />
          </pattern>
        </defs>
        <g transform={`translate(${vp.x} ${vp.y}) scale(${vp.k})`}>
          <rect x={-4000} y={-4000} width={layout.width + 8000} height={layout.height + 8000} fill={`url(#${gridId})`} />
          <Lanes lanes={layout.lanes} boxes={boxes} ungrouped={ungrouped} columns={layout.columns} k={vp.k} />
          <Edges edges={layout.edges} chains={chains} matches={matches} />
          <g>
            {hotEdges.map((e) => <path key={e.key} d={e.d} className={cn("kg-map-edge is-hot", (e.edge.type === "mounts" || e.edge.type === "uses") && "is-config")} />)}
          </g>
          <Labels edges={layout.edges} chains={chains} byId={byId} matches={matches} />
          <Nodes layout={layout} byId={byId} active={active} matches={matches} iconFor={iconFor} />
        </g>
      </svg>
      <div className="pointer-events-none absolute inset-0 flex items-end justify-between gap-3 p-3">
        <CanvasControls
          zoom={vp.k}
          onZoomIn={() => pz.zoomBy(1.25)}
          onZoomOut={() => pz.zoomBy(0.8)}
          onFit={() => pz.setViewport(fitRect(world, pz.size), { animate: true })}
        />
        {/* Beside the pane or on a phone it would cover what it maps. */}
        {pz.size.width >= 640 && <Minimap world={world} viewport={vp} size={pz.size} items={minimapItems} areas={areas} onMove={(next) => pz.setViewport(next)} />}
      </div>
      {children}
    </div>
  );
  /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
});
