// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ComparePage - Diff any two Kubernetes resources side-by-side.
 *
 * Two resource pickers let the user select any resource from the cluster,
 * then renders the existing ResourceDiffViewer to show the YAML diff. The
 * picks are in the address (?left=, ?right=), so a reload, Back or a
 * shared link keeps the comparison.
 */
import { useQuery } from "@tanstack/react-query";
import { dump } from "js-yaml";
import {
  ArrowLeftRight,
  Loader2,
  X,
} from "lucide-react";
import { memo, useCallback, useRef, useState } from "react";

import { ResourceDiffViewer } from "@/components/resources/ResourceDiffViewer";
import { Tooltip } from "@/components/ui";
import { Select } from "@/components/ui";
import { SearchInput } from "@/components/ui/SearchInput";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { t } from "@/i18n";
import { currentRegistry } from "@/kinds/registry";
import type { KindDef } from "@/kinds/types";
import { apiClient, ApiError, P } from "@/lib/api";
import { plainError } from "@/lib/plain-error";
import { useAppStore } from "@/stores/appStore";
interface ResourceRef {
  kind: string;
  namespace: string;
  name: string;
}

interface PickerState {
  ref: ResourceRef | null;
  yaml: string;
  loading: boolean;
  error: string | null;
}


const RESOURCE_KINDS = [
  "pod",
  "deployment",
  "statefulset",
  "daemonset",
  "replicaset",
  "service",
  "ingress",
  "configmap",
  "secret",
  "job",
  "cronjob",
  "persistentvolumeclaim",
  "persistentvolume",
  "namespace",
  "node",
  "serviceaccount",
  "role",
  "clusterrole",
  "rolebinding",
  "clusterrolebinding",
  "networkpolicy",
  "storageclass",
  "horizontalpodautoscaler",
];

/** The registry's kind for a picker's kind name; every name above is built in. */
const kindDef = (kind: string): KindDef | undefined => currentRegistry().resolve(kind);

/** The names of a kind's objects, in namespace when it is namespaced, from /api/v1/objects. */
async function listNames(kind: string, namespace: string): Promise<string[]> {
  const def = kindDef(kind);
  if (!def) return [];
  const q = def.namespaced ? `?namespace=${encodeURIComponent(namespace)}` : "";
  const res = await apiClient.get<{ data?: Array<{ metadata?: { name?: string } }> }>(`/api/v1/objects/${P(def.group || "_core")}/${P(def.version)}/${P(def.resource)}${q}`);
  return (res?.data ?? []).map((o) => o.metadata?.name ?? "").filter(Boolean);
}

/** The path of one object, through the endpoints that serve any kind. */
function objectPath(ref: ResourceRef): string {
  const def = kindDef(ref.kind);
  const resource = def?.resource ?? `${ref.kind}s`;
  const group = def?.group ? `?group=${encodeURIComponent(def.group)}` : "";
  return def && !def.namespaced
    ? `/api/v1/cluster/${P(resource)}/${P(ref.name)}${group}`
    : `/api/v1/namespaces/${P(ref.namespace)}/${P(resource)}/${P(ref.name)}${group}`;
}

/** A pick as the address keeps it: kind/namespace/name, the namespace empty for a cluster-scoped kind. */
function parseRef(param: string): ResourceRef | null {
  const [kind = "", namespace = "", name = "", ...rest] = param.split("/");
  return RESOURCE_KINDS.includes(kind) && name && rest.length === 0 ? { kind, namespace, name } : null;
}

const refParam = (ref: ResourceRef) => `${ref.kind}/${ref.namespace}/${ref.name}`;

/** The picked object as YAML, which the viewer's "hide noisy metadata" filter reads line by line. */
async function fetchYaml(ref: ResourceRef, signal: AbortSignal): Promise<string> {
  const res = await apiClient.get<{ data?: unknown }>(objectPath(ref), { signal });
  return dump(res?.data ?? res, { lineWidth: -1, noRefs: true });
}

/** A picker's object: read when it is picked, or when the page opens on an address that names it. */
function usePicked(ref: ResourceRef | null): PickerState {
  const query = useQuery({
    queryKey: ["compare", ref?.kind, ref?.namespace, ref?.name],
    queryFn: ({ signal }) => fetchYaml(ref!, signal),
    enabled: !!ref,
    retry: false,
    staleTime: 30_000,
  });
  const error = query.error ? (query.error instanceof Error ? query.error.message : t("compare.loadFailed")) : null;
  return { ref, yaml: query.data ?? "", loading: !!ref && query.isLoading, error };
}

/** What a search found nothing, or failed, says: refused, failed, or no names. */
function searchOutcomeText(outcome: SearchOutcome, kinds: string, namespace: string | undefined): string {
  if (outcome.error instanceof ApiError && outcome.error.status === 403) {
    return namespace ? t("compare.searchRefused", { kinds, namespace }) : t("compare.searchRefusedCluster", { kinds });
  }
  if (outcome.error) return t("compare.searchFailed", { reason: plainError(outcome.error).cause });
  if (outcome.query) return namespace ? t("compare.noMatch", { kinds, query: outcome.query, namespace }) : t("compare.noMatchCluster", { kinds, query: outcome.query });
  return namespace ? t("compare.noneIn", { kinds, namespace }) : t("compare.noneCluster", { kinds });
}

/** How the last search went, when it found nothing or failed. */
interface SearchOutcome {
  query: string;
  error?: unknown;
}

interface ResourcePickerProps {
  label: string;
  state: PickerState;
  onSelect: (ref: ResourceRef) => void;
  onClear: () => void;
  enableFilterFocus?: boolean;
}

function ResourcePicker({ label, state, onSelect, onClear, enableFilterFocus = false }: ResourcePickerProps) {
  const [kind, setKind] = useState("deployment");
  const [namespace, setNamespace] = useState("");
  const [nameSearch, setNameSearch] = useState("");
  const [results, setResults] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<SearchOutcome | null>(null);
  const [searching, setSearching] = useState(false);
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const searchRef = useRef<HTMLInputElement>(null);

  useFilterFocus(enableFilterFocus ? searchRef : { current: null });

  const effectiveNs = namespace || (currentNamespace !== "all" ? currentNamespace : "default");
  const isClusterScoped = kindDef(kind)?.namespaced === false;

  const handleSearch = useCallback(async () => {
    setSearching(true);
    try {
      const names = (await listNames(kind, effectiveNs))
        .filter((n) => !nameSearch || n.toLowerCase().includes(nameSearch.toLowerCase()));
      setResults(names.slice(0, 50));
      setOutcome(names.length === 0 ? { query: nameSearch } : null);
    } catch (e: unknown) {
      setResults([]);
      setOutcome({ query: nameSearch, error: e });
    } finally {
      setSearching(false);
    }
  }, [kind, effectiveNs, nameSearch]);

  return (
    <div className="flex-1 min-w-0 sm:min-w-[280px] space-y-3">
      <h2 className="text-sm font-semibold text-content-tertiary">{label}</h2>

      {state.ref ? (
        <div className="flex items-center gap-2 p-3 rounded-lg border border-accent/30 bg-accent/5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{state.ref.name}</div>
            <div className="text-xs text-content-tertiary">
              {state.ref.kind ?? t("common.unknown")} {state.ref.namespace ? `• ${state.ref.namespace}` : ""}
            </div>
            {state.error && <p role="alert" className="mt-1 break-words text-xs text-status-error">{state.error}</p>}
          </div>
          {state.loading && <Loader2 className="h-4 w-4 animate-spin text-content-tertiary" />}
          <button onClick={onClear} className="p-1 rounded hover:bg-surface-inset focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none" aria-label={t("compare.clearSelection")}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div className="space-y-2 p-3 rounded-lg border border-border bg-surface-inset/20">
          {/* Kind selector */}
          <Select
            value={kind}
            onChange={(v) => { setKind(v); setResults([]); setOutcome(null); }}
            className="w-full"
            aria-label={t("compare.resourceKind")}
            options={RESOURCE_KINDS.map((k) => ({ value: k, label: kindDef(k)?.kind ?? k }))}
          />

          {/* Namespace (if applicable) */}
          {!isClusterScoped && (
            <input
              type="text"
              placeholder={t("compare.namespace", { effectiveNs })}
              value={namespace}
              onChange={(e) => setNamespace(e.target.value)}
              className="kg-input w-full px-2 py-1.5"
              aria-label={t("common.namespace")}
            />
          )}

          {/* Search */}
          <div className="flex gap-2">
            <SearchInput
              ref={searchRef}
              value={nameSearch}
              onChange={setNameSearch}
              isPending={searching}
              placeholder={t("compare.filterByName")}
              shortcut={enableFilterFocus ? "/" : undefined}
              wrapperClassName="flex-1"
              onKeyDown={(e) => { if (e.key === "Enter") void handleSearch(); }}
              aria-label={t("compare.filterByName2")}
            />
            <button
              onClick={() => void handleSearch()}
              disabled={searching}
              className="px-3 py-1.5 rounded-md bg-accent text-accent-contrast text-sm font-medium hover:bg-accent-hover disabled:opacity-50"
              aria-label={t("compare.searchResources")}
            >
              {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : t("compare.search")}
            </button>
          </div>

          {/* Results */}
          {results.length > 0 && (
            <div className="max-h-48 overflow-y-auto rounded-md border border-border bg-surface divide-y divide-border/50">
              {results.map((n) => (
                <button
                  key={n}
                  onClick={() => onSelect({ kind, namespace: isClusterScoped ? "" : (namespace || effectiveNs), name: n })}
                  className="w-full text-left px-3 py-1.5 text-sm hover:bg-surface-inset/60 transition-colors"
                >
                  {n}
                </button>
              ))}
            </div>
          )}
          {outcome && (
            <p role={outcome.error ? "alert" : "status"} className={outcome.error ? "text-xs text-status-error" : "text-xs text-content-tertiary"}>
              {searchOutcomeText(outcome, kindDef(kind)?.label() ?? kind, isClusterScoped ? undefined : effectiveNs)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ComparePageBase() {
  const [leftParam, setLeftParam] = useSearchParam("left");
  const [rightParam, setRightParam] = useSearchParam("right");
  const update = useUpdateSearchParams();
  const left = usePicked(parseRef(leftParam));
  const right = usePicked(parseRef(rightParam));

  const handleSwap = useCallback(() => {
    update((p) => {
      if (rightParam) p.set("left", rightParam); else p.delete("left");
      if (leftParam) p.set("right", leftParam); else p.delete("right");
    }, { replace: true });
  }, [update, leftParam, rightParam]);

  const ready = left.yaml && right.yaml && !left.loading && !right.loading;

  return (
    <div className="flex-1 min-h-0 space-y-3 overflow-y-auto">
      {/* Header */}
      <div>
        <h1 className="text-lg font-semibold text-content">{t("compare.compareResources")}</h1>
        <p className="text-sm text-content-tertiary mt-1">
          {t("compare.diffAnyTwoResources")}
        </p>
      </div>

      {/* Pickers */}
      <div className="flex flex-col md:flex-row gap-4 items-start">
        <ResourcePicker
          label={t("compare.leftResource")}
          state={left}
          onSelect={(ref) => setLeftParam(refParam(ref))}
          onClear={() => setLeftParam("")}
          enableFilterFocus
        />

        {/* Swap button */}
        <div className="flex items-center justify-center pt-8">
          <Tooltip content={t("compare.swapLeftAndRight")}>
            <button
              onClick={handleSwap}
              className="p-2 rounded-full border border-border hover:bg-surface-inset transition-colors"
              aria-label={t("compare.swapLeftAndRight")}
            >
              <ArrowLeftRight className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>

        <ResourcePicker
          label={t("compare.rightResource")}
          state={right}
          onSelect={(ref) => setRightParam(refParam(ref))}
          onClear={() => setRightParam("")}
        />
      </div>

      {/* Diff viewer */}
      {ready ? (
        <ResourceDiffViewer
          leftYaml={left.yaml}
          rightYaml={right.yaml}
          leftLabel={left.ref ? `${left.ref.kind ?? "Unknown"}/${left.ref.namespace ? `${left.ref.namespace  }/` : ""}${left.ref.name ?? "unknown"}` : t("compare.left")}
          rightLabel={right.ref ? `${right.ref.kind ?? "Unknown"}/${right.ref.namespace ? `${right.ref.namespace  }/` : ""}${right.ref.name ?? "unknown"}` : t("compare.right")}
          className="h-[70vh] min-h-[24rem]"
        />
      ) : (
        !left.ref && !right.ref && (
          <div className="flex flex-col items-center justify-center py-8 text-content-tertiary">
            <ArrowLeftRight className="h-10 w-10 mb-3 opacity-30" />
            <p className="text-sm">{t("compare.selectTwoResourcesAbove")}</p>
          </div>
        )
      )}
    </div>
  );
}

const ComparePage = memo(ComparePageBase);
export default ComparePage;
