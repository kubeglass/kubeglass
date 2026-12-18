// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A cluster's name with its color dot, where rows of several clusters meet:
 * lists that show several, search results from every cluster, problems.
 * The color is the one the top bar shows for that cluster, and the name the
 * one it shows: a name the user or Headlamp gave it, else the context.
 */
import { memo } from "react";

import { useClusterName } from "@/hooks/cluster/useClusterName";
import { useClusterColor } from "@/lib/cluster-colors";
import { cn } from "@/lib/utils";

export const ClusterTag = memo(function ClusterTag({ name, className, pill = false, dot = true }: {
  name: string;
  className?: string;
  /** In the cluster's own colors, as a small pill (search results). */
  pill?: boolean;
  /** The color dot; left out where a dot beside it says something else, such as health. */
  dot?: boolean;
}) {
  const color = useClusterColor(name);
  const shown = useClusterName(name);
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1.5", pill && "rounded border px-1.5 leading-5", className)}
      style={pill ? { background: color.bg, borderColor: `${color.border}66`, color: color.text } : undefined}
      title={name}
    >
      {dot && <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: color.border }} />}
      <span className={cn("truncate text-xs", !shown.renamed && "font-mono")}>{shown.name}</span>
    </span>
  );
});
