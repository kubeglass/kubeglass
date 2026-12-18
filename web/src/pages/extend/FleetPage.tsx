// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Clusters › All clusters: every kubeconfig context in one list, with its
 * health and problems, and for one that doesn't answer, why and what to do.
 * j/k move, Enter switches, o opens a row, p pins, / filters.
 */
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Server } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { ClusterList } from "@/components/fleet/ClusterList";
import { buildRows, filterRows, type FleetRow, hasKeyword, isProblem, isUnreachable, type RowActions, toggleKeyword } from "@/components/fleet/fleetRows";
import { StateFilter } from "@/components/fleet/StateFilter";
import { useFleetHealth } from "@/components/fleet/useFleetData";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState } from "@/components/shared/EmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Kbd } from "@/components/ui";
import { useClustersProblems } from "@/hooks/cluster/useProblems";
import { useSwitchContext } from "@/hooks/cluster/useSwitchContext";
import { useContexts } from "@/hooks/kube-query/resource-hooks";
import { useWhoAmI } from "@/hooks/security/usePermissions";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { t } from "@/i18n";
import { activateDemoMode, apiClient } from "@/lib/api";
import { useKeyView } from "@/lib/key-views";
import { isTypingTarget } from "@/lib/typing-target";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";

export const FleetPage = memo(function FleetPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // The box keeps what is typed; the address follows once typing rests.
  const { draft: query, setDraft: setQuery } = useDraftSearchParam("q");

  const current = useAppStore((s) => s.currentContext);
  const pinned = useFleetStore((s) => s.pinnedClusters);
  const pinCluster = useFleetStore((s) => s.pinCluster);
  const unpinCluster = useFleetStore((s) => s.unpinCluster);

  const contexts = useContexts();
  const fleet = useFleetHealth();
  const problems = useClustersProblems();
  const { data: me } = useWhoAmI();

  const rows = useMemo(
    () => buildRows({ contexts: contexts.data, fleet: fleet.data?.clusters, problems: problems.data, problemsError: problems.error, current, pinned }),
    [contexts.data, fleet.data, problems.data, problems.error, current, pinned],
  );
  const shown = useMemo(() => filterRows(rows, query), [rows, query]);
  const problemCount = rows.filter(isProblem).length;
  const unreachableCount = rows.filter(isUnreachable).length;

  const [focused, setFocused] = useState<string>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }, []);

  const { switchTo, switching } = useSwitchContext();
  // Spins after a click until the answers are in; the background polls stay quiet.
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ["contexts"] }),
      queryClient.invalidateQueries({ queryKey: ["fleet", "health"] }),
      queryClient.invalidateQueries({ queryKey: ["contexts-problems"] }),
    ]).finally(() => setRefreshing(false));
  }, [queryClient]);

  const removeCluster = useCallback(async (name: string) => {
    const ok = await confirm({
      title: t("fleet.removeTitle", { name }),
      description: t("fleet.removeBody"),
      confirmLabel: t("fleet.remove"),
      variant: "danger",
    });
    if (!ok) return;
    try {
      await apiClient.delete(`/api/v1/connect/clusters/${encodeURIComponent(name)}`);
      kubeToast.success(t("fleet.removed", { name }));
      refresh();
    } catch (err) {
      kubeToast.apiError(t("fleet.removeFailed", { name }), err);
    }
  }, [refresh]);

  const canRemove = !!me && me.isAdmin !== false && !me.readOnly;
  const actions = useMemo<RowActions>(() => ({
    switchTo: (name) => void switchTo(name),
    togglePin: (name) => (pinned.includes(name) ? unpinCluster(name) : pinCluster(name)),
    recheck: refresh,
    remove: canRemove ? (name) => void removeCluster(name) : undefined,
    switching,
  }), [switchTo, switching, pinned, pinCluster, unpinCluster, canRemove, refresh, removeCluster]);

  const filterRef = useRef<HTMLInputElement>(null);
  useFilterFocus(filterRef);
  useFleetKeys({
    rows: shown,
    focused,
    setFocused,
    expanded,
    toggle,
    // A cluster that doesn't answer can't be switched to; Enter shows why instead.
    open: (row) => {
      if (row.current) void navigate("/");
      else if (row.state === "unreachable" || row.state === "refused") toggle(row.name);
      else actions.switchTo(row.name);
    },
    pin: (row) => actions.togglePin(row.name),
    clear: () => {
      if (query) setQuery("");
      else setFocused(undefined);
    },
  });

  if (contexts.isError && !contexts.data && !fleet.data) {
    return <QueryError error={contexts.error} onRetry={() => void contexts.refetch()} headings={{ failed: t("fleet.errorLoad") }} />;
  }

  const loading = contexts.isLoading && !fleet.data;
  if (!loading && rows.length === 0) {
    return (
      <EmptyState
        icon={<Server className="size-7 text-content-tertiary" />}
        title={t("fleet.noClusters")}
        description={t("fleet.noClustersBody")}
        action={me?.isAdmin === false ? undefined : { label: t("fleet.addCluster"), onClick: () => void navigate("/clusters?tab=add"), variant: "primary" }}
        secondaryAction={{
          label: t("fleet.trySampleData"),
          onClick: () => {
            activateDemoMode();
            void queryClient.invalidateQueries();
          },
        }}
      />
    );
  }

  const empty = loading ? (
    <div className="space-y-2 p-3" aria-busy>
      {[0, 1, 2].map((i) => <div key={i} className="h-6 kg-skeleton" />)}
    </div>
  ) : (
    <div className="flex flex-col items-start gap-2 px-4 py-6 text-sm text-content-secondary">
      <p>{t("fleet.noMatch", { query })}</p>
      <Button size="sm" onClick={() => setQuery("")}>{t("fleet.clearFilter")}</Button>
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[12rem] max-w-xl flex-1">
          <input
            ref={filterRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); }
              if (e.key === "ArrowDown" || e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
                if (shown[0]) setFocused(shown[0].name);
              }
            }}
            placeholder={t("fleet.filterPlaceholder")}
            aria-label={t("fleet.filterLabel")}
            className="kg-input h-8 w-full px-3 pr-8 text-sm"
          />
          {!query && <Kbd className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 text-content-tertiary sm:flex">/</Kbd>}
        </div>
        {problemCount > 0 && (
          <StateFilter
            pressed={hasKeyword(query, "problems")}
            onClick={() => setQuery(toggleKeyword(query, "problems"))}
            dot={rows.some((r) => r.state === "error") ? "bg-status-error" : "bg-status-warning"}
            label={t("fleet.withProblems", { count: problemCount })}
          />
        )}
        {unreachableCount > 0 && (
          <StateFilter
            pressed={hasKeyword(query, "unreachable")}
            onClick={() => setQuery(toggleKeyword(query, "unreachable"))}
            dot="bg-content-tertiary"
            label={t("fleet.unreachableCount", { count: unreachableCount })}
          />
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          iconLeft={<RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />}
          onClick={refresh}
        >
          {t("fleet.refresh")}
        </Button>
      </div>

      <ClusterList rows={shown} focused={focused} expanded={expanded} onFocus={setFocused} onToggle={toggle} actions={actions} empty={empty} />

      <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-content-tertiary">
        <span className="tabular-nums" role="status">
          {shown.length === rows.length ? t("fleet.count", { count: rows.length }) : t("fleet.shownOf", { shown: shown.length, total: rows.length })}
        </span>
        <span className="hidden sm:inline">
          <Kbd>j</Kbd> <Kbd>k</Kbd> {t("fleet.keys.move")} · <Kbd>{/* i18n-ignore */}Enter</Kbd> {t("fleet.keys.switch")} · <Kbd>o</Kbd> {t("fleet.keys.details")} · <Kbd>p</Kbd> {t("fleet.keys.pin")}
        </span>
      </footer>
    </div>
  );
});

export default FleetPage;


interface FleetKeys {
  rows: FleetRow[];
  focused?: string;
  setFocused: (name: string | undefined) => void;
  expanded: ReadonlySet<string>;
  toggle: (name: string) => void;
  open: (row: FleetRow) => void;
  pin: (row: FleetRow) => void;
  clear: () => void;
}

/** k9s-style keys on the page, as in the resource lists. */
function useFleetKeys(k: FleetKeys) {
  useKeyView("clusters");
  const ref = useRef(k);
  useEffect(() => { ref.current = k; });
  useEffect(() => {
    let lastG = 0;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (isTypingTarget(target)) return;
      if (target?.closest("[role=menu]")) return;
      if ((e.key === "Enter" || e.key === " ") && target?.closest("button, a")) return;
      if (document.querySelector("[role=dialog][aria-modal=true]:not([inert]):not([aria-hidden=true]), [role=alertdialog]:not([inert])")) return;
      if (e.altKey || e.metaKey || e.ctrlKey) return;
      const { rows, focused, setFocused, expanded, toggle, open, pin, clear } = ref.current;
      if (rows.length === 0) return;
      const index = focused ? rows.findIndex((r) => r.name === focused) : -1;
      const row = index >= 0 ? rows[index] : undefined;
      const move = (to: number) => {
        e.preventDefault();
        setFocused(rows[Math.max(0, Math.min(rows.length - 1, to))]!.name);
      };
      switch (e.key) {
        case "j": case "ArrowDown": move(index + 1); return;
        case "k": case "ArrowUp": move(index < 0 ? 0 : index - 1); return;
        case "G": case "End": move(rows.length - 1); return;
        case "Home": move(0); return;
        case "g": {
          const now = Date.now();
          if (now - lastG < 500) move(0);
          lastG = now;
          return;
        }
        case "Escape":
          if (row && expanded.has(row.name)) toggle(row.name);
          else clear();
          return;
      }
      if (!row) return;
      switch (e.key) {
        case "Enter": e.preventDefault(); open(row); break;
        case "o": case " ": e.preventDefault(); toggle(row.name); break;
        case "ArrowRight": case "l": if (!expanded.has(row.name)) { e.preventDefault(); toggle(row.name); } break;
        case "ArrowLeft": case "h": if (expanded.has(row.name)) { e.preventDefault(); toggle(row.name); } break;
        case "p": e.preventDefault(); pin(row); break;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}
