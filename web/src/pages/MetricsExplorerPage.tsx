// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Interactive PromQL query editor and visualizer with Monaco editing,
 * chart/table results, persistent history, and a preset library.
 */
import type MonacoEditorType from "@monaco-editor/react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Clock,
  Code2,
  Cpu,
  Database,
  DollarSign,
  Download,
  Globe,
  HardDrive,
  Heart,
  History,
  Layers,
  Loader2,
  Lock,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Search,
  Server,
  Shield,
  Sparkles,
  Table2,
  Terminal,
  Trash2,
  XCircle,
  Zap,
} from "lucide-react";
import {
  memo,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useSearchParams } from "react-router";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from "recharts";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { HINT_PADDING, useEditorKeys } from "@/components/editor/editorKeys";
import { MonacoEditor } from "@/components/editor/lazyMonaco";
import { StandalonePageHeader } from "@/components/shared/StandalonePageHeader";
import { Tooltip } from "@/components/ui";
import { Button } from "@/components/ui";
import { SearchInput } from "@/components/ui/SearchInput";
import { ViewSwitch } from "@/components/ui/ViewSwitch";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import type {
  InstantResult,
  PromQueryRequest,
  PromQueryResponse,
  QueryPreset,
  TimeSeries,
} from "@/hooks/observability/usePromQuery";
import {
  usePromQueryMutation,
  useQueryPresets,
} from "@/hooks/observability/usePromQuery";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { useQueryHistory } from "@/hooks/useQueryHistory";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { t, Trans } from "@/i18n";
import { ApiError } from "@/lib/api";
import { formatDateTime } from "@/lib/date-format";
import { lttbDownsample } from "@/lib/downsample";
import { presetDescription, presetKey, presetName } from "@/lib/query-presets";
import { cn, timeAgo } from "@/lib/utils";
import { selectResolvedTheme, useAppStore } from "@/stores/appStore";
// Constants

const TIME_RANGES = [
  { label: "15m", value: 15 * 60 },
  { label: "1h", value: 60 * 60 },
  { label: "6h", value: 6 * 60 * 60 },
  { label: "24h", value: 24 * 60 * 60 },
  { label: "7d", value: 7 * 24 * 60 * 60 },
] as const;

const CHART_COLORS = [
  { stroke: "#6366f1", fill: "#6366f1" }, // indigo
  { stroke: "#06b6d4", fill: "#06b6d4" }, // cyan
  { stroke: "#f59e0b", fill: "#f59e0b" }, // amber
  { stroke: "#10b981", fill: "#10b981" }, // emerald
  { stroke: "#f43f5e", fill: "#f43f5e" }, // rose
  { stroke: "#8b5cf6", fill: "#8b5cf6" }, // violet
  { stroke: "#ec4899", fill: "#ec4899" }, // pink
  { stroke: "#14b8a6", fill: "#14b8a6" }, // teal
];

type ResultTab = "chart" | "table" | "raw";

// Define KubeGlass Monaco themes for PromQL

function definePromQLThemes(monaco: Parameters<NonNullable<Parameters<typeof MonacoEditorType>[0]["beforeMount"]>>[0]) {
  monaco.editor.defineTheme("kg-promql-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "c084fc" },
      { token: "string", foreground: "6ee7b7" },
      { token: "number", foreground: "fbbf24" },
      { token: "comment", foreground: "8291a7", fontStyle: "italic" },
    ],
    colors: {
      "editor.background": "#0f172a",
      "editor.foreground": "#e2e8f0",
      "editor.lineHighlightBackground": "#1e293b",
      "editorCursor.foreground": "#06b6d4",
      "editor.selectionBackground": "#334155",
      "editorLineNumber.foreground": "#8291a7",
      "editorLineNumber.activeForeground": "#94a3b8",
    },
  });
  monaco.editor.defineTheme("kg-promql-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "7c3aed" },
      { token: "string", foreground: "047857" },
      { token: "number", foreground: "b45309" },
      { token: "comment", foreground: "5b6b80", fontStyle: "italic" },
    ],
    colors: {
      "editor.background": "#f8fafc",
      "editor.foreground": "#1e293b",
      "editor.lineHighlightBackground": "#f1f5f9",
      "editorCursor.foreground": "#0891b2",
      "editor.selectionBackground": "#e2e8f0",
      "editorLineNumber.foreground": "#64748b",
      "editorLineNumber.activeForeground": "#334155",
    },
  });
}

// Category icon map & role/complexity helpers

const CATEGORY_ICONS: Record<string, typeof Activity> = {
  Cluster: Globe,
  Nodes: Server,
  Pods: Layers,
  Workloads: Cpu,
  Network,
  "API Server": Zap,
  etcd: Database,
  Scheduler: Clock,
  CoreDNS: Globe,
  Storage: HardDrive,
  "SLOs & Reliability": Heart,
  "Resource Efficiency": DollarSign,
  Security: Shield,
  Ingress: Globe,
  Application: Code2,
  Kubelet: Server,
  Prometheus: Activity,
};

/** The server's category names that have a translation; the products' own names (etcd, CoreDNS, Kubelet) stay. */
const CATEGORY_KEYS: Record<string, string> = {
  "API Server": "apiServer",
  Application: "application",
  Cluster: "cluster",
  Ingress: "ingress",
  Network: "network",
  Nodes: "nodes",
  Pods: "pods",
  "Resource Efficiency": "efficiency",
  "SLOs & Reliability": "reliability",
  Scheduler: "scheduler",
  Security: "security",
  Storage: "storage",
  Workloads: "workloads",
};

/** A preset's category in the UI language. */
function categoryText(category: string): string {
  const key = CATEGORY_KEYS[category];
  return key ? t(`metricsExplorer.category.${key}`) : category;
}

/** A preset's query type in the words of the Range / Instant toggle. */
function queryTypeText(type: string): string {
  if (type === "range") return t("metricsExplorer.range");
  if (type === "instant") return t("metricsExplorer.instant");
  return type;
}

// Text-safe status colors on their tints, a step up for each; the chart red
// on its tint was 4.0:1 in light.
const COMPLEXITY_CONFIG = {
  basic: { get label() { return t("metricsExplorer.basic"); }, class: "bg-status-success-muted text-status-success" },
  intermediate: { get label() { return t("metricsExplorer.mid"); }, class: "bg-status-warning-muted text-status-warning" },
  advanced: { get label() { return t("metricsExplorer.adv"); }, class: "bg-status-high-muted text-status-high" },
} as const;

// Preset sidebar with search & complexity badges

function PresetSidebar({
  presets,
  onSelect,
  collapsed,
  onToggle,
  activeQuery,
}: {
  presets: QueryPreset[];
  onSelect: (p: QueryPreset) => void;
  collapsed: boolean;
  onToggle: () => void;
  activeQuery: string;
}) {
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const isSearchPending = search !== deferredSearch;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [justSelected, setJustSelected] = useState<string | null>(null);
  const justSelectedTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useFilterFocus(searchInputRef);

  useEffect(() => () => { clearTimeout(justSelectedTimerRef.current); }, []);

  const filtered = useMemo(() => {
    if (!deferredSearch.trim()) return presets;
    const q = deferredSearch.toLowerCase();
    return presets.filter(
      (p) =>
        presetName(p).toLowerCase().includes(q) ||
        presetDescription(p).toLowerCase().includes(q) ||
        p.query.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        categoryText(p.category).toLowerCase().includes(q) ||
        p.tags?.some((item) => item.toLowerCase().includes(q)) ||
        // The badges' words as shown, and the server's for the complexity.
        queryTypeText(p.type).toLowerCase().includes(q) ||
        COMPLEXITY_CONFIG[p.complexity ?? "basic"].label.toLowerCase().includes(q) ||
        p.complexity?.toLowerCase().includes(q),
    );
  }, [deferredSearch, presets]);

  const grouped = useMemo(() => {
    const map: Record<string, QueryPreset[]> = {};
    for (const p of filtered) {
      (map[p.category] ??= []).push(p);
    }
    return map;
  }, [filtered]);

  // Every category is open while searching; otherwise the first one starts open.
  const firstCategory = Object.keys(grouped)[0];
  const isCategoryOpen = (cat: string) => (search.trim() ? true : (expanded[cat] ?? cat === firstCategory));

  const handleSelect = useCallback((p: QueryPreset) => {
    onSelect(p);
    setJustSelected(presetKey(p));
    clearTimeout(justSelectedTimerRef.current);
    justSelectedTimerRef.current = setTimeout(() => setJustSelected(null), 1200);
  }, [onSelect]);

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggle}
        className="hidden lg:flex items-center justify-center w-10 h-10 rounded-xl
                   bg-surface-elevated border border-border hover:border-accent/40
                   transition-all duration-150 group"
        aria-label={t("metricsExplorer.expandQueryLibrary")}
      >
        <PanelLeftOpen className="w-4 h-4 text-content-tertiary group-hover:text-accent transition-colors" />
      </button>
    );
  }

  return (
    <aside className="hidden lg:flex flex-col w-[300px] shrink-0" aria-label={t("metricsExplorer.queryLibrary")}>
      <div className="kg-card flex flex-col overflow-hidden h-fit max-h-[calc(100vh-180px)] sticky top-6">
        {/* Header */}
        <div className="flex items-center gap-2 px-4 py-3 border-b border-border">
          <BookOpen className="w-4 h-4 text-accent" />
          <span className="text-xs font-semibold text-content-secondary flex-1">
            {t("metricsExplorer.queryLibrary")}
          </span>
          <span className="text-xs font-medium text-accent bg-accent-muted px-1.5 py-0.5 rounded-md tabular-nums">
            {filtered.length}
            {filtered.length !== presets.length && (
              <span className="text-content-tertiary">/{presets.length}</span>
            )}
          </span>
          <button
            type="button"
            onClick={onToggle}
            className="p-1 rounded-md hover:bg-surface-inset transition-colors"
            aria-label={t("metricsExplorer.collapseQueryLibrary")}
          >
            <PanelLeftClose className="w-3.5 h-3.5 text-content-tertiary" />
          </button>
        </div>

        {/* Search */}
        <div className="px-3 py-2 border-b border-border">
          <SearchInput
            ref={searchInputRef}
            value={search}
            onChange={setSearch}
            isPending={isSearchPending}
            placeholder={t("metricsExplorer.searchQueriesCategoriesRoles")}
            shortPlaceholder={t("common.searchPlaceholder")}
            shortcut="/"
            aria-label={t("metricsExplorer.searchQueryLibrary")}
            className="py-1.5 text-xs"
          />
        </div>

        {/* Groups */}
        <div className="overflow-y-auto flex-1 divide-y divide-border">
          {Object.keys(grouped).length === 0 && (
            <div className="flex flex-col items-center justify-center py-8 gap-2">
              <Search className="w-5 h-5 text-content-tertiary" />
              <p className="text-xs text-content-tertiary">{t("metricsExplorer.noMatchingQueries")}</p>
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="text-xs text-accent hover:underline font-medium"
                >
                  {t("common.clearFilters")}
                </button>
              )}
            </div>
          )}
          {Object.entries(grouped).map(([cat, items]) => {
            const isOpen = isCategoryOpen(cat);
            const ExpandIcon = isOpen ? ChevronDown : ChevronRight;
            const CatIcon = CATEGORY_ICONS[cat] ?? Zap;
            return (
              <div key={cat}>
                <button
                  type="button"
                  onClick={() =>
                    setExpanded((prev) => ({ ...prev, [cat]: !isOpen }))
                  }
                  className="w-full flex items-center gap-2 px-4 py-2.5 text-left
                             hover:bg-surface-inset/50 transition-colors group"
                  aria-expanded={isOpen}
                >
                  <ExpandIcon className="w-3 h-3 text-content-tertiary shrink-0 transition-transform duration-150" />
                  <CatIcon className="w-3.5 h-3.5 text-content-secondary group-hover:text-accent transition-colors shrink-0" />
                  <span className="text-xs font-medium text-content">{categoryText(cat)}</span>
                  <span className="ml-auto text-xs text-content-tertiary tabular-nums bg-surface-inset px-1.5 py-0.5 rounded-md">
                    {items.length}
                  </span>
                </button>
                {isOpen && (
                  <div className="pb-1 animate-fade-in">
                    {items.map((p) => {
                      const cplx = COMPLEXITY_CONFIG[p.complexity ?? "basic"];
                      const isActive = activeQuery === p.query;
                      const wasJustSelected = justSelected === presetKey(p);
                      return (
                        <Tooltip
                          key={presetKey(p)}
                          placement="right"
                          maxWidth={320}
                          className="flex w-full"
                          content={
                            <>
                              <span className="flex items-center gap-1.5 mb-2">
                                <Code2 className="w-3 h-3 text-accent" />
                                <span className="font-semibold text-content-secondary">
                                  {t("metricsExplorer.queryPreview")}
                                </span>
                              </span>
                              <code className="block text-xs font-mono text-content-secondary leading-relaxed
                                               bg-surface-inset/50 rounded-lg p-2.5 break-all max-h-[120px] overflow-y-auto">
                                {p.query}
                              </code>
                              <span className="block text-xs text-content-tertiary mt-2 italic">
                                {t("metricsExplorer.clickToLoadExecute")}
                              </span>
                            </>
                          }
                        >
                          <button
                            type="button"
                            onClick={() => handleSelect(p)}
                            className={cn(
                              "w-full text-left px-5 py-2.5 transition-all duration-150 group relative",
                              isActive
                                ? "bg-accent-muted/50 border-l-2 border-l-accent"
                                : "hover:bg-accent-muted/30 border-l-2 border-l-transparent hover:border-l-accent/40",
                              wasJustSelected && "bg-status-success-muted/30",
                            )}
                          >
                            <div className="flex items-center gap-2">
                              {wasJustSelected ? (
                                <Check className="w-3 h-3 text-status-success shrink-0 animate-fade-in" />
                              ) : (
                                <Zap className={cn(
                                  "w-3 h-3 shrink-0 transition-colors",
                                  isActive ? "text-accent" : "text-content-tertiary group-hover:text-accent",
                                )} />
                              )}
                              <p className={cn(
                                "text-xs font-medium transition-colors flex-1 min-w-0 break-words",
                                isActive ? "text-accent" : "text-content group-hover:text-accent",
                              )}>
                                {presetName(p)}
                              </p>
                              <span className={cn(
                                "text-xs font-bold px-1 py-0.5 rounded shrink-0",
                                cplx.class,
                              )}>
                                {cplx.label}
                              </span>
                              <span className={cn(
                                "text-xs font-medium px-1.5 py-0.5 rounded-md shrink-0",
                                p.type === "range"
                                  ? "bg-accent-purple-muted text-accent-purple"
                                  : "bg-accent-teal-muted text-accent-teal",
                              )}>
                                {queryTypeText(p.type)}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 mt-1 pl-5">
                              <p className="text-xs text-content-tertiary line-clamp-2 flex-1 min-w-0">
                                {presetDescription(p)}
                              </p>
                            </div>
                            {p.tags && p.tags.length > 0 && (
                              <div className="flex items-center gap-1 mt-1 pl-5">
                                {p.tags.slice(0, 3).map((tag) => (
                                  <span
                                    key={tag}
                                    className="text-xs font-medium text-content-tertiary bg-surface-inset px-1 py-0.5 rounded"
                                  >
                                    {tag}
                                  </span>
                                ))}
                              </div>
                            )}
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}

// Chart: area chart with gradient fills

function seriesLabel(labels: Record<string, string>): string {
  const entries = Object.entries(labels).filter(([k]) => k !== "__name__");
  if (entries.length === 0) return "value";
  if (entries.length <= 2) return entries.map(([k, v]) => `${k}="${v}"`).join(", ");
  return `${entries.slice(0, 2).map(([k, v]) => `${k}="${v}"`).join(", ")  }…`;
}

function RangeChart({ series }: { series: TimeSeries[] }) {
  const is12h = useAppStore((s) => s.timeFormat === "12h");
  const { data, keys } = useMemo(() => {
    const timeMap = new Map<number, Record<string, number>>();
    const keySet: string[] = [];

    series.forEach((s, idx) => {
      const key = seriesLabel(s.labels) || `series_${idx}`;
      keySet.push(key);
      for (const pt of s.points) {
        const ts = new Date(pt.timestamp).getTime();
        const row = timeMap.get(ts) ?? { _ts: ts };
        row[key] = pt.value;
        timeMap.set(ts, row);
      }
    });

    const sorted = Array.from(timeMap.values()).sort(
      (a, b) => (a._ts as number) - (b._ts as number),
    );

    // LTTB downsample per-key - preserves visual shape at ≤500 points
    if (sorted.length > 500 && keySet.length > 0) {
      const firstKey = keySet[0]!;
      return {
        data: lttbDownsample(
          sorted, 500,
          (r) => r._ts as number,
          (r) => (r[firstKey] as number) ?? 0,
        ),
        keys: keySet,
      };
    }

    return { data: sorted, keys: keySet };
  }, [series]);

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center py-8 text-xs text-content-tertiary">
        {t("metricsExplorer.noDataPointsReturned")}
      </div>
    );
  }

  return (
    <ResponsiveContainer width="100%" height={360}>
      <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <defs>
          {keys.map((key, i) => {
            const color = CHART_COLORS[i % CHART_COLORS.length]!;
            return (
              <linearGradient key={key} id={`grad-${i}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color.fill} stopOpacity={0.3} />
                <stop offset="95%" stopColor={color.fill} stopOpacity={0.02} />
              </linearGradient>
            );
          })}
        </defs>
        <CartesianGrid
          strokeDasharray="3 3"
          stroke="var(--border)"
          opacity={0.4}
          vertical={false}
        />
        <XAxis
          dataKey="_ts"
          type="number"
          domain={["auto", "auto"]}
          tickFormatter={(v: number) => {
            const d = new Date(v);
            return `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
          }}
          tick={{ fontSize: 10, fill: "var(--content-tertiary)" }}
          stroke="var(--border)"
          tickLine={false}
          axisLine={false}
        />
        <YAxis
          tick={{ fontSize: 10, fill: "var(--content-tertiary)" }}
          stroke="var(--border)"
          tickLine={false}
          axisLine={false}
          tickFormatter={(v: number) =>
            v >= 1_000_000
              ? `${(v / 1_000_000).toFixed(1)}M`
              : v >= 1_000
                ? `${(v / 1_000).toFixed(1)}K`
                : Number.isInteger(v) ? v.toString() : v.toFixed(2)
          }
          width={52}
        />
        <RechartsTooltip
          contentStyle={{
            background: "var(--surface-elevated)",
            border: "1px solid var(--border)",
            borderRadius: 10,
            fontSize: 11,
            boxShadow: "var(--shadow-dropdown)",
            padding: "8px 12px",
          }}
          labelFormatter={(v) => formatDateTime(Number(v), { seconds: true, hour12: is12h })}
          formatter={(value, name) => [formatValue(Number(value)), name]}
          cursor={{ stroke: "var(--accent)", strokeWidth: 1, strokeDasharray: "4 4" }}
        />
        {keys.length > 1 && (
          <Legend
            wrapperStyle={{ fontSize: 10, paddingTop: 8 }}
            iconSize={8}
            iconType="circle"
          />
        )}
        {keys.map((key, i) => {
          const color = CHART_COLORS[i % CHART_COLORS.length]!;
          return (
            <Area
              key={key}
              type="monotone"
              dataKey={key}
              stroke={color.stroke}
              strokeWidth={2}
              fill={`url(#grad-${i})`}
              dot={false}
              activeDot={{ r: 4, strokeWidth: 2, fill: "var(--surface-elevated)" }}
            />
          );
        })}
      </AreaChart>
    </ResponsiveContainer>
  );
}

// Table: instant query results with dynamic columns

function InstantTable({ results }: { results: InstantResult[] }) {
  const columns = useMemo<TableColumn<InstantResult>[]>(() => {
    // Discover label keys from data
    const set = new Set<string>();
    for (const r of results) {
      for (const k of Object.keys(r.labels)) {
        if (k !== "__name__") set.add(k);
      }
    }
    const labelKeys = Array.from(set).sort();

    const cols: TableColumn<InstantResult>[] = labelKeys.map((k) => ({
      key: k,
      label: k,
      sortValue: (r: InstantResult) => r.labels[k] ?? "",
      searchValue: (r: InstantResult) => r.labels[k] ?? "",
      render: (r: InstantResult) => (
        <span className="text-xs text-content-secondary truncate max-w-[220px]" title={r.labels[k]}>
          {r.labels[k] ?? "-"}
        </span>
      ),
    }));

    cols.push({
      key: "__value__",
      label: t("metricsExplorer.value"),
      numeric: true,
      sortValue: (r: InstantResult) => r.value,
      render: (r: InstantResult) => (
        <span className="text-xs font-mono font-semibold text-content tabular-nums">
          {formatValue(r.value)}
        </span>
      ),
    });

    return cols;
  }, [results]);

  return (
    <DataTable<InstantResult>
      columns={columns}
      data={results}
      rowKey={(r) => `${Object.entries(r.labels).sort().map(([k, v]) => `${k}=${v}`).join("&")  }&__v=${r.value}`}
      emptyMessage={t("metricsExplorer.noResults")}
      filterPlaceholder={t("search.results")}
    />
  );
}

// Helpers

function formatValue(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (!Number.isFinite(v)) return v > 0 ? "+Inf" : "-Inf";
  if (Math.abs(v) >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}G`;
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (Math.abs(v) >= 1_000) return `${(v / 1_000).toFixed(2)}K`;
  if (Number.isInteger(v)) return v.toString();
  return v.toFixed(4);
}

// Empty / Prometheus-not-configured states

function NoPrometheusState() {
  return (
    <div className="kg-card flex flex-col items-center justify-center py-10 gap-3 text-center">
      <div className="relative">
        <div className="w-16 h-16 rounded-2xl bg-status-warning-muted flex items-center justify-center">
          <AlertTriangle className="w-8 h-8 text-status-warning" />
        </div>
        <div className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-status-warning flex items-center justify-center">
          <span className="text-xs font-bold text-white">!</span>
        </div>
      </div>
      <div className="space-y-2 max-w-md">
        <h2 className="text-base font-semibold text-content">
          {t("metricsExplorer.prometheusNotConfigured")}
        </h2>
        <p className="text-sm text-content-secondary leading-relaxed">
          <Trans k="metricsExplorer.needsPrometheus" values={{ envVar: <code className="text-accent font-mono text-xs bg-accent-muted/30 px-1.5 py-0.5 rounded">{/* i18n-ignore */}KUBEGLASS_PROMETHEUS_URL</code> }} />
        </p>
        <p className="text-xs text-content-tertiary pt-2">
          <Trans
            k="metricsExplorer.useUsageTab"
            tags={{ link: (children) => <Link to="/resources/pods?sort=-cpu" className="text-accent hover:underline font-medium">{children}</Link> }}
          />
        </p>
      </div>
    </div>
  );
}

function GuidedEmptyState({
  presets,
  onSelectPreset,
}: {
  presets: QueryPreset[];
  onSelectPreset: (p: QueryPreset) => void;
}) {
  const featured = useMemo(() => {
    // Curated picks across different roles & categories
    const picks = [
      "cluster-cpu-usage",
      "crashloopbackoff-pods",
      "container-restarts",
      "api-request-latency-p99",
      "error-rate-red",
      "idle-cpu-requested-but-unused",
      "dns-query-rate",
      "pvc-almost-full-85",
    ];
    const result: QueryPreset[] = [];
    for (const id of picks) {
      const found = presets.find((p) => p.id === id);
      if (found) result.push(found);
    }
    // Fill remaining slots if we don't find all picks
    if (result.length < 8) {
      for (const p of presets) {
        if (!result.includes(p)) result.push(p);
        if (result.length >= 8) break;
      }
    }
    return result.slice(0, 8);
  }, [presets]);

  // Category counts for the summary
  const categoryCount = useMemo(() => {
    const cats = new Set(presets.map((p) => p.category));
    return cats.size;
  }, [presets]);

  return (
    <div className="flex flex-col items-center gap-8 py-8">
      {/* Hero */}
      <div className="text-center space-y-3 max-w-lg">
        <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl
                        bg-gradient-to-br from-accent-muted to-accent-purple-muted mb-2">
          <Terminal className="w-7 h-7 text-accent" />
        </div>
        <h2 className="text-base font-semibold text-content">
          {t("metricsExplorer.startExploringYourMetrics")}
        </h2>
        <p className="text-sm text-content-secondary leading-relaxed">
          <Trans
            k="metricsExplorer.queryHint"
            values={{
              shortcut: (
                <kbd className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-surface-inset
                                border border-border text-content-secondary text-xs font-mono">{/* i18n-ignore */}
                  ⌘ Enter
                </kbd>
              ),
            }}
          />
        </p>
        {presets.length > 0 && (
          <div className="flex items-center justify-center gap-4 pt-2">
            <span className="inline-flex items-center gap-1.5 text-xs text-content-tertiary">
              <BookOpen className="w-3 h-3" />
              {t("metricsExplorer.queries", { count: presets.length })}
            </span>
            <span className="w-px h-3 bg-border" />
            <span className="inline-flex items-center gap-1.5 text-xs text-content-tertiary">
              <Layers className="w-3 h-3" />
              {t("metricsExplorer.categories", { categoryCount })}
            </span>
            <span className="w-px h-3 bg-border" />
            <span className="inline-flex items-center gap-1.5 text-xs text-content-tertiary">
              <Lock className="w-3 h-3" />{/* i18n-ignore */}
              SRE · Dev · Ops · Admin · FinOps
            </span>
          </div>
        )}
      </div>

      {/* Quick-start cards */}
      {featured.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 w-full max-w-4xl">
          {featured.map((p, idx) => {
            const cplx = COMPLEXITY_CONFIG[p.complexity ?? "basic"];
            const CatIcon = CATEGORY_ICONS[p.category] ?? Zap;
            return (
              <button
                key={presetKey(p)}
                type="button"
                onClick={() => onSelectPreset(p)}
                className="kg-card p-3.5 text-left hover:border-accent/40 hover:shadow-md
                           hover:-translate-y-0.5 transition-all duration-150 group relative overflow-hidden"
                style={{ animationDelay: `${idx * 50}ms` }}
              >
                {/* Hover run indicator */}
                <div className="absolute inset-0 bg-gradient-to-br from-accent/5 to-transparent
                                opacity-0 group-hover:opacity-100 transition-opacity duration-300" />
                <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100
                                transition-all duration-150 translate-y-0.5 group-hover:translate-y-0">
                  <div className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-accent/10 text-accent">
                    <Play className="w-2.5 h-2.5" />
                    <span className="text-xs font-semibold">{t("metricsExplorer.run")}</span>
                  </div>
                </div>
                <div className="flex items-start gap-2.5 relative">
                  <div className={cn(
                    "w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5",
                    "transition-transform duration-150 group-hover:scale-110",
                    p.type === "range"
                      ? "bg-accent-purple-muted"
                      : "bg-accent-teal-muted",
                  )}>
                    <CatIcon className={cn(
                      "w-3.5 h-3.5",
                      p.type === "range" ? "text-accent-purple" : "text-accent-teal",
                    )} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-content group-hover:text-accent transition-colors line-clamp-2 break-words">
                      {presetName(p)}
                    </p>
                    <p className="text-xs text-content-tertiary mt-0.5 line-clamp-2">
                      {presetDescription(p)}
                    </p>
                    <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                      <span className={cn(
                        "text-xs font-semibold px-1.5 py-0.5 rounded-md",
                        p.type === "range"
                          ? "bg-accent-purple-muted text-accent-purple"
                          : "bg-accent-teal-muted text-accent-teal",
                      )}>
                        {queryTypeText(p.type)}
                      </span>
                      <span className={cn(
                        "text-xs font-bold px-1 py-0.5 rounded",
                        cplx.class,
                      )}>
                        {cplx.label}
                      </span>
                      <span className="text-xs text-content-tertiary">{categoryText(p.category)}</span>
                    </div>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// History panel

function HistoryPanel({
  onSelect,
  onClose,
}: {
  onSelect: (query: string, type: "instant" | "range") => void;
  onClose: () => void;
}) {
  const { history, removeEntry, clearHistory } = useQueryHistory();

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [onClose]);

  if (history.length === 0) {
    return (
      <div className="kg-card p-4 text-center">
        <History className="w-6 h-6 text-content-tertiary mx-auto mb-2" />
        <p className="text-xs text-content-tertiary">{t("metricsExplorer.noQueryHistoryYet")}</p>
      </div>
    );
  }

  return (
    <div className="kg-card overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-border">
        <History className="w-4 h-4 text-accent" />
        <span className="text-xs font-semibold text-content-secondary flex-1">
          {t("metricsExplorer.recentQueries")}
        </span>
        <button
          type="button"
          onClick={clearHistory}
          className="text-xs text-content-tertiary hover:text-status-error transition-colors"
        >
          {t("common.clearAll")}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-md hover:bg-surface-inset transition-colors"
        >
          <XCircle className="w-3.5 h-3.5 text-content-tertiary" />
        </button>
      </div>
      <div className="divide-y divide-border/50 max-h-[300px] overflow-y-auto">
        {history.map((entry) => (
          <div
            key={entry.query + entry.executedAt}
            className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-inset/50 transition-colors group"
          >
            <button
              type="button"
              onClick={() => onSelect(entry.query, entry.type)}
              className="flex-1 text-left min-w-0"
            >
              <p className="text-xs font-mono text-content truncate group-hover:text-accent transition-colors">
                {entry.query}
              </p>
              <div className="flex items-center gap-2 mt-0.5">
                <span className={cn(
                  "text-xs font-medium px-1.5 py-0.5 rounded-md",
                  entry.type === "range"
                    ? "bg-accent-purple-muted text-accent-purple"
                    : "bg-accent-teal-muted text-accent-teal",
                )}>
                  {entry.type}
                </span>
                <span className="text-xs text-content-tertiary">
                  {timeAgo(entry.executedAt)}
                </span>
                {entry.durationMs !== undefined && (
                  <span className="text-xs text-content-tertiary">{/* i18n-ignore */}
                    {entry.durationMs}ms
                  </span>
                )}
              </div>
            </button>
            <button
              type="button"
              onClick={() => removeEntry(entry.query)}
              className="p-1 rounded-md opacity-0 group-hover:opacity-100 hover:bg-surface-inset transition-all"
              aria-label={t("metricsExplorer.removeFromHistory")}
            >
              <Trash2 className="w-3 h-3 text-content-tertiary hover:text-status-error" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

// Result stats

function ResultStats({ result }: { result: PromQueryResponse }) {
  const count = result.resultType === "matrix"
    ? (result.series?.length ?? 0)
    : (result.instant?.length ?? 0);

  const points = result.resultType === "matrix"
    ? result.series?.reduce((a, s) => a + s.points.length, 0) ?? 0
    : count;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded-md
                        bg-accent-muted text-accent">
        <Activity className="w-3 h-3" />
        {result.resultType === "matrix" ? t("metricsExplorer.range") : t("metricsExplorer.instant")}
      </span>
      <span className="text-xs text-content-tertiary tabular-nums">{/* i18n-ignore */}
        {result.stats.executionTimeMs}ms
      </span>
      <span className="w-px h-3 bg-border" />
      <span className="text-xs text-content-tertiary">
        {count} {result.resultType === "matrix" ? t("metricsExplorer.series") : t("metricsExplorer.results")}
      </span>
      {result.resultType === "matrix" && (
        <>
          <span className="w-px h-3 bg-border" />
          <span className="text-xs text-content-tertiary tabular-nums">
            {t("metricsExplorer.points", { points })}
          </span>
        </>
      )}
      <span className="w-px h-3 bg-border" />
      <span className="text-xs text-content-tertiary">
        {t("metricsExplorer.via", { source: result.stats.source })}
      </span>
    </div>
  );
}

// Main page component

const MetricsExplorerPage = memo(function MetricsExplorerPage() {
  const inHub = useIsInsideHub();
  const resolvedTheme = useAppStore(selectResolvedTheme);
  const monacoTheme = resolvedTheme === "dark" ? "kg-promql-dark" : "kg-promql-light";

  // Use useSearchParams directly so we can batch multiple param updates atomically
  const [searchParams, setSearchParams] = useSearchParams();
  // The editor keeps what is typed; ?query follows once typing rests.
  // Bound to the address, Monaco got its lagging value back and lost letters.
  const { draft: query, setDraft: setQuery } = useDraftSearchParam("query");
  const queryType = (searchParams.get("type") ?? "range") as "instant" | "range";
  const timeRange_num = parseInt(searchParams.get("range") ?? "3600", 10) || 3600;

  // Atomic multi-param setter - avoids the stale-closure bug where
  // two sequential setSearchParams calls in the same tick lose the first update
  const setParams = useCallback(
    (updates: Record<string, string | null>, opts?: { replace?: boolean }) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(updates)) {
            if (v === null || v === "") {
              next.delete(k);
            } else {
              next.set(k, v);
            }
          }
          return next;
        },
        { replace: opts?.replace ?? true },
      );
    },
    [setSearchParams],
  );

  const [result, setResult] = useState<PromQueryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A link's or a reload's query runs once the page opens, as Prometheus's
  // own page does, and after a preset or history pick.
  const pendingAutoExecute = useRef(!!searchParams.get("query")?.trim());
  // The server's code for the error: prometheus_required means there is no
  // Prometheus to ask; prometheus_other_cluster that the one KubeGlass reads
  // is another cluster's, and the message says which.
  const [errorCode, setErrorCode] = useState("");
  const [activeTab, setActiveTab] = useTabSearchParam<ResultTab>("view", "chart", ["chart", "table", "raw"]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [editorFlash, setEditorFlash] = useState(false);

  const { data: presets } = useQueryPresets();
  const mutation = usePromQueryMutation();
  const { addEntry } = useQueryHistory();
  const { copied, copy } = useCopyToClipboard(2000);
  const editorRef = useRef<unknown>(null);
  const editorKeys = useEditorKeys();

  // Auto-pick result tab based on query type
  useEffect(() => {
    if (result) {
      setActiveTab(result.resultType === "matrix" ? "chart" : "table");
    }
  }, [result, setActiveTab]);

  // The latest run's number: a type or range picked while a query runs
  // starts another, and an earlier run that answers after it is left out.
  const latestRun = useRef(0);
  // Whether the latest run is on its way, the page's first among them.
  const [running, setRunning] = useState(false);

  /** Runs the query; a type or range just picked goes in at once, before the address has it. */
  const handleExecute = useCallback(async (picked: { type?: "instant" | "range"; range?: number } = {}) => {
    const q = query.trim();
    const item = picked.type ?? queryType;
    const range = picked.range ?? timeRange_num;
    if (!q) return;
    const run = ++latestRun.current;
    setRunning(true);
    setError(null);
    setShowHistory(false);

    const now = Math.floor(Date.now() / 1000);
    const req: PromQueryRequest = {
      query: q,
      type: item,
    };
    if (item === "range") {
      req.start = (now - range).toString();
      req.end = now.toString();
    }

    try {
      const res = await mutation.mutateAsync(req);
      if (run !== latestRun.current) return;
      setRunning(false);
      setResult(res ?? null);
      addEntry({
        query: q,
        type: item,
        durationMs: res?.stats?.executionTimeMs,
      });
    } catch (err) {
      if (run !== latestRun.current) return;
      setRunning(false);
      const msg = err instanceof Error ? err.message : t("metricsExplorer.queryFailed");
      setError(msg);
      setErrorCode(err instanceof ApiError ? err.errorCode : "");
      setResult(null);
    }
  }, [query, queryType, timeRange_num, mutation, addEntry]);

  // Runs what pendingAutoExecute asks for once the address has the new params.
  useEffect(() => {
    if (pendingAutoExecute.current && query.trim()) {
      pendingAutoExecute.current = false;
      void handleExecute();
    }
  }, [query, queryType, handleExecute]);

  // With an answer on screen or on its way, another type or range runs the
  // query again, so 24h isn't shown pressed over an hour's answer.
  const answered = result !== null || error !== null || running;
  const setQueryType = useCallback((v: "instant" | "range") => {
    setParams({ type: v === "range" ? null : v });
    if (answered && query.trim()) void handleExecute({ type: v });
  }, [setParams, answered, query, handleExecute]);
  const setTimeRange = useCallback((v: number) => {
    setParams({ range: v === 3600 ? null : String(v) });
    if (answered && query.trim()) void handleExecute({ range: v });
  }, [setParams, answered, query, handleExecute]);

  const flashEditorTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => { clearTimeout(flashEditorTimerRef.current); }, []);

  const flashEditor = useCallback(() => {
    setEditorFlash(true);
    clearTimeout(flashEditorTimerRef.current);
    flashEditorTimerRef.current = setTimeout(() => setEditorFlash(false), 600);
  }, []);

  const handlePresetSelect = useCallback((p: QueryPreset) => {
    // Use atomic setParams to update both query + type in a single URL update
    setParams({
      query: p.query,
      type: p.type === "range" ? null : p.type,
    });
    setError(null);
    setShowHistory(false);
    flashEditor();
    // Schedule auto-execute after the params take effect
    pendingAutoExecute.current = true;
    // Focus the editor so the user can see & tweak the query
    if (editorRef.current && typeof (editorRef.current as { focus?: () => void }).focus === "function") {
      (editorRef.current as { focus: () => void }).focus();
    }
  }, [setParams, flashEditor]);

  const handleHistorySelect = useCallback((q: string, type: "instant" | "range") => {
    setParams({
      query: q,
      type: type === "range" ? null : type,
    });
    setShowHistory(false);
    flashEditor();
    pendingAutoExecute.current = true;
  }, [setParams, flashEditor]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void handleExecute();
      }
    },
    [handleExecute],
  );

  // Global keyboard shortcut
  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  // Every other failure shows the server's message: Prometheus's own for a
  // query it refused, or that it didn't answer.
  const isNoPrometheus = !!error && errorCode === "prometheus_required";

  const handleExport = useCallback(() => {
    if (!result) return;
    const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `promql-result-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [result]);

  const historyButton = (
    <Button
      type="button"
      onClick={() => setShowHistory((h) => !h)}
      size="xs"
      className={cn(
        "gap-1.5",
        showHistory && "bg-accent-muted text-accent border-accent/30",
      )}
      aria-pressed={showHistory}
    >
      <History className="w-3.5 h-3.5" />
      <span className="sr-only sm:not-sr-only">{t("metricsExplorer.history")}</span>
    </Button>
  );

  return (
    <div className="flex flex-col gap-3 mx-auto animate-fade-in">
      {/* Inside Monitoring the hub's title is the page's; the tab adds no heading of its own. */}
      {inHub ? (
        <div className="flex justify-end">{historyButton}</div>
      ) : (
        <StandalonePageHeader
          title={t("metricsExplorer.metricsExplorer")}
          subtitle={t("metricsExplorer.runPromqlQueriesInspect")}
          icon={<Terminal className="w-5 h-5" />}
          actions={historyButton}
        />
      )}

      <div className="flex gap-3 items-start">
        {/* Left: Preset sidebar */}
        {presets && presets.length > 0 && (
          <PresetSidebar
            presets={presets}
            onSelect={handlePresetSelect}
            collapsed={sidebarCollapsed}
            onToggle={() => setSidebarCollapsed((c) => !c)}
            activeQuery={query}
          />
        )}

        {/* Right: Editor + results */}
        <div className="flex flex-col gap-4 flex-1 min-w-0">
          {/* Query editor card */}
          <div className="kg-card overflow-hidden">
            {/* Editor header */}
            <div className="flex items-center gap-2 px-4 py-2.5 border-b border-border bg-surface-inset/30">
              <Activity className="w-3.5 h-3.5 text-accent" />
              <span className="text-xs font-semibold text-content-secondary">
                {t("metricsExplorer.promqlQuery")}
              </span>
              <div className="flex-1" />
              {query.trim() && (
                <button
                  type="button"
                  onClick={() => void copy(query)}
                  className="text-xs text-content-tertiary hover:text-accent transition-colors flex items-center gap-1"
                >
                  <ClipboardCopy className="w-3 h-3" />
                  {copied ? t("common.copied") : t("common.copy")}
                </button>
              )}
            </div>

            {/* Monaco editor */}
            <div className={cn(
              "relative h-[120px] border-b border-border transition-all duration-300",
              editorFlash && "ring-2 ring-accent/40 ring-inset bg-accent-muted/10",
            )}>
              <Suspense
                fallback={
                  <div className="h-full flex items-center justify-center">
                    <Loader2 className="w-4 h-4 animate-spin text-content-tertiary" />
                  </div>
                }
              >
                <MonacoEditor
                  height="100%"
                  language="promql"
                  theme={monacoTheme}
                  value={query}
                  onChange={(v) => setQuery(v ?? "")}
                  options={{
                    fontSize: 13,
                    fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                    minimap: { enabled: false },
                    lineNumbers: "off",
                    scrollBeyondLastLine: false,
                    wordWrap: "on",
                    padding: { top: 12, bottom: HINT_PADDING },
                    renderLineHighlight: "none",
                    overviewRulerLanes: 0,
                    hideCursorInOverviewRuler: true,
                    scrollbar: {
                      vertical: "hidden",
                      horizontal: "hidden",
                      handleMouseWheel: true,
                    },
                    folding: false,
                    glyphMargin: false,
                    lineDecorationsWidth: 12,
                    lineNumbersMinChars: 0,
                  }}
                  beforeMount={(monaco) => {
                    definePromQLThemes(monaco);
                  }}
                  onMount={(editor, monaco) => {
                    editorRef.current = editor;
                    editorKeys.mount(editor, monaco);
                  }}
                />
              </Suspense>
              {editorKeys.hint}
            </div>

            {/* Controls row */}
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <ViewSwitch
                label={t("metricsExplorer.queryType")}
                value={queryType}
                onChange={setQueryType}
                options={(["range", "instant"] as const).map((item) => ({ value: item, label: t(`metricsExplorer.${item}`) }))}
              />

              {/* Time range (range queries only) */}
              {queryType === "range" && (
                <div className="flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-content-tertiary" aria-hidden />
                  <ViewSwitch
                    label={t("metricsExplorer.timeRange")}
                    value={String(timeRange_num)}
                    onChange={(v) => setTimeRange(Number(v))}
                    options={TIME_RANGES.map((tr) => ({ value: String(tr.value), label: tr.label }))}
                  />
                </div>
              )}

              {/* Spacer */}
              <div className="flex-1" />

              {/* Execute button */}
              <button
                type="button"
                onClick={() => void handleExecute()}
                disabled={mutation.isPending || !query.trim()}
                className="flex items-center gap-2 px-5 py-2 rounded-lg
                           bg-accent text-accent-contrast text-xs font-semibold
                           hover:bg-accent-hover active:scale-[0.98]
                           disabled:opacity-40 disabled:cursor-not-allowed
                           transition-all duration-150 shadow-sm"
              >
                {mutation.isPending ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                )}
                {t("metricsExplorer.execute")}
                <kbd className="hidden sm:inline text-xs opacity-60 ml-0.5 bg-white/20 px-1 py-0.5 rounded">
                  ⌘↵
                </kbd>
              </button>
            </div>
          </div>

          {/* History panel */}
          {showHistory && (
            <HistoryPanel
              onSelect={handleHistorySelect}
              onClose={() => setShowHistory(false)}
            />
          )}

          {/* Error */}
          {error && !isNoPrometheus && (
            <div className="kg-card p-4 border-status-error/30 bg-status-error-muted/20 motion-safe:animate-slide-up">
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-status-error-muted flex items-center justify-center shrink-0">
                  <XCircle className="w-4 h-4 text-status-error" />
                </div>
                <div>
                  <p className="text-xs font-medium text-status-error mb-0.5">
                    {t("metricsExplorer.queryFailed")}
                  </p>
                  <p className="text-xs text-content-secondary break-all">
                    {error}
                  </p>
                </div>
              </div>
            </div>
          )}

          {isNoPrometheus && <NoPrometheusState />}

          {/* Results */}
          {result && !error && (
            <div className="kg-card overflow-hidden motion-safe:animate-slide-up">
              {/* Result header: stats + tabs + actions */}
              <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-border">
                <ResultStats result={result} />

                <div className="flex-1" />

                {/* Result view tabs */}
                <div className="flex rounded-lg border border-border overflow-hidden">
                  {(
                    [
                      { key: "chart" as const, icon: BarChart3, label: t("metricsExplorer.chart") },
                      { key: "table" as const, icon: Table2, label: t("metricsExplorer.table") },
                      { key: "raw" as const, icon: Code2, label: "JSON" },
                    ] as const
                  ).map(({ key, icon: Icon, label }) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setActiveTab(key)}
                      className={cn(
                        "flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium transition-all duration-150",
                        activeTab === key
                          ? "bg-accent text-accent-contrast"
                          : "bg-surface-inset text-content-secondary hover:text-content",
                      )}
                    >
                      <Icon className="w-3 h-3" />
                      {label}
                    </button>
                  ))}
                </div>

                {/* Export */}
                <Tooltip content={t("metricsExplorer.exportAsJson")}>
                  <button
                    type="button"
                    onClick={handleExport}
                    className="p-1.5 rounded-md hover:bg-surface-inset transition-colors"
                    aria-label={t("metricsExplorer.exportAsJson")}
                  >
                    <Download className="w-3.5 h-3.5 text-content-tertiary" />
                  </button>
                </Tooltip>
              </div>

              {/* Result body */}
              <div className="p-4">
                {/* Chart tab */}
                {activeTab === "chart" && result.resultType === "matrix" && result.series && result.series.length > 0 && (
                  <RangeChart series={result.series} />
                )}
                {activeTab === "chart" && result.resultType === "vector" && result.instant && result.instant.length > 0 && (
                  <div className="text-center py-8">
                    <p className="text-xs text-content-tertiary mb-3">
                      {t("metricsExplorer.instantQueriesProduceTabular")}
                    </p>
                    <button
                      type="button"
                      onClick={() => setActiveTab("table")}
                      className="text-xs text-accent hover:underline font-medium"
                    >
                      {t("metricsExplorer.switchToTableView")}
                    </button>
                  </div>
                )}
                {activeTab === "chart" &&
                  ((result.resultType === "matrix" && (!result.series || result.series.length === 0)) ||
                   (result.resultType === "vector" && (!result.instant || result.instant.length === 0))) && (
                  <EmptyResult />
                )}

                {/* Table tab */}
                {activeTab === "table" && result.resultType === "vector" && result.instant && result.instant.length > 0 && (
                  <InstantTable results={result.instant} />
                )}
                {activeTab === "table" && result.resultType === "matrix" && result.series && result.series.length > 0 && (
                  <InstantTable
                    results={result.series.flatMap((s) =>
                      s.points.length > 0
                        ? [{
                            labels: s.labels,
                            value: s.points[s.points.length - 1]!.value,
                            time: s.points[s.points.length - 1]!.timestamp,
                          }]
                        : [],
                    )}
                  />
                )}
                {activeTab === "table" &&
                  ((result.resultType === "matrix" && (!result.series || result.series.length === 0)) ||
                   (result.resultType === "vector" && (!result.instant || result.instant.length === 0))) && (
                  <EmptyResult />
                )}

                {/* Raw JSON tab */}
                {activeTab === "raw" && (
                  <div className="relative">
                    <pre className="text-xs font-mono text-content-secondary bg-surface-inset/50 rounded-lg
                                    p-4 overflow-x-auto max-h-[400px] overflow-y-auto leading-relaxed">
                      {JSON.stringify(result, null, 2)}
                    </pre>
                    <Tooltip content={t("metricsExplorer.copyJson")}>
                      <button
                        type="button"
                        onClick={() => void copy(JSON.stringify(result, null, 2))}
                        className="absolute top-3 right-3 p-1.5 rounded-md bg-surface-elevated border border-border
                                   hover:border-accent/40 transition-colors"
                        aria-label={t("metricsExplorer.copyJson")}
                      >
                        <ClipboardCopy className="w-3 h-3 text-content-tertiary" />
                      </button>
                    </Tooltip>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Initial state (no result, no error) */}
          {!result && !error && !showHistory && (
            <GuidedEmptyState
              presets={presets ?? []}
              onSelectPreset={handlePresetSelect}
            />
          )}
        </div>
      </div>
    </div>
  );
});

function EmptyResult() {
  return (
    <div className="flex flex-col items-center justify-center py-8 gap-3 text-center">
      <Sparkles className="w-6 h-6 text-content-tertiary" />
      <p className="text-xs text-content-tertiary">{t("metricsExplorer.queryReturnedNoData")}</p>
    </div>
  );
}

export default MetricsExplorerPage;
