// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Info } from "lucide-react";
import { type ComponentType, memo, type ReactNode, Suspense, useCallback, useMemo } from "react";
import { Navigate, useSearchParams } from "react-router";

import { SectionErrorBoundary } from "@/components/shared/ErrorBoundary";
import { TabSkeleton } from "@/components/shared/TableSkeleton";
import { TabBar } from "@/components/ui";
import { HubContext } from "@/hooks/cluster/useHubContext";
import { useNavContext } from "@/hooks/ui/useNavContext";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { t } from "@/i18n";
import { hubTabs, navItem } from "@/lib/navigation";

/** A page per tab, loaded on demand; every tab of the hub in lib/navigation needs one. */
export type HubPanels = Record<string, ComponentType>;

/** What the address says for the whole hub: the tab, and the cluster and namespace (useUrlScope). */
const HUB_PARAMS = new Set(["tab", "ctx", "ns"]);

/**
 * A page made of tabs, such as Apps or Security. The title and tabs come from
 * lib/navigation; the selected tab is in the URL (?tab=), so links and the
 * back button work. Pages shown in a tab drop their own header.
 */
export const HubPage = memo(function HubPage({ hubId, panels, moved, note }: {
  hubId: string;
  panels: HubPanels;
  moved?: Record<string, string>;
  /** A line beside the title that holds for every tab. */
  note?: ReactNode;
}) {
  const ctx = useNavContext();
  const [searchParams] = useSearchParams();
  const movedTo = moved?.[searchParams.get("tab") ?? ""];
  const hub = navItem(hubId);
  const tabs = useMemo(() => hubTabs(hubId, ctx).filter((tb) => panels[tb.id]), [hubId, ctx, panels]);
  const ids = tabs.map((tb) => tb.id);
  const [active, setActive] = useTabSearchParam<string>("tab", ids[0] ?? "", ids);
  const update = useUpdateSearchParams();
  // A tab's filters are its own: Policies read Vulnerabilities' severity=CRITICAL and found nothing.
  const openTab = useCallback((id: string) => {
    if (id === active) return;
    update((params) => {
      for (const key of [...params.keys()]) if (!HUB_PARAMS.has(key)) params.delete(key);
    }, { replace: true });
    setActive(id);
  }, [active, update, setActive]);
  const Panel = panels[active];
  const activeLabel = tabs.find((tb) => tb.id === active)?.label ?? active;
  // A link asked for a tab this cluster or user doesn't have: say so, and why, instead of quietly opening another.
  const asked = searchParams.get("tab") ?? "";
  const hiddenTab = asked && !ids.includes(asked) ? hub?.tabs?.find((tb) => tb.id === asked) : undefined;
  const hiddenWhy = hiddenTab?.hiddenWhy?.(ctx);
  const panelId = useCallback((id: string) => `${hubId}-panel-${id}`, [hubId]);

  if (movedTo) return <Navigate to={movedTo} replace />;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="shrink-0 border-b border-border">
        {/* At the content's left edge, where the lists and detail pages start their titles. */}
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 pb-1">
          <h1 className="kg-page-title">{hub?.label}</h1>
          {note}
        </div>
        {tabs.length > 1 && (
          // The tabs line up with the title above them.
          <TabBar numberKeys tabs={tabs} activeTab={active} onTabChange={openTab} ariaLabel={hub?.label ?? hubId} getPanelId={panelId} className="px-0" />
        )}
      </header>
      <div
        {...(tabs.length > 1 ? { role: "tabpanel", id: panelId(active), "aria-labelledby": `tab-${active}` } : {})}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1)
        tabIndex={0}
        className="min-h-0 flex-1 overflow-auto scroll-pt-10 pt-3 focus-visible:outline-offset-[-2px]"
      >
        {hiddenTab && hiddenWhy && (
          <p role="note" className="mb-3 flex items-start gap-2 rounded-md border border-border bg-surface-inset px-3 py-2 text-xs text-content-secondary">
            <Info className="mt-px size-3.5 shrink-0 text-content-tertiary" aria-hidden />
            {t("hub.tabHidden", { tab: hiddenTab.label, shown: activeLabel, reason: hiddenWhy })}
          </p>
        )}
        <Suspense fallback={<TabSkeleton />}>
          <HubContext value={true}>
            <SectionErrorBoundary name={activeLabel} key={active}>
              {Panel && <Panel />}
            </SectionErrorBoundary>
          </HubContext>
        </Suspense>
      </div>
    </div>
  );
});
