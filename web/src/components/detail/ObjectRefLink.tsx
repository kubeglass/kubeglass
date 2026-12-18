// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";
import { Link } from "react-router";

import { hrefFor } from "@/kinds/paths";
import { cn } from "@/lib/utils";

import { ResourceHoverCard } from "./ResourceHoverCard";

/**
 * A link to an object a spec refers to (an autoscaler's target, the object
 * a metric describes), as Kind/name, with the hover preview. Plain text
 * while the kind isn't known.
 */
export const ObjectRefLink = memo(function ObjectRefLink({ kind, apiVersion, namespace, name, showKind = true, className }: {
  kind: string;
  apiVersion?: string;
  /** Absent for cluster-scoped objects. */
  namespace?: string;
  name: string;
  showKind?: boolean;
  className?: string;
}) {
  const label = showKind ? `${kind}/${name}` : name;
  const href = kind && name ? hrefFor({ kind, apiVersion, namespace, name }) : undefined;
  if (!href) return <span className={cn("break-all font-mono text-xs text-content-secondary", className)}>{label}</span>;
  return (
    <ResourceHoverCard kind={kind} name={name} namespace={namespace} className="max-w-full">
      <Link
        to={href}
        className={cn(
          "break-all font-mono text-xs text-content-link underline-offset-2 hover:underline",
          "focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
          className,
        )}
      >
        {label}
      </Link>
    </ResourceHoverCard>
  );
});
