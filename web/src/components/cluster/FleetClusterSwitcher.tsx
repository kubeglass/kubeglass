// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The cluster switcher (⌘⇧K, or the cluster pill in the top bar): every
 * kubeconfig context with its health, from the same rows as Clusters › All
 * clusters. Back to the cluster switched from last comes first, as kubectx -
 * goes back to it, then the pinned clusters, then, in a long list, the
 * recent ones.
 *
 * It also picks the clusters lists show besides the current one (Show in
 * lists): a second mode in which choosing a cluster checks it instead of
 * switching to it.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Clock, Layers, Pin, Search, Server, X } from "lucide-react";
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { ClusterName } from "@/components/cluster/ClusterName";
import { ClusterMarkTags } from "@/components/fleet/ClusterMarks";
import {
  buildRows,
  filterRows,
  type FleetRow,
  hasKeyword,
  isProblem,
  isUnreachable,
  problemCounts,
  reasonText,
  STATE_DOT,
  stateLabel,
  stateText,
  toggleKeyword,
} from "@/components/fleet/fleetRows";
import { StateFilter } from "@/components/fleet/StateFilter";
import { useFleetHealth } from "@/components/fleet/useFleetData";
import { Kbd } from "@/components/ui";
import { useClusterName } from "@/hooks/cluster/useClusterName";
import { useClustersProblems } from "@/hooks/cluster/useProblems";
import { useSwitchContext } from "@/hooks/cluster/useSwitchContext";
import { useContexts } from "@/hooks/kube-query";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { t, Trans } from "@/i18n";
import { useClusterMarks } from "@/lib/cluster-marks";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { listClustersFor, toggleListCluster } from "@/lib/list-clusters";
import { matchRank } from "@/lib/match-rank";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { previousCluster, useFleetStore } from "@/stores/fleetStore";

/** Virtual list row height in px. */
const ROW_HEIGHT = 52;

/** Height for section header rows. */
const HEADER_HEIGHT = 28;

/** A list this short fits on screen: no state filters and no recent section. */
const SHORT_LIST = 8;

/** A renderable row: either a section header or a cluster entry. */
type ListRow =
  | { type: "header"; id: string; label: string; icon: React.ElementType }
  | { type: "cluster"; id: string; row: FleetRow; back?: boolean };

interface FleetClusterSwitcherProps {
  /** Whether the dialog is open. */
  open: boolean;
  /** Callback to close the dialog. */
  onClose: () => void;
  /** Trigger element used to anchor the desktop popover. */
  triggerRef?: React.RefObject<HTMLElement | null>;
}

export function FleetClusterSwitcher({ open, onClose, triggerRef }: FleetClusterSwitcherProps) {
  const currentContext = useAppStore((s) => s.currentContext);
  const pinnedClusters = useFleetStore((s) => s.pinnedClusters);
  const recentClusters = useFleetStore((s) => s.recentClusters);
  const picked = useFleetStore((s) => s.listClusters);
  const setListClusters = useFleetStore((s) => s.setListClusters);
  // Picking the clusters lists show, rather than switching.
  const [picking, setPicking] = useState(false);

  // The same three answers as Clusters › All clusters. Closed, it asks
  // nothing and shows what is cached.
  const contexts = useContexts({ enabled: open });
  const fleet = useFleetHealth(open);
  const problems = useClustersProblems(open);
  const { switchTo, switching } = useSwitchContext();

  const [search, setSearch] = useState("");
  const [focused, setFocused] = useState<string>();
  const [desktopPosition, setDesktopPosition] = useState({ top: 64, left: 16, width: 460, maxHeight: 640 });

  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const isMobile = typeof window !== "undefined" ? window.innerWidth < 768 : false;

  const rows = useMemo(
    () => buildRows({ contexts: contexts.data, fleet: fleet.data?.clusters, problems: problems.data, problemsError: problems.error, current: currentContext, pinned: pinnedClusters }),
    [contexts.data, fleet.data, problems.data, problems.error, currentContext, pinnedClusters],
  );
  const longList = rows.length >= SHORT_LIST;
  const known = useMemo(() => contexts.data?.map((c) => c.name), [contexts.data]);
  const shownInLists = useMemo(() => listClustersFor(currentContext, picked, known), [currentContext, picked, known]);
  const problemCount = rows.filter(isProblem).length;
  const unreachableCount = rows.filter(isUnreachable).length;

  // The cluster switched from last, offered first (Enter on opening goes
  // back to it); not while searching or picking, and only once in the list.
  const back = useMemo(() => {
    if (search || picking) return undefined;
    const name = previousCluster(recentClusters, currentContext, rows.map((r) => r.name));
    return rows.find((r) => r.name === name);
  }, [search, picking, recentClusters, currentContext, rows]);

  /** Back to the last cluster, then pinned, recent (long lists only) and the rest, each with a header when there is more than one. */
  const list: ListRow[] = useMemo(() => {
    const shown = filterRows(rows, search, { fuzzy: true }).filter((r) => r !== back);
    const recent = longList ? recentClusters : [];
    const pinned = shown.filter((r) => r.pinned);
    const recentRows = recent
      .map((name) => shown.find((r) => r.name === name && !r.pinned))
      .filter((r): r is FleetRow => !!r);
    const rest = shown.filter((r) => !r.pinned && !recentRows.includes(r));

    const sections = [
      { id: "pinned", label: t("fleet.pinned"), icon: Pin, rows: pinned },
      { id: "recent", label: t("clusterSwitcher.recentClusters"), icon: Clock, rows: recentRows },
      { id: "other", label: t("clusterSwitcher.otherClusters"), icon: Server, rows: rest },
    ].filter((s) => s.rows.length > 0);
    // Best matches first within each section; sort is stable, so ties keep their order.
    if (search) for (const s of sections) s.rows.sort((a, b) => matchRank(a.name, search) - matchRank(b.name, search));

    return [
      ...(back ? [{ type: "cluster" as const, id: `back-${back.name}`, row: back, back: true }] : []),
      ...sections.flatMap((s): ListRow[] => [
        ...(sections.length > 1 ? [{ type: "header" as const, id: `hdr-${s.id}`, label: s.label, icon: s.icon }] : []),
        ...s.rows.map((row) => ({ type: "cluster" as const, id: `${s.id}-${row.name}`, row })),
      ]),
    ];
  }, [rows, search, longList, recentClusters, back]);

  const clusterCount = list.filter((r) => r.type === "cluster").length;
  // The focused cluster, or the first one when it is gone (filtered out, or not loaded yet).
  const focusedIndex = useMemo(() => {
    const at = list.findIndex((r) => r.type === "cluster" && r.row.name === focused);
    return at >= 0 ? at : list.findIndex((r) => r.type === "cluster");
  }, [list, focused]);

  const virtualizer = useVirtualizer({
    count: list.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (list[index]?.type === "header" ? HEADER_HEIGHT : ROW_HEIGHT),
    overscan: 15,
  });
  // The search box is a combobox for the list (WAI-ARIA APG): the arrows
  // mark an option while the focus stays in the box, which names it.
  const listId = useId();
  const optionId = (index: number) => `${listId}-${index}`;

  /** Switch to the cluster and close (the current one just closes); while picking, check it for lists. */
  const select = useCallback(
    async (row: FleetRow) => {
      if (picking) {
        setListClusters(toggleListCluster(useFleetStore.getState().listClusters, currentContext, row.name));
        return;
      }
      if (row.current) {
        onClose();
        return;
      }
      // Clears data cached for the old cluster; shows its own error toast.
      if (await switchTo(row.name)) onClose();
    },
    [switchTo, onClose, picking, setListClusters, currentContext],
  );

  const refetchContexts = contexts.refetch;
  useEffect(() => {
    if (open) {
      // The contexts as the kubeconfig has them now, as k9s's :ctx reads
      // it: one added with kubectl or a cloud CLI shows at once.
      void refetchContexts({ cancelRefetch: false });
      // Focus the search input after a tick so the dialog has rendered
      requestAnimationFrame(() => searchInputRef.current?.focus());
      setSearch("");
      setFocused(undefined);
      setPicking(false);
    }
  }, [open, refetchContexts]);

  useEffect(() => {
    if (!open || isMobile) return;

    const updatePosition = () => {
      const panelWidth = Math.min(460, Math.max(320, window.innerWidth - 16));
      const rect = triggerRef?.current?.getBoundingClientRect();
      const fallbackLeft = Math.max(8, Math.round((window.innerWidth - panelWidth) / 2));
      const left = rect
        ? Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - panelWidth - 8))
        : fallbackLeft;
      const top = rect ? rect.bottom + 8 : 64;
      const maxHeight = Math.max(320, window.innerHeight - top - 12);

      setDesktopPosition({ top, left, width: panelWidth, maxHeight });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, isMobile, triggerRef]);

  useEffect(() => {
    if (!open || isMobile) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || triggerRef?.current?.contains(target)) return;
      onClose();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open, isMobile, onClose, triggerRef]);

  // Keys, read through a ref so the listener is added once.
  const keys = useRef({ list, focusedIndex, select, switching, onClose, picking });
  useEffect(() => { keys.current = { list, focusedIndex, select, switching, onClose, picking }; });
  useEffect(() => {
    if (!open) return;

    const handler = (e: KeyboardEvent) => {
      // Keys aimed at something else, such as the palette opened over it, are theirs.
      if (e.target instanceof Node && e.target !== document.body && !panelRef.current?.contains(e.target)) return;
      const { list, focusedIndex, select, switching, onClose, picking } = keys.current;
      const inSearch = document.activeElement === searchInputRef.current;
      // ⌘K and Ctrl+K are the palette's.
      const letter = !inSearch && !e.metaKey && !e.ctrlKey && !e.altKey;
      const move = (step: 1 | -1) => {
        let at = focusedIndex;
        do at += step; while (at >= 0 && at < list.length && list[at]?.type !== "cluster");
        const next = list[at];
        if (next?.type === "cluster") setFocused(next.row.name);
      };
      let handled = true;
      // Esc leaves picking first, then closes.
      if (e.key === "Escape") {
        if (picking) setPicking(false);
        else onClose();
      } else if (e.key === " " && picking && !inSearch && !(e.target instanceof Element && e.target.closest("button, a"))) {
        const row = list[focusedIndex];
        if (row?.type === "cluster") void select(row.row);
      }
      else if (e.key === "ArrowDown" || (e.key === "j" && letter)) move(1);
      else if (e.key === "ArrowUp" || (e.key === "k" && letter)) move(-1);
      else if (e.key === "/" && letter) searchInputRef.current?.focus();
      else if (e.key === "Enter" && !(e.target instanceof Element && !inSearch && e.target.closest("button, a"))) {
        // Enter on a button or link inside the dialog does what that one does.
        const row = list[focusedIndex];
        if (row?.type === "cluster" && !switching) void select(row.row);
      } else handled = false;
      if (handled) {
        e.preventDefault();
        // The page under the dialog has its own j/k and Enter.
        e.stopPropagation();
      }
    };

    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [open]);

  // Scroll focused item into view
  useEffect(() => {
    if (focusedIndex >= 0) virtualizer.scrollToIndex(focusedIndex, { align: "auto" });
  }, [focusedIndex, virtualizer]);

  if (!open) return null;

  const loading = rows.length === 0 && contexts.isLoading;

  return (
    <>
      {isMobile && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm"
          onClick={onClose}
          aria-hidden="true"
        />
      )}

      {/* Dialog / popover */}
      <div
        ref={(node) => {
          panelRef.current = node;
          if (trapRef) {
            trapRef.current = node;
          }
        }}
        role="dialog"
        aria-modal={isMobile ? "true" : "false"}
        aria-label={t("clusterSwitcher.switchClusterContext")}
        {...{ [HOLDS_NO_CHANGE]: "" }}
        className={cn(
          "kg-dropdown-surface z-50 flex flex-col bg-surface-elevated shadow-2xl",
          isMobile
            ? "fixed inset-0"
            : "fixed rounded-xl border border-border",
        )}
        style={isMobile ? undefined : { top: desktopPosition.top, left: desktopPosition.left, width: desktopPosition.width, maxHeight: desktopPosition.maxHeight }}
      >
        {/* Header */}
        <div className="flex items-center gap-2 px-4 pt-3 pb-2">
          <h2 className="flex-1 text-sm font-semibold text-content">
            {picking ? t("clusterSwitcher.lists.title") : t("clusterSwitcher.switchCluster")}
          </h2>
          <Link
            to="/clusters"
            onClick={onClose}
            className="rounded px-1.5 py-0.5 text-xs text-content-secondary hover:bg-surface-inset hover:text-content"
          >
            {t("clusterSwitcher.allClusters")}
          </Link>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-surface-inset transition-colors"
            aria-label={t("clusterSwitcher.closeClusterSwitcher")}
          >
            <X className="w-4 h-4 text-content-tertiary" aria-hidden="true" />
          </button>
        </div>

        {/* Search */}
        <div className="px-4 pb-2">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-content-tertiary pointer-events-none" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setFocused(undefined); }}
              placeholder={t("clusterSwitcher.searchClusters")}
              className="kg-input w-full pl-9 pr-8"
              aria-label={t("clusterSwitcher.searchClusters2")}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              // The marked row, once the list has drawn it (scrollToIndex brings it in).
              aria-activedescendant={focusedIndex >= 0 && virtualizer.getVirtualItems().some((v) => v.index === focusedIndex) ? optionId(focusedIndex) : undefined}
            />
            {search && (
              <button
                type="button"
                onClick={() => { setSearch(""); searchInputRef.current?.focus(); }}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-surface-inset"
                aria-label={t("common.clearSearch")}
              >
                <X className="w-3.5 h-3.5 text-content-tertiary" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* The clusters lists show; Choose checks others in the list below. */}
        {rows.length > 1 && (
          <div className="mx-4 mb-2 flex items-center gap-2 rounded-md bg-surface-inset px-2.5 py-1.5 text-xs">
            <Layers className="size-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-content-secondary">
              {shownInLists.length > 1
                ? t("clusterSwitcher.lists.showing", { clusters: shownInLists.join(", ") })
                : t("clusterSwitcher.lists.onlyCurrent", { cluster: currentContext })}
            </span>
            {picking && shownInLists.length > 1 && (
              <button type="button" onClick={() => setListClusters([])} className="shrink-0 rounded px-1.5 py-0.5 text-content-secondary hover:bg-surface-hover hover:text-content">
                {t("clusterSwitcher.lists.only", { cluster: currentContext })}
              </button>
            )}
            <button
              type="button"
              onClick={() => { setPicking(!picking); searchInputRef.current?.focus(); }}
              aria-pressed={picking}
              className={cn("shrink-0 rounded px-1.5 py-0.5 font-medium", picking ? "bg-accent text-accent-contrast" : "text-content-link hover:bg-surface-hover")}
            >
              {picking ? t("clusterSwitcher.lists.done") : t("clusterSwitcher.lists.choose")}
            </button>
          </div>
        )}

        {/* State filters, as on the Clusters page; a short list doesn't need them. */}
        {longList && (problemCount > 0 || unreachableCount > 0) && (
          <div className="px-4 pb-2 flex flex-wrap gap-1.5" role="group" aria-label={t("clusterSwitcher.quickFilters")}>
            {problemCount > 0 && (
              <StateFilter
                className="h-6 px-2"
                pressed={hasKeyword(search, "problems")}
                onClick={() => { setSearch(toggleKeyword(search, "problems")); setFocused(undefined); }}
                dot={rows.some((r) => r.state === "error") ? "bg-status-error" : "bg-status-warning"}
                label={t("fleet.withProblems", { count: problemCount })}
              />
            )}
            {unreachableCount > 0 && (
              <StateFilter
                className="h-6 px-2"
                pressed={hasKeyword(search, "unreachable")}
                onClick={() => { setSearch(toggleKeyword(search, "unreachable")); setFocused(undefined); }}
                dot="bg-content-tertiary"
                label={t("fleet.unreachableCount", { count: unreachableCount })}
              />
            )}
          </div>
        )}

        {/* Count */}
        <div className="px-4 pb-1 text-xs text-content-tertiary tabular-nums" role="status">
          {!loading && (search ? t("fleet.shownOf", { shown: clusterCount, total: rows.length }) : t("fleet.count", { count: rows.length }))}
        </div>

        {/* Virtualized list */}
        <div
          ref={scrollRef}
          id={listId}
          className="flex-1 overflow-auto min-h-0 border-t border-border"
          role="listbox"
          aria-label={picking ? t("clusterSwitcher.lists.listLabel") : t("clusterSwitcher.clusterList")}
          aria-multiselectable={picking || undefined}
          aria-busy={loading || undefined}
        >
          {loading ? (
            <div className="space-y-2 p-3">
              {[0, 1, 2].map((i) => <div key={i} className="h-6 kg-skeleton" />)}
            </div>
          ) : list.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 px-4 text-center">
              <Server className="w-10 h-10 text-content-tertiary mb-3" aria-hidden="true" />
              <p className="text-sm text-content-secondary">
                {search ? t("fleet.noMatch", { query: search }) : t("fleet.noClusters")}
              </p>
            </div>
          ) : (
            <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const item = list[virtualRow.index];
                if (!item) return null;
                return (
                  <div
                    key={item.id}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    {item.type === "header" ? (
                      <SectionHeader icon={item.icon} label={item.label} />
                    ) : (
                      <ClusterOption
                        id={optionId(virtualRow.index)}
                        row={item.row}
                        back={item.back}
                        isFocused={virtualRow.index === focusedIndex}
                        isSwitching={switching === item.row.name}
                        onSelect={(row) => void select(row)}
                        onFocus={setFocused}
                        pick={picking ? shownInLists.includes(item.row.name) : undefined}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Key hints; a phone has no keyboard for them. */}
        <div className={cn("px-4 py-2 border-t border-border text-xs text-content-tertiary flex items-center gap-3", isMobile && "hidden")} aria-hidden="true">
          <span><Kbd>↑↓</Kbd> {t("clusterSwitcher.navigate")}</span>
          <span><Kbd>{/* i18n-ignore */}Enter</Kbd> {picking ? t("clusterSwitcher.lists.toggle") : t("clusterSwitcher.switch")}</span>
          <span><Kbd>{/* i18n-ignore */}Esc</Kbd> {t("clusterSwitcher.close")}</span>
          <span><Kbd>/</Kbd> {t("clusterSwitcher.search")}</span>
        </div>
      </div>
    </>
  );
}

/** Section header row (Pinned / Recent / Other clusters). */
function SectionHeader({ icon: Icon, label }: { icon: React.ElementType; label: string }) {
  return (
    <div className="flex h-full items-center gap-2 px-4 text-xs font-medium text-content-tertiary bg-surface-inset" role="presentation">
      <Icon className="w-3.5 h-3.5" aria-hidden="true" />
      {label}
    </div>
  );
}

/** The state in one line, then the provider and version when the cluster told them. */
function HealthLine({ row }: { row: FleetRow }) {
  const parts = row.state === "error" || row.state === "warn" ? problemCounts(row) : [];
  const meta = [row.provider, row.version].filter(Boolean);
  return (
    <span className="mt-0.5 block truncate text-xs text-content-secondary">
      {parts.length > 0 ? (
        <>
          {parts.map((p, i) => (
            <span key={p.className} className={p.className}>{p.text}{i < parts.length - 1 && ", "}</span>
          ))}
          {row.partial && <span className="text-content-tertiary"> {t("fleet.partialShort")}</span>}
        </>
      ) : stateText(row)}
      {/* What to do about it, in the row: a title shows on hover only. */}
      {(row.state === "unreachable" || row.state === "slow" || row.state === "refused") && ` ${reasonText(row).next}`}
      {meta.map((m) => <span key={m} className="text-content-tertiary"> · {m}</span>)}
    </span>
  );
}

/** Single cluster row in the switcher list. */
const ClusterOption = React.memo(function ClusterOption({
  id,
  row,
  back,
  isFocused,
  isSwitching,
  onSelect,
  onFocus,
  pick,
}: {
  id: string;
  row: FleetRow;
  /** The cluster switched from last, shown as Back to it. */
  back?: boolean;
  isFocused: boolean;
  isSwitching: boolean;
  onSelect: (row: FleetRow) => void;
  onFocus: (name: string) => void;
  /** While picking clusters for lists: whether lists show this one. */
  pick?: boolean;
}) {
  const reason = row.state === "unreachable" || row.state === "slow" || row.state === "refused" ? reasonText(row) : undefined;
  const picking = pick !== undefined;
  const shown = useClusterName(row.name);
  const marks = useClusterMarks(row.name);
  // What the row shows, in its order (WCAG 2.5.3), then what it shows as icons.
  const named = shown.renamed ? `${shown.name} ${row.name}` : row.name;
  const label = [
    back ? t("clusterSwitcher.backTo", { cluster: named }) : named,
    row.current && t("fleet.current"),
    marks.production && t("clusterMarks.production"),
    marks.readOnly && t("clusterMarks.readOnly"),
    stateText(row),
    reason?.next,
    row.provider,
    row.version,
    row.pinned && t("fleet.pinned"),
    picking && row.current && t("clusterSwitcher.lists.always"),
  ];
  return (
    <button
      id={id}
      type="button"
      onClick={() => onSelect(row)}
      onMouseEnter={() => onFocus(row.name)}
      disabled={isSwitching}
      role="option"
      // The arrow keys move through the options from the search box, not Tab.
      tabIndex={-1}
      aria-selected={picking ? pick : row.current}
      aria-disabled={picking && row.current ? true : undefined}
      aria-label={label.filter(Boolean).join(", ")}
      data-state={row.state}
      title={reason ? `${reason.what} ${reason.next}` : undefined}
      className={cn(
        "w-full h-full flex items-center gap-3 px-4 text-left transition-colors",
        "hover:bg-surface-inset",
        row.current && "bg-accent/5",
        isFocused && "bg-surface-inset",
        isSwitching && "opacity-60 cursor-wait",
        picking && row.current && "cursor-default",
      )}
    >
      {picking && (
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded border",
            pick ? "border-accent bg-accent text-accent-contrast" : "border-border-secondary",
            row.current && "opacity-60",
          )}
        >
          {pick && <Check className="size-3" />}
        </span>
      )}
      <span
        aria-hidden="true"
        title={stateLabel(row)}
        className={cn("size-2 shrink-0 rounded-full", STATE_DOT[row.state])}
      />
      <span className="min-w-0 flex-1">
        {/* Spaces between the row's words in its text, as on screen. */}
        <span className="flex items-center gap-2">
          {back ? (
            <span className="flex min-w-0 items-center gap-1 whitespace-nowrap text-[0.8125rem] text-content">
              <Trans k="clusterSwitcher.backTo" values={{ cluster: <ClusterName context={row.name} className="min-w-0" /> }} />
            </span>
          ) : (
            <ClusterName context={row.name} className="text-[0.8125rem] text-content" />
          )}
          {row.pinned && <Pin className="size-3 shrink-0 text-content-tertiary" aria-hidden="true" />}
          {row.current && (
            <>
              {" "}
              <span className="shrink-0 rounded border border-border px-1 text-xs leading-4 text-content-secondary">{t("fleet.current")}</span>
            </>
          )}
          {" "}
          <ClusterMarkTags name={row.name} />
        </span>
        {" "}
        <HealthLine row={row} />
      </span>
    </button>
  );
});
