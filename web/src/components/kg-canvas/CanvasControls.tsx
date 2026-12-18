// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Zoom in, zoom out and fit, with the zoom level, for a corner of a canvas. */
import { Minus, Plus, Scan } from "lucide-react";
import { memo, type ReactNode } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

function ControlButton({ label, keys, onClick, children }: { label: string; keys: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-keyshortcuts={keys}
      title={`${label} (${keys})`}
      className="flex size-8 items-center justify-center text-content-secondary transition-colors hover:bg-surface-hover hover:text-content focus-visible:outline-offset-[-2px]"
    >
      {children}
    </button>
  );
}

export const CanvasControls = memo(function CanvasControls({ zoom, onZoomIn, onZoomOut, onFit, className }: {
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={t("canvas.controls")}
      data-no-pan=""
      className={cn("pointer-events-auto flex flex-col overflow-hidden rounded-lg border border-border bg-surface-elevated/95 shadow-dropdown", className)}
    >
      <ControlButton label={t("canvas.zoomIn")} keys="+" onClick={onZoomIn}><Plus className="size-4" aria-hidden /></ControlButton>
      <span className="select-none py-0.5 text-center font-mono text-xs tabular-nums text-content-tertiary">
        {Math.round(zoom * 100)}%
      </span>
      <ControlButton label={t("canvas.zoomOut")} keys="-" onClick={onZoomOut}><Minus className="size-4" aria-hidden /></ControlButton>
      <span className="h-px bg-border" aria-hidden />
      <ControlButton label={t("canvas.fit")} keys="0" onClick={onFit}><Scan className="size-4" aria-hidden /></ControlButton>
    </div>
  );
});
