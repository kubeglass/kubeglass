// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The whole canvas in a corner, with the part on screen outlined. Press or
 * drag in it to move there. The keyboard moves the canvas itself, so the
 * minimap is left out of the tab order and hidden from screen readers.
 */
import { memo, type PointerEvent as ReactPointerEvent, useMemo, useRef } from "react";

import { cn } from "@/lib/utils";

import { centerOn, type Rect, type Size, type Viewport, visibleWorld } from "./math";

export interface MinimapItem {
  x: number;
  y: number;
  w: number;
  h: number;
  tone?: "error" | "warn";
}

const WIDTH = 184;
const MAX_HEIGHT = 120;

const Items = memo(function Items({ items, areas }: { items: readonly MinimapItem[]; areas: readonly Rect[] }) {
  return (
    <>
      {areas.map((a, i) => (
        <rect key={i} x={a.x} y={a.y} width={a.width} height={a.height} rx={8} className="fill-surface stroke-border" vectorEffect="non-scaling-stroke" />
      ))}
      {items.map((it, i) => (
        <rect
          key={i}
          x={it.x}
          y={it.y}
          width={it.w}
          height={it.h}
          rx={4}
          className={it.tone === "error" ? "fill-status-error" : it.tone === "warn" ? "fill-status-warning" : "fill-content-tertiary opacity-40"}
        />
      ))}
    </>
  );
});

export const Minimap = memo(function Minimap({ world, viewport, size, items, areas = [], onMove, className }: {
  /** The canvas's content. */
  world: Rect;
  viewport: Viewport;
  size: Size;
  items: readonly MinimapItem[];
  /** Larger regions behind the items, such as groups. */
  areas?: readonly Rect[];
  onMove: (vp: Viewport) => void;
  className?: string;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const pad = 24;
  const box = useMemo(() => ({ x: world.x - pad, y: world.y - pad, width: world.width + 2 * pad, height: world.height + 2 * pad }), [world]);
  const scale = Math.min(WIDTH / box.width, MAX_HEIGHT / box.height);
  const shown = visibleWorld(viewport, size);

  const moveTo = (e: ReactPointerEvent<SVGSVGElement>) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    const x = box.x + ((e.clientX - r.left) / r.width) * box.width;
    const y = box.y + ((e.clientY - r.top) / r.height) * box.height;
    onMove(centerOn({ x, y, width: 0, height: 0 }, size, viewport.k));
  };

  if (box.width <= 0 || box.height <= 0) return null;
  return (
    <div className={cn("pointer-events-auto overflow-hidden rounded-lg border border-border bg-surface-elevated/95 shadow-dropdown", className)} data-no-pan="">
      <svg
        ref={svgRef}
        aria-hidden
        width={Math.round(box.width * scale)}
        height={Math.round(box.height * scale)}
        viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
        className="block cursor-pointer touch-none"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          moveTo(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1 || e.pointerType !== "mouse") {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) moveTo(e);
          }
        }}
      >
        <Items items={items} areas={areas} />
        <rect
          x={shown.x}
          y={shown.y}
          width={shown.width}
          height={shown.height}
          rx={4}
          className="fill-accent-muted stroke-accent"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
});
