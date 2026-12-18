// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The stripe above every page of a production cluster, in the cluster's color. */
import { memo, type ReactNode } from "react";

import { useClusterColor } from "@/lib/cluster-colors";
import { useClusterMarks } from "@/lib/cluster-marks";
import { cn } from "@/lib/utils";

interface EnvironmentBadgeProps {
  /** Child content to wrap (typically the main content area). */
  children: ReactNode;
  /** Additional CSS classes for the wrapper. */
  className?: string;
}

/**
 * Production is the user's mark, or a guess from the name
 * (lib/cluster-marks.ts). The cluster switcher in the top bar says
 * "Production", so nothing here covers the page; it blocks nothing. It is
 * no landmark: <main> (App), whose name says production, may sit in none.
 */
export const EnvironmentBadge = memo(function EnvironmentBadge({ children, className }: EnvironmentBadgeProps) {
  const { production } = useClusterMarks();
  const color = useClusterColor();

  // One tree either way: if the stripe came and went in front of the
  // children, React would remount them (the page and the dock,
  // closing every shell) on a switch between production and other clusters.
  return (
    <div className={cn("relative flex flex-col flex-1 min-h-0", className)}>
      {production && <div className="h-0.5 shrink-0" style={{ background: color.border }} aria-hidden="true" data-production-stripe="" />}
      {children}
    </div>
  );
});
