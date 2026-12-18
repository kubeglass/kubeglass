// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { ReactNode } from "react";
import { memo } from "react";

import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import { navItem } from "@/lib/navigation";
import { cn } from "@/lib/utils";

interface PageScaffoldProps {
  /** lib/navigation id or "hub.tab" id; supplies the title when none is given. */
  destinationId?: string;
  title?: string;
  subtitle?: string;
  /** Next to the title, e.g. a count. */
  badge?: ReactNode;
  /** Buttons at the right of the header. */
  actions?: ReactNode;
  /** Tabs or filters under the header. */
  tabs?: ReactNode;
  children: ReactNode;
  className?: string;
}

/**
 * Header and body of a page. Inside a hub the hub shows the title, so only
 * the page's actions and filters remain.
 */
export const PageScaffold = memo(function PageScaffold({ destinationId, title, subtitle, badge, actions, tabs, children, className }: PageScaffoldProps) {
  const inHub = useIsInsideHub();
  const [hubId, tabId] = (destinationId ?? "").split(".");
  const item = hubId ? navItem(hubId) : undefined;
  const resolvedTitle = title ?? (tabId ? item?.tabs?.find((tb) => tb.id === tabId)?.label : item?.label);

  return (
    <div className={cn("space-y-3", className)}>
      {inHub ? (
        (actions || badge) && <div className="flex flex-wrap items-center justify-end gap-2">{badge}{actions}</div>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="kg-page-title">{resolvedTitle}</h1>
              {badge}
            </div>
            {subtitle && <p className="mt-0.5 max-w-3xl kg-text-body text-content-tertiary">{subtitle}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
      {tabs}
      <div>{children}</div>
    </div>
  );
});
