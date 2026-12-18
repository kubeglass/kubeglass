// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A cluster by the name it is shown by: a name the user or Headlamp gave it,
 * with the kubeconfig context after it, or else the context in monospace.
 */
import { useClusterName } from "@/hooks/cluster/useClusterName";
import { cn } from "@/lib/utils";

export function ClusterName({ context, withContext = true, className }: {
  context: string;
  /** Show the context name after a name of the user's; else it is the tooltip. */
  withContext?: boolean;
  className?: string;
}) {
  const { name, renamed } = useClusterName(context);
  if (!renamed) return <span className={cn("truncate font-mono", className)} title={context}>{context}</span>;
  return (
    <span className={cn("flex min-w-0 items-baseline gap-1.5", className)} title={context}>
      <span className="truncate">{name}</span>
      {withContext && " "}
      {withContext && <span className="min-w-0 truncate font-mono text-xs font-normal text-content-tertiary">{context}</span>}
    </span>
  );
}
