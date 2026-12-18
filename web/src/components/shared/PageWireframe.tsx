// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Ghost wireframe shown when a page has no data - previews what the layout will look like. */
import { ArrowRight, Inbox } from "lucide-react";
import { memo, type ReactNode, useId } from "react";

import { Button } from "@/components/ui";
import { cn } from "@/lib/utils";

/** Wireframe layout preset. */
type WireframePreset =
  /** Summary cards + table (default) */
  | "dashboard"
  /** Cards + chart placeholder */
  | "analytics"
  /** Minimal - just table rows */
  | "table"
  /** Graph/topology canvas */
  | "graph";

interface PageWireframeAction {
  label: string;
  onClick: () => void;
  variant?: "primary" | "default";
}

interface PageWireframeProps {
  /** Header icon - defaults to Inbox */
  icon?: ReactNode;
  /** Main empty-state title */
  title: string;
  /** Supporting description */
  description?: string;
  /** Primary CTA */
  action?: PageWireframeAction;
  /** Secondary CTA */
  secondaryAction?: PageWireframeAction;
  /** Visual layout preset */
  preset?: WireframePreset;
  /** Feature hints shown as ghost cards */
  features?: readonly string[];
  className?: string;
}


/** A faded stat card skeleton. */
function GhostCard({ label }: { label?: string }) {
  return (
    <div className="rounded-xl border border-border/40 bg-surface-primary/40 p-4 space-y-2" aria-hidden="true">
      <div className="kg-skeleton h-3 w-16 rounded opacity-40" />
      <div className="kg-skeleton h-6 w-12 rounded opacity-30" />
      {label && (
        <span className="block text-[0.625rem] text-content-tertiary/50 truncate">{label}</span>
      )}
    </div>
  );
}

/** A faded table header + rows. */
function GhostTable({ rows = 4, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div className="rounded-xl border border-border/30 overflow-hidden bg-surface-primary/30" aria-hidden="true">
      {/* Header */}
      <div className="flex items-center gap-4 px-4 py-2.5 border-b border-border/30 bg-surface-inset/20">
        {Array.from({ length: cols }).map((_, i) => (
          <div key={i} className="kg-skeleton h-3 rounded opacity-30" style={{ width: `${60 + ((i * 23) % 50)}px` }} />
        ))}
      </div>
      {/* Rows */}
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-3 border-b border-border/20 last:border-0">
          {Array.from({ length: cols }).map((_, j) => (
            <div key={j} className="kg-skeleton h-3 rounded opacity-20" style={{ width: `${40 + ((i * 37 + j * 19) % 60)}px` }} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** A faded chart area. */
function GhostChart() {
  return (
    <div className="rounded-xl border border-border/30 bg-surface-primary/30 p-6 h-48 flex items-end gap-2" aria-hidden="true">
      {[35, 55, 40, 70, 50, 65, 45, 60, 55, 75, 50, 40].map((h, i) => (
        <div
          key={i}
          className="flex-1 rounded-t bg-accent/8 min-w-0"
          style={{ height: `${h}%` }}
        />
      ))}
    </div>
  );
}

/** A faded graph/topology canvas. */
function GhostGraph() {
  return (
    <div className="rounded-xl border border-border/30 bg-surface-primary/30 h-64 relative overflow-hidden" aria-hidden="true">
      {/* Fake nodes */}
      {[
        { x: "20%", y: "30%", size: 40 },
        { x: "50%", y: "20%", size: 48 },
        { x: "75%", y: "40%", size: 36 },
        { x: "35%", y: "65%", size: 44 },
        { x: "65%", y: "70%", size: 40 },
      ].map((node, i) => (
        <div
          key={i}
          className="absolute rounded-full border border-border/30 bg-surface-inset/30"
          style={{
            left: node.x,
            top: node.y,
            width: node.size,
            height: node.size,
            transform: "translate(-50%, -50%)",
          }}
        />
      ))}
      {/* Fake edges (simple lines via SVG) */}
      <svg className="absolute inset-0 w-full h-full opacity-15" aria-hidden="true">
        <line x1="20%" y1="30%" x2="50%" y2="20%" stroke="currentColor" strokeWidth="1" className="text-border" />
        <line x1="50%" y1="20%" x2="75%" y2="40%" stroke="currentColor" strokeWidth="1" className="text-border" />
        <line x1="20%" y1="30%" x2="35%" y2="65%" stroke="currentColor" strokeWidth="1" className="text-border" />
        <line x1="35%" y1="65%" x2="65%" y2="70%" stroke="currentColor" strokeWidth="1" className="text-border" />
        <line x1="75%" y1="40%" x2="65%" y2="70%" stroke="currentColor" strokeWidth="1" className="text-border" />
      </svg>
    </div>
  );
}


export const PageWireframe = memo(function PageWireframe({
  icon,
  title,
  description,
  action,
  secondaryAction,
  preset = "dashboard",
  features,
  className,
}: PageWireframeProps) {
  const headingId = useId();

  return (
    <div
      className={cn("relative animate-fade-in", className)}
      role="status"
      aria-labelledby={headingId}
    >
      <div className="space-y-3 pointer-events-none select-none" aria-hidden="true">
        {/* Summary cards row - dashboard & analytics */}
        {(preset === "dashboard" || preset === "analytics") && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {(features ?? ["", "", "", ""]).map((label, i) => (
              <GhostCard key={i} label={label || undefined} />
            ))}
          </div>
        )}

        {/* Chart - analytics preset */}
        {preset === "analytics" && <GhostChart />}

        {/* Table - dashboard & table presets */}
        {(preset === "dashboard" || preset === "table") && (
          <GhostTable rows={preset === "table" ? 6 : 4} />
        )}

        {/* Graph - graph preset */}
        {preset === "graph" && <GhostGraph />}
      </div>

      <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface)]/60 backdrop-blur-[2px] rounded-xl">
        <div className="flex flex-col items-center text-center px-6 max-w-md">
          <div className="w-14 h-14 rounded-2xl bg-surface-inset flex items-center justify-center mb-4">
            {icon ?? <Inbox className="w-7 h-7 text-content-tertiary" />}
          </div>
          <h3 id={headingId} className="text-base font-semibold text-content">
            {title}
          </h3>
          {description && (
            <p className="text-sm text-content-secondary mt-1.5 leading-relaxed">
              {description}
            </p>
          )}
          {(action || secondaryAction) && (
            <div className="flex items-center gap-3 mt-3">
              {action && (
                <Button
                  type="button"
                  onClick={action.onClick}
                  variant={action.variant === "primary" ? "primary" : "default"}
                  className="pointer-events-auto text-sm font-medium px-4 py-2 rounded-[var(--radius-md)] transition-all inline-flex items-center gap-2"
                >
                  {action.label}
                  {action.variant === "primary" && <ArrowRight className="w-4 h-4" />}
                </Button>
              )}
              {secondaryAction && (
                <Button
                  type="button"
                  onClick={secondaryAction.onClick}
                  className="pointer-events-auto text-sm"
                >
                  {secondaryAction.label}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
