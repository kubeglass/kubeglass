// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Clusters › Compare: four ways to compare what clusters hold, picked with
 * ?view=. Object: the fields of one object that differ between two
 * clusters. Presence: which objects of a kind each cluster has. Against a
 * reference: every object of some kinds in target clusters next to the same
 * object in a reference cluster, rated by severity. Access: the RBAC rules a
 * subject has in one cluster and not the other.
 *
 * Each runs when asked and keeps nothing. Saved checks that run on a
 * schedule (Kubernetes version, Helm releases, add-ons) are Clusters › Drift
 * policies (govern/DriftPage).
 */
import { Check, Copy } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { ListSkeleton } from "@/components/data-list/parts";
import { kubeToast } from "@/components/notifications/Toast";
import { QueryError } from "@/components/shared/QueryError";
import { ScrollX } from "@/components/shared/ScrollX";
import { Button, Checkbox, Select, Tooltip, ViewSwitch } from "@/components/ui";
import {
  type CrossClusterRBACDiffResponse,
  type RBACPermission,
  useCrossClusterCompare,
  useCrossClusterContexts,
  useCrossClusterDiff,
  useCrossClusterRBACDiff,
  useDriftReport,
} from "@/hooks/operations/useCrossCluster";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { hasMessage, t } from "@/i18n";
import { TONE_DOT, TONE_TEXT } from "@/kinds/status";
import type { KindDef, Tone } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { ApiError } from "@/lib/api";
import { writeClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import type { CrossClusterCompareResult, CrossClusterDiff, DriftItem, DriftListError, DriftReport, ResourceFieldDifference } from "@/types/kubernetes";

const VIEWS = ["diff", "compare", "drift", "rbac-diff"] as const;
type View = (typeof VIEWS)[number];

const VIEW_LABEL: Record<View, string> = {
  diff: "crossCluster.view.object",
  compare: "crossCluster.view.presence",
  drift: "crossCluster.view.reference",
  "rbac-diff": "crossCluster.view.access",
};
const VIEW_INTRO: Record<View, string> = {
  diff: "crossCluster.intro.object",
  compare: "crossCluster.intro.presence",
  drift: "crossCluster.intro.reference",
  "rbac-diff": "crossCluster.intro.access",
};

/** The kinds Against a reference offers to check, and those checked at first. */
const COMMON_KINDS = ["deployments", "statefulsets", "daemonsets", "cronjobs", "jobs", "services", "ingresses", "configmaps", "secrets", "persistentvolumeclaims"];
const DEFAULT_KINDS = ["deployments", "services", "configmaps"];

/** The kind picker's "type it yourself" choice; kind ids have no colon. */
const OTHER_KIND = ":other";

/** A form field's box: as wide as the row allows, never narrower than a few words. */
const FIELD = "min-w-[11rem] flex-1";
const CONTROL = "h-8 w-full py-0";

type GVR = { group: string; version: string; resource: string };
type Severity = DriftItem["severity"];
type Change = ResourceFieldDifference["type"];

const SEVERITIES: readonly Severity[] = ["critical", "warning", "info"];
type ToggleTone = "error" | "warn" | "neutral";
const SEVERITY_TONE: Record<Severity, ToggleTone> = { critical: "error", warning: "warn", info: "neutral" };
const CHANGE_TONE: Record<Change, Tone> = { added: "ok", removed: "error", changed: "warn" };
const CHANGE_LABEL: Record<Change, string> = { added: "crossCluster.added2", removed: "crossCluster.removed2", changed: "crossCluster.changed2" };

/** "Critical", "Warning" or "Info"; another value as the server sent it. */
const severityLabel = (severity: string) =>
  hasMessage(`crossCluster.severity.${severity}`) ? t(`crossCluster.severity.${severity}`) : severity;

/** Whether the registry's kind for a GVR is namespaced; undefined for a kind typed in. */
function useNamespaced(gvr: GVR): boolean | undefined {
  const registry = useKindRegistry();
  return registry.kinds.find((k) => k.group === gvr.group && k.resource === gvr.resource)?.namespaced;
}

/** A built-in kind by its name; a custom one with its API group, since two groups can use one name. */
const kindLabel = (k: KindDef) => (k.builtin || !k.group ? k.kind : `${k.kind} (${k.group})`);

const kindOptions = (kinds: readonly KindDef[]) =>
  kinds.map((k) => ({ value: k.id, label: kindLabel(k) })).sort((a, b) => a.label.localeCompare(b.label));

/**
 * A differing field's value as text. A field that is only in one cluster can
 * hold a whole map or list (a container, a labels map), so anything but a
 * string is shown as JSON.
 */
function valueText(value: unknown): string {
  if (value === undefined) return t("crossCluster.notSet");
  return typeof value === "string" ? value : JSON.stringify(value);
}

// Pieces the four views share.

/** A status as the lists show one: a dot and the word, in the status's color. */
function StatusText({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-xs", TONE_TEXT[tone])}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
      <span className="truncate">{label}</span>
    </span>
  );
}

const TOGGLE: Record<ToggleTone, { on: string; off: string }> = {
  error: { on: "border-status-error bg-status-error-muted text-status-error", off: "border-border text-status-error hover:border-status-error" },
  warn: { on: "border-status-warning bg-status-warning-muted text-status-warning", off: "border-border text-status-warning hover:border-status-warning" },
  neutral: { on: "border-content-tertiary bg-surface-inset text-content", off: "border-border text-content-secondary hover:border-content-tertiary" },
};

/** A count that filters the list under it, as on the GitOps page. */
function CountToggle({ tone, on, onClick, children }: { tone: ToggleTone; on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn("inline-flex min-h-6 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs", on ? TOGGLE[tone].on : TOGGLE[tone].off)}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", TONE_DOT[tone])} />
      {children}
    </button>
  );
}

/**
 * An object's name, with its kind before it and its namespace after it when
 * there are any; on a phone, the kind and namespace go under the name.
 */
function ObjectName({ kind, name, namespace, stacked }: { kind?: string; name: string; namespace?: string; stacked?: boolean }) {
  if (stacked) {
    return (
      <span className="block min-w-0 py-0.5">
        <span className="block truncate font-mono text-[0.8125rem] text-content" title={name}>{name}</span>
        <span className="block truncate text-xs text-content-tertiary">{[kind, namespace].filter(Boolean).join(" · ")}</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-2">
      {kind && <span className="shrink-0 text-xs text-content-tertiary">{kind}</span>}
      <span className="truncate font-mono text-[0.8125rem] text-content" title={name}>{name}</span>
      {namespace && <span className="kg-badge shrink-0 bg-surface-inset font-mono text-xs text-content-tertiary">{namespace}</span>}
    </span>
  );
}

function TextField({ label, value, onChange, placeholder }: {
  label: ReactNode;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <div className={cn("flex flex-col gap-1", FIELD)}>
      <label htmlFor={id} className="text-xs font-medium text-content-secondary">{label}</label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        className="kg-input h-8 w-full py-0 text-sm"
      />
    </div>
  );
}

function ClusterSelect({ label, value, onChange, clusters }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  clusters: readonly string[];
}) {
  return (
    <Select
      label={label}
      value={value}
      onChange={onChange}
      placeholder={t("crossCluster.selectCluster")}
      options={clusters.map((c) => ({ value: c, label: c }))}
      wrapperClassName={FIELD}
      className={CONTROL}
    />
  );
}

/** A checkbox per cluster, on a row of its own. */
function ClusterChecks({ legend, clusters, value, onChange, min }: {
  legend: string;
  clusters: readonly string[];
  value: string[];
  onChange: (v: string[]) => void;
  min: number;
}) {
  return (
    <fieldset className="min-w-0 basis-full">
      <legend className="mb-1.5 text-xs font-medium text-content-secondary">
        {legend}
        <span className="ml-1 font-normal text-content-tertiary">{t("crossCluster.atLeast", { count: min })}</span>
      </legend>
      {clusters.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("crossCluster.noClustersAvailable")}</p>
      ) : (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {clusters.map((c) => (
            <Checkbox key={c} checked={value.includes(c)} onChange={(on) => onChange(on ? [...value, c] : value.filter((x) => x !== c))} label={c} />
          ))}
        </div>
      )}
    </fieldset>
  );
}

/**
 * A kind from the registry, or "Other" and its API group, version and
 * resource typed in, for a kind this cluster doesn't serve.
 */
function KindPicker({ value, onChange }: { value: GVR; onChange: (v: GVR) => void }) {
  const registry = useKindRegistry();
  const options = useMemo(() => kindOptions(registry.kinds), [registry]);
  const match = registry.kinds.find((k) => k.group === value.group && k.resource === value.resource);
  const [other, setOther] = useState(false);
  const typing = other || !match;
  return (
    <>
      <Select
        label={t("crossCluster.kind")}
        value={match && !other ? match.id : OTHER_KIND}
        onChange={(id) => {
          if (id === OTHER_KIND) { setOther(true); return; }
          const k = registry.kinds.find((x) => x.id === id);
          if (!k) return;
          setOther(false);
          onChange({ group: k.group, version: k.version, resource: k.resource });
        }}
        options={[...options, { value: OTHER_KIND, label: t("crossCluster.otherKind") }]}
        wrapperClassName={FIELD}
        className={CONTROL}
      />
      {typing && (
        <>
          <TextField label={t("crossCluster.apiGroup")} value={value.group} onChange={(group) => onChange({ ...value, group })} placeholder={/* i18n-ignore */ "apps"} />
          <TextField label={t("crossCluster.version")} value={value.version} onChange={(version) => onChange({ ...value, version })} placeholder="v1" />
          <TextField label={t("crossCluster.resource")} value={value.resource} onChange={(resource) => onChange({ ...value, resource })} placeholder={/* i18n-ignore */ "deployments"} />
        </>
      )}
    </>
  );
}

/** The form of a view: its fields in rows that wrap, and the button that runs it. */
function CompareForm({ label, onRun, children }: { label: string; onRun: () => void; children: ReactNode }) {
  return (
    <form
      aria-label={label}
      onSubmit={(e) => { e.preventDefault(); onRun(); }}
      className="kg-card-flat flex flex-wrap items-end gap-3 p-3"
    >
      {children}
    </form>
  );
}

function RunButton({ ready, pending, children }: { ready: boolean; pending: boolean; children: ReactNode }) {
  return (
    <Button type="submit" variant="primary" className="ml-auto shrink-0" disabled={!ready || pending} loading={pending}>
      {children}
    </Button>
  );
}

/** While a comparison runs, and when it fails. */
function Progress({ pending, error, onRetry, loading }: { pending: boolean; error: Error | null; onRetry: () => void; loading: string }) {
  if (pending) return <div role="status" aria-label={loading}><ListSkeleton /></div>;
  if (error) return <QueryError error={error} onRetry={onRetry} headings={{ failed: t("crossCluster.errorLoad") }} compact />;
  return null;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = useCallback(() => {
    writeClipboard(text).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    }).catch(() => kubeToast.error(t("resourceList.copyFailed")));
  }, [text]);
  return (
    <Tooltip content={label}>
      <Button
        type="button"
        onClick={copy}
        variant="ghost"
        size="xs"
        aria-label={label}
        iconLeft={copied ? <Check className="size-3.5 text-status-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      />
    </Tooltip>
  );
}

/** The fields that differ, under a row of Against a reference. */
function FieldDiffs({ diffs, source, target }: { diffs: readonly ResourceFieldDifference[]; source: string; target: string }) {
  return (
    <ScrollX label={t("crossCluster.differences")} className="px-2 py-1">
      <table className="w-full text-xs">
        <thead className="text-left text-content-tertiary">
          <tr>
            <th className="pb-1 pr-4 font-medium">{t("crossCluster.path")}</th>
            <th className="pb-1 pr-4 font-medium">{t("crossCluster.change")}</th>
            <th className="pb-1 pr-4 font-medium">{source}</th>
            <th className="pb-1 font-medium">{target}</th>
          </tr>
        </thead>
        <tbody>
          {diffs.map((d) => (
            <tr key={`${d.type}:${d.jsonPath}`} className="align-top">
              <td className="py-1 pr-4 font-mono break-all text-content">{d.jsonPath}</td>
              <td className="py-1 pr-4"><StatusText tone={CHANGE_TONE[d.type]} label={t(CHANGE_LABEL[d.type])} /></td>
              <td className="py-1 pr-4 font-mono break-all text-content-secondary">{valueText(d.sourceValue)}</td>
              <td className="py-1 font-mono break-all text-content-secondary">{valueText(d.targetValue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollX>
  );
}

// The page

export default function CrossClusterPage() {
  const [view, setView] = useTabSearchParam<View>("view", "diff", VIEWS);
  const { data: contexts } = useCrossClusterContexts();
  const clusters = useMemo(() => (contexts ?? []).map((c) => c.name), [contexts]);

  return (
    <div className="flex flex-col gap-3 animate-fade-in">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <ViewSwitch
          label={t("crossCluster.views")}
          value={view}
          onChange={setView}
          options={VIEWS.map((v) => ({ value: v, label: t(VIEW_LABEL[v]) }))}
        />
        <p className="min-w-[16rem] flex-1 text-xs text-content-tertiary">
          {t(VIEW_INTRO[view])}
          {/* Two objects in one cluster are compared on a page of their own. */}
          {view === "diff" && (
            <>
              {" "}
              <Link to="/compare" className="text-content-link underline underline-offset-2 hover:no-underline">{t("crossCluster.compareInCluster")}</Link>
            </>
          )}
        </p>
      </div>
      {view === "diff" && <ObjectView clusters={clusters} />}
      {view === "compare" && <PresenceView clusters={clusters} />}
      {view === "drift" && <ReferenceView clusters={clusters} />}
      {view === "rbac-diff" && <AccessView clusters={clusters} />}
    </div>
  );
}

// Object: one object's fields, side by side in two clusters.

function ObjectView({ clusters }: { clusters: readonly string[] }) {
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [gvr, setGvr] = useState<GVR>({ group: "apps", version: "v1", resource: "deployments" });
  const [namespace, setNamespace] = useState("");
  const [name, setName] = useState("");
  const diff = useCrossClusterDiff();
  // An empty namespace asks for a cluster-scoped object, so a namespaced kind needs one.
  const namespaced = useNamespaced(gvr);
  // An object one cluster or both lack is an answer, not an error.
  const missing = diff.error instanceof ApiError && MISSING_CODES.has(diff.error.errorCode) ? diff.error.errorCode : "";
  const missingStatus = diff.error instanceof ApiError ? diff.error.status : 0;

  const ready = !!(source && target && gvr.version && gvr.resource && name && (namespaced !== true || namespace));
  const run = () => {
    if (ready) diff.mutate({ sourceContext: source, targetContext: target, ...gvr, namespace: namespaced === false ? "" : namespace, name });
  };

  return (
    <>
      <CompareForm label={t("crossCluster.view.object")} onRun={run}>
        <ClusterSelect label={t("crossCluster.sourceCluster")} value={source} clusters={clusters}
          onChange={(v) => { setSource(v); if (v === target) setTarget(""); }} />
        <ClusterSelect label={t("crossCluster.targetCluster")} value={target} onChange={setTarget} clusters={clusters.filter((c) => c !== source)} />
        <KindPicker value={gvr} onChange={setGvr} />
        {namespaced !== false && (
          <TextField label={t("common.namespace")} value={namespace} onChange={setNamespace}
            placeholder={namespaced ? undefined : t("crossCluster.emptyForClusterScoped")} />
        )}
        <TextField label={t("crossCluster.resourceName")} value={name} onChange={setName} placeholder={/* i18n-ignore */ "my-deployment"} />
        <RunButton ready={ready} pending={diff.isPending}>{t("crossCluster.compare")}</RunButton>
      </CompareForm>
      <Progress pending={diff.isPending} error={missing ? null : diff.error} onRetry={run} loading={t("crossCluster.comparingResourceAcrossClusters")} />
      {missing && diff.variables && !diff.isPending && <MissingResult code={missing} status={missingStatus} asked={diff.variables} />}
      {diff.data && !diff.isPending && <ObjectResult result={diff.data} />}
    </>
  );
}

/**
 * The answers that say the object is missing from a side, or from both;
 * the last two, that one side lacks it and the other couldn't be read.
 */
const MISSING_CODES = new Set(["not_found_in_source", "not_found_in_target", "not_found", "source_missing_target_unread", "target_missing_source_unread"]);

/**
 * That the object asked for is in one cluster only, or in neither: never
 * that the two are the same. When one cluster lacks it and the other
 * couldn't be read (status 403 when it refused), only the first is said.
 */
export function MissingResult({ code, status, asked }: { code: string; status?: number; asked: { sourceContext: string; targetContext: string; namespace?: string; name: string; resource: string; group: string } }) {
  const registry = useKindRegistry();
  const kind = registry.resolve(asked.group ? `${asked.resource}.${asked.group}` : asked.resource)?.kind ?? asked.resource;
  const name = asked.namespace ? `${asked.namespace}/${asked.name}` : asked.name;
  const sourceMissing = code === "not_found_in_source" || code === "source_missing_target_unread";
  const missing = sourceMissing ? asked.sourceContext : asked.targetContext;
  const other = sourceMissing ? asked.targetContext : asked.sourceContext;
  let text: string;
  if (code === "not_found") {
    text = t("crossCluster.inNeither", { kind, name, source: asked.sourceContext, target: asked.targetContext });
  } else if (code.endsWith("_unread")) {
    text = status === 403
      ? t("crossCluster.missingOtherForbidden", { kind, name, missing, other })
      : t("crossCluster.missingOtherUnread", { kind, name, missing, other });
  } else {
    text = t("crossCluster.onlyInOne", { kind, name, present: other, missing });
  }
  return (
    <section className="flex flex-col gap-2" aria-label={t("crossCluster.result")}>
      <h2 className="text-sm text-content-secondary">{text}</h2>
    </section>
  );
}

function ObjectResult({ result }: { result: CrossClusterDiff }) {
  const { added, removed, changed } = result.diffSummary;
  const subject = { kind: result.resourceKind, name: result.namespace ? `${result.namespace}/${result.resourceName}` : result.resourceName };

  const columns = useMemo<TableColumn<ResourceFieldDifference>[]>(() => [
    {
      key: "path", width: "minmax(14rem, 2fr)", label: t("crossCluster.path"),
      sortValue: (d) => d.jsonPath,
      render: (d) => <span className="block truncate font-mono text-xs text-content" title={d.jsonPath}>{d.jsonPath}</span>,
    },
    {
      key: "change", width: "7rem", mobile: true, label: t("crossCluster.change"),
      sortValue: (d) => d.type,
      render: (d) => <StatusText tone={CHANGE_TONE[d.type]} label={t(CHANGE_LABEL[d.type])} />,
    },
    {
      key: "source", width: "minmax(10rem, 1.5fr)", label: result.sourceContext,
      render: (d) => <span className="block truncate font-mono text-xs text-content-secondary" title={valueText(d.sourceValue)}>{valueText(d.sourceValue)}</span>,
    },
    {
      key: "target", width: "minmax(10rem, 1.5fr)", label: result.targetContext,
      render: (d) => <span className="block truncate font-mono text-xs text-content-secondary" title={valueText(d.targetValue)}>{valueText(d.targetValue)}</span>,
    },
  ], [result.sourceContext, result.targetContext]);

  if (result.differences.length === 0) {
    return <h2 className="text-sm text-content-secondary">{t("crossCluster.objectSame", subject)}</h2>;
  }
  return (
    <section className="flex flex-col gap-2" aria-label={t("crossCluster.result")}>
      <h2 className="text-sm text-content-secondary">{t("crossCluster.objectSummary", { ...subject, changed, added, removed })}</h2>
      <DataTable<ResourceFieldDifference>
        tableId="compare-object"
        columns={columns}
        data={result.differences}
        rowKey={(d) => `${d.type}:${d.jsonPath}`}
        rowTone={(d) => (d.type === "removed" ? "error" : d.type === "changed" ? "warn" : undefined)}
        renderExpandedRow={(d) => (
          <div className="space-y-2 px-2 py-1 text-xs">
            <div className="flex items-center gap-1">
              <span className="font-mono break-all text-content">{d.jsonPath}</span>
              <CopyButton text={d.jsonPath} label={t("crossCluster.copyJsonPath")} />
            </div>
            <dl className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] gap-x-4 gap-y-1">
              <dt className="truncate text-content-tertiary">{result.sourceContext}</dt>
              <dd className="font-mono break-all whitespace-pre-wrap text-content-secondary">{valueText(d.sourceValue)}</dd>
              <dt className="truncate text-content-tertiary">{result.targetContext}</dt>
              <dd className="font-mono break-all whitespace-pre-wrap text-content-secondary">{valueText(d.targetValue)}</dd>
            </dl>
          </div>
        )}
        filterPlaceholder={t("crossCluster.filterFields")}
        exportName="cross-cluster-diff"
      />
    </section>
  );
}

// Presence: which clusters have which objects of a kind.

function PresenceView({ clusters }: { clusters: readonly string[] }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [gvr, setGvr] = useState<GVR>({ group: "apps", version: "v1", resource: "deployments" });
  const [namespace, setNamespace] = useState("");
  const [labelSelector, setLabelSelector] = useState("");
  const compare = useCrossClusterCompare();
  const namespaced = useNamespaced(gvr);

  const ready = selected.length >= 2 && !!gvr.version && !!gvr.resource;
  const run = () => {
    if (ready) compare.mutate({ contexts: selected, ...gvr, namespace: namespaced === false ? "" : namespace, labelSelector });
  };

  return (
    <>
      <CompareForm label={t("crossCluster.view.presence")} onRun={run}>
        <ClusterChecks legend={t("crossCluster.clusters")} clusters={clusters} value={selected} onChange={setSelected} min={2} />
        <KindPicker value={gvr} onChange={setGvr} />
        {namespaced !== false && <TextField label={t("common.namespace")} value={namespace} onChange={setNamespace} placeholder={t("common.allNamespaces")} />}
        <TextField label={t("crossCluster.labelSelector")} value={labelSelector} onChange={setLabelSelector} placeholder={/* i18n-ignore */ "app=nginx,env=prod"} />
        <RunButton ready={ready} pending={compare.isPending}>{t("crossCluster.compare")}</RunButton>
      </CompareForm>
      <Progress pending={compare.isPending} error={compare.error} onRetry={run} loading={t("crossCluster.queryingResourcesAcrossClusters")} />
      {compare.data && !compare.isPending && <PresenceResult result={compare.data} />}
    </>
  );
}

interface PresenceRow {
  key: string;
  name: string;
  namespace: string;
  in: ReadonlySet<string>;
}

function PresenceResult({ result }: { result: CrossClusterCompareResult }) {
  const compact = useIsMobile();
  const [onlyMissing, setOnlyMissing] = useState(false);

  // A cluster that couldn't list the kind is left out, so its objects don't all read as missing.
  const { clusters, failed, rows } = useMemo(() => {
    const failed = result.contexts.filter((c) => result.matrix[c]?.error);
    const clusters = result.contexts.filter((c) => !result.matrix[c]?.error);
    const byKey = new Map<string, { key: string; name: string; namespace: string; in: Set<string> }>();
    for (const c of clusters) {
      for (const item of result.matrix[c]?.items ?? []) {
        const namespace = item.metadata?.namespace ?? "";
        const name = item.metadata?.name ?? "";
        const key = namespace ? `${namespace}/${name}` : name;
        const row = byKey.get(key) ?? { key, name, namespace, in: new Set<string>() };
        row.in.add(c);
        byKey.set(key, row);
      }
    }
    return { clusters, failed, rows: [...byKey.values()] as PresenceRow[] };
  }, [result]);

  const partial = useMemo(() => rows.filter((r) => r.in.size < clusters.length), [rows, clusters.length]);

  const columns = useMemo<TableColumn<PresenceRow>[]>(() => {
    const cols: TableColumn<PresenceRow>[] = [{
      key: "object", width: "minmax(14rem, 2fr)", label: t("crossCluster.object"),
      sortValue: (r) => r.key,
      searchValue: (r) => r.key,
      render: (r) => <ObjectName name={r.name} namespace={r.namespace} stacked={compact} />,
    }];
    for (const c of clusters) {
      cols.push({
        key: `in:${c}`, width: "minmax(8rem, 1fr)", label: c,
        sortValue: (r) => (r.in.has(c) ? 1 : 0),
        render: (r) => (r.in.has(c)
          ? <StatusText tone="ok" label={t("crossCluster.present")} />
          : <StatusText tone="warn" label={t("crossCluster.absent")} />),
      });
    }
    cols.push({
      key: "count", width: "6rem", mobile: true, numeric: true, label: t("crossCluster.inClusters"),
      sortValue: (r) => r.in.size,
      render: (r) => <span className="text-xs tabular-nums text-content-secondary">{t("crossCluster.nOfM", { n: r.in.size, m: clusters.length })}</span>,
    });
    return cols;
  }, [clusters, compact]);

  return (
    <section className="flex flex-col gap-2" aria-label={t("crossCluster.result")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-sm text-content-secondary">{t("crossCluster.presenceCount", { count: rows.length, clusters: clusters.length })}</h2>
        {(partial.length > 0 || onlyMissing) && (
          <CountToggle tone="warn" on={onlyMissing} onClick={() => setOnlyMissing(!onlyMissing)}>
            {t("crossCluster.notEverywhere", { count: partial.length })}
          </CountToggle>
        )}
      </div>
      {failed.map((c) => (
        <p key={c} className="text-xs text-status-error">{compareFailedText(c, result.matrix[c])}</p>
      ))}
      <DataTable<PresenceRow>
        tableId="compare-presence"
        columns={columns}
        data={onlyMissing ? partial : rows}
        filterKey={String(onlyMissing)}
        rowKey={(r) => r.key}
        rowTone={(r) => (r.in.size < clusters.length ? "warn" : undefined)}
        // A phone shows the count; the clusters an object is missing from are under it.
        renderExpandedRow={compact ? (r) => (
          <p className="px-2 py-1 text-xs text-content-secondary">
            {r.in.size === clusters.length
              ? t("crossCluster.inEveryCluster")
              : t("crossCluster.missingFrom", { clusters: clusters.filter((c) => !r.in.has(c)).join(", ") })}
          </p>
        ) : undefined}
        emptyMessage={t("crossCluster.noObjects")}
        filterPlaceholder={t("crossCluster.filterObjects")}
        exportName="cross-cluster-presence"
      />
    </section>
  );
}

/** Why a cluster gave no objects to compare, as the server tells it; its own words when the reason is another. */
function compareFailedText(cluster: string, entry: { error?: string; reason?: string } | undefined): string {
  switch (entry?.reason) {
    case "forbidden":
    case "not_installed":
    case "no_answer":
      return t(`crossCluster.compareFailed.${entry.reason}`, { cluster });
  }
  return t("crossCluster.clusterFailed", { cluster, error: entry?.error });
}

// Against a reference: objects of some kinds, compared with a reference cluster's.

function ReferenceView({ clusters }: { clusters: readonly string[] }) {
  const registry = useKindRegistry();
  const [reference, setReference] = useState("");
  const [targets, setTargets] = useState<string[]>([]);
  const [added, setAdded] = useState<string[]>([]);
  const [checkedKinds, setCheckedKinds] = useState<string[]>(DEFAULT_KINDS);
  const [namespace, setNamespace] = useState("");
  const drift = useDriftReport();

  const offered = useMemo(
    () => [...COMMON_KINDS, ...added].map((id) => registry.resolve(id)).filter((k): k is KindDef => !!k),
    [registry, added],
  );
  const more = useMemo(() => kindOptions(registry.kinds.filter((k) => !offered.includes(k))), [registry, offered]);
  const picked = offered.filter((k) => checkedKinds.includes(k.id));

  const ready = !!reference && targets.length > 0 && picked.length > 0;
  const run = () => {
    if (!ready) return;
    drift.mutate({
      referenceContext: reference,
      targetContexts: targets,
      resources: picked.map((k) => ({ group: k.group, version: k.version, resource: k.resource })),
      namespaces: namespace ? [namespace] : [],
    });
  };

  return (
    <>
      <CompareForm label={t("crossCluster.view.reference")} onRun={run}>
        <ClusterSelect label={t("crossCluster.referenceCluster")} value={reference} clusters={clusters}
          onChange={(v) => { setReference(v); setTargets((prev) => prev.filter((c) => c !== v)); }} />
        <TextField label={t("common.namespace")} value={namespace} onChange={setNamespace} placeholder={t("common.allNamespaces")} />
        <ClusterChecks legend={t("crossCluster.targetClusters")} clusters={clusters.filter((c) => c !== reference)} value={targets} onChange={setTargets} min={1} />
        <fieldset className="min-w-0 basis-full">
          <legend className="mb-1.5 text-xs font-medium text-content-secondary">{t("crossCluster.kindsToCompare")}</legend>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {offered.map((k) => (
              <Checkbox key={k.id} label={kindLabel(k)} checked={checkedKinds.includes(k.id)}
                onChange={(on) => setCheckedKinds((prev) => (on ? [...prev, k.id] : prev.filter((id) => id !== k.id)))} />
            ))}
            {more.length > 0 && (
              <Select
                aria-label={t("crossCluster.addKind")}
                value=""
                onChange={(id) => {
                  if (!id) return;
                  setAdded((prev) => [...prev, id]);
                  setCheckedKinds((prev) => [...prev, id]);
                }}
                options={[{ value: "", label: t("crossCluster.addKind") }, ...more]}
                className="h-7 py-0 pl-2 text-xs"
              />
            )}
          </div>
        </fieldset>
        <RunButton ready={ready} pending={drift.isPending}>{t("crossCluster.compare")}</RunButton>
      </CompareForm>
      <Progress pending={drift.isPending} error={drift.error} onRetry={run} loading={t("crossCluster.comparingWithReference")} />
      {drift.data && !drift.isPending && <ReferenceResult report={drift.data} />}
    </>
  );
}

const SEVERITY_RANK: Record<string, number> = { critical: 3, warning: 2, info: 1 };
const driftKey = (i: DriftItem) => `${i.targetCluster}/${i.resource.group}/${i.resource.kind}/${i.resource.namespace ?? ""}/${i.resource.name}`;

export function ReferenceResult({ report }: { report: DriftReport }) {
  const compact = useIsMobile();
  const [severity, setSeverity] = useState<Severity | "">("");
  const items = report.items;
  const counts = useMemo(() => {
    const c: Record<Severity, number> = { critical: 0, warning: 0, info: 0 };
    for (const i of items) if (i.severity in c) c[i.severity]++;
    return c;
  }, [items]);
  const shown = useMemo(() => (severity ? items.filter((i) => i.severity === severity) : items), [items, severity]);
  const several = report.targetContexts.length > 1;

  const columns = useMemo<TableColumn<DriftItem>[]>(() => [
    {
      key: "object", width: "minmax(16rem, 2fr)", label: t("crossCluster.object"),
      sortValue: (i) => `${i.resource.kind}/${i.resource.name}`,
      searchValue: (i) => `${i.resource.kind} ${i.resource.namespace ?? ""} ${i.resource.name}`,
      render: (i) => <ObjectName kind={i.resource.kind} name={i.resource.name} namespace={i.resource.namespace} stacked={compact} />,
    },
    {
      key: "severity", width: "7rem", mobile: true, label: t("crossCluster.severityColumn"),
      sortValue: (i) => SEVERITY_RANK[i.severity] ?? 0,
      render: (i) => <StatusText tone={SEVERITY_TONE[i.severity] ?? "neutral"} label={severityLabel(i.severity)} />,
    },
    ...(several ? [{
      key: "target", width: "minmax(10rem, 1fr)", label: t("crossCluster.targetCluster"),
      render: (i: DriftItem) => <span className="truncate text-xs text-content-secondary">{i.targetCluster}</span>,
    }] : []),
    {
      key: "differences", width: "8rem", numeric: true, label: t("crossCluster.differences"),
      // Missing sorts above any number of differences.
      sortValue: (i) => (i.presentInTarget ? i.differences.length : Number.MAX_SAFE_INTEGER),
      render: (i) => (i.presentInTarget
        ? <span className="text-xs tabular-nums text-content-secondary">{t("crossCluster.diffs", { count: i.differences.length })}</span>
        : <span className="text-xs text-status-error">{t("crossCluster.missingInTarget")}</span>),
    },
  ], [several, compact]);

  const errors = report.errors.length > 0 && (
    <ul className="space-y-0.5" aria-label={t("crossCluster.notCompared")}>
      {report.errors.map((e) => (
        <li key={`${e.cluster}/${e.kind ?? ""}/${e.namespace ?? ""}`} className="text-xs text-status-error">
          {driftErrorText(e)}
          {e.message && e.reason !== "not_installed" && e.reason !== "no_answer" && <span className="text-content-tertiary">{` · ${e.message}`}</span>}
        </li>
      ))}
    </ul>
  );
  if (items.length === 0) {
    return (
      <section className="flex flex-col gap-2" aria-label={t("crossCluster.result")}>
        <h2 className="text-sm text-content-secondary">
          {comparedNothing(report) ? t("crossCluster.nothingCompared")
            : report.errors.length > 0 ? t("crossCluster.restMatches") : t("crossCluster.allTargetClustersMatch")}
        </h2>
        {errors}
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-2" aria-label={t("crossCluster.result")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-sm text-content-secondary">
          {t("crossCluster.objectsDiffer", { count: report.summary.driftedResources || items.length, reference: report.referenceContext })}
        </h2>
        {SEVERITIES.map((s) => (counts[s] > 0 || severity === s) && (
          <CountToggle key={s} tone={SEVERITY_TONE[s]} on={severity === s} onClick={() => setSeverity(severity === s ? "" : s)}>
            {t(`crossCluster.count.${s}`, { count: counts[s] })}
          </CountToggle>
        ))}
      </div>
      {errors}
      <DataTable<DriftItem>
        tableId="compare-reference"
        columns={columns}
        data={shown}
        filterKey={severity}
        defaultSort={{ column: "severity", direction: "desc" }}
        rowKey={driftKey}
        rowTone={(i) => (i.severity === "critical" ? "error" : i.severity === "warning" ? "warn" : undefined)}
        renderExpandedRow={(i) => <FieldDiffs diffs={i.differences} source={i.sourceCluster} target={i.targetCluster} />}
        canExpand={(i) => i.differences.length > 0}
        filterPlaceholder={t("crossCluster.filterObjects")}
        exportName="cross-cluster-reference"
      />
    </section>
  );
}

/**
 * Whether no target had anything compared: for every target, every kind
 * asked (in every namespace asked) failed there or in the reference, or
 * the whole target gave nothing.
 */
function comparedNothing(report: DriftReport): boolean {
  if (report.items.length > 0 || report.errors.length === 0 || !report.resources?.length) return false;
  const namespaces = report.namespaces?.length ? report.namespaces : [""];
  const failed = (inReference: boolean, cluster: string, resource: string, namespace: string) => report.errors.some((e) =>
    (inReference ? e.reference : !e.reference && e.cluster === cluster)
    && (!e.resource || (e.resource === resource && (!e.namespace || e.namespace === namespace))));
  return report.targetContexts.every((target) => report.resources!.every((resource) => namespaces.every((ns) =>
    failed(false, target, resource, ns) || failed(true, report.referenceContext, resource, ns))));
}

/** Why a list for the comparison with the reference gave nothing, and what that left out. */
function driftErrorText(e: DriftListError): string {
  switch (e.reason) {
    case "forbidden":
    case "not_installed":
    case "failed":
      if (e.kind) return t(`crossCluster.driftError.${e.namespace ? "kindIn" : "kind"}.${e.reason}`, { cluster: e.cluster, kind: e.kind, namespace: e.namespace });
      break;
    case "no_clients":
    case "refused_credentials":
      return t(`crossCluster.driftError.cluster.${e.reason}`, { cluster: e.cluster });
  }
  return t("crossCluster.driftError.cluster.no_answer", { cluster: e.cluster });
}

// Access: the RBAC rules a subject has in one cluster and not the other.

const SUBJECT_KINDS = ["User", "Group", "ServiceAccount"] as const;
type SubjectKind = (typeof SUBJECT_KINDS)[number];
const SUBJECT_LABEL: Record<SubjectKind, () => string> = {
  User: () => t("crossCluster.user"),
  Group: () => t("crossCluster.group"),
  ServiceAccount: () => /* i18n-ignore */ "ServiceAccount",
};

function AccessView({ clusters }: { clusters: readonly string[] }) {
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [subjectKind, setSubjectKind] = useState<SubjectKind>("User");
  const [subjectName, setSubjectName] = useState("");
  const [namespace, setNamespace] = useState("");
  const rbac = useCrossClusterRBACDiff();

  // A ServiceAccount is named with its namespace: in the field, or as namespace/name.
  const isSA = subjectKind === "ServiceAccount";
  const saNamed = !isSA || !!namespace || subjectName.includes("/") || subjectName.startsWith("system:serviceaccount:");
  const ready = !!(source && target && subjectName) && saNamed;
  const run = () => {
    if (ready) rbac.mutate({ sourceContext: source, targetContext: target, subjectKind, subjectName, namespace: namespace || undefined });
  };

  return (
    <>
      <CompareForm label={t("crossCluster.view.access")} onRun={run}>
        <ClusterSelect label={t("crossCluster.sourceCluster")} value={source} clusters={clusters}
          onChange={(v) => { setSource(v); if (v === target) setTarget(""); }} />
        <ClusterSelect label={t("crossCluster.targetCluster")} value={target} onChange={setTarget} clusters={clusters.filter((c) => c !== source)} />
        <Select
          label={t("crossCluster.subjectKind")}
          value={subjectKind}
          onChange={(v) => setSubjectKind(v as SubjectKind)}
          options={SUBJECT_KINDS.map((k) => ({ value: k, label: SUBJECT_LABEL[k]() }))}
          wrapperClassName={FIELD}
          className={CONTROL}
        />
        <TextField label={t("crossCluster.subjectName")} value={subjectName} onChange={setSubjectName}
          placeholder={subjectKind === "ServiceAccount" ? /* i18n-ignore */ "default" : /* i18n-ignore */ "jane.doe@example.com"} />
        <TextField
          label={isSA ? t("common.namespace") : <>{t("common.namespace")} <span className="font-normal text-content-tertiary">{t("crossCluster.optional")}</span></>}
          value={namespace}
          onChange={setNamespace}
          placeholder={isSA ? t("crossCluster.serviceAccountNamespace") : t("crossCluster.clusterWideIfEmpty")}
        />
        <RunButton ready={ready} pending={rbac.isPending}>{t("crossCluster.comparePermissions")}</RunButton>
      </CompareForm>
      <Progress pending={rbac.isPending} error={rbac.error} onRetry={run} loading={t("crossCluster.comparingRbacPermissions")} />
      {rbac.data && !rbac.isPending && <AccessResult result={rbac.data} />}
    </>
  );
}

type RuleRow = RBACPermission & { key: string; only: string };

/** What a rule is on: its resources and the names it is limited to, as "secrets (app-tls)", or its URLs. */
function ruleTargets(p: RBACPermission): string {
  const resources = (p.resources ?? []).join(", ");
  const names = (p.resourceNames ?? []).join(", ");
  const urls = (p.nonResourceURLs ?? []).join(", ");
  return [resources && names ? `${resources} (${names})` : resources, urls].filter(Boolean).join(", ");
}

export function AccessResult({ result }: { result: CrossClusterRBACDiffResponse }) {
  const [verb, setVerb] = useState("");
  const [only, setOnly] = useState("");
  const { sourceContext: source, targetContext: target } = result;

  const rows = useMemo<RuleRow[]>(() => [
    ...(result.onlyInSource ?? []).map((p, i) => ({ ...p, key: `s${i}`, only: source })),
    ...(result.onlyInTarget ?? []).map((p, i) => ({ ...p, key: `t${i}`, only: target })),
  ], [result.onlyInSource, result.onlyInTarget, source, target]);
  const verbs = useMemo(() => [...new Set(rows.flatMap((r) => r.verbs ?? []))].sort(), [rows]);
  const shown = useMemo(
    () => rows.filter((r) => (!verb || (r.verbs ?? []).includes(verb)) && (!only || r.only === only)),
    [rows, verb, only],
  );

  const columns = useMemo<TableColumn<RuleRow>[]>(() => [
    {
      key: "role", width: "minmax(12rem, 1.5fr)", label: t("crossCluster.role"),
      sortValue: (r) => r.roleName,
      searchValue: (r) => `${r.roleName} ${r.roleKind}`,
      render: (r) => (
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[0.8125rem] text-content" title={r.roleName}>{r.roleName}</span>
          <span className="shrink-0 text-xs text-content-tertiary">{r.roleKind}</span>
        </span>
      ),
    },
    {
      key: "only", width: "minmax(9rem, 1fr)", mobile: true, label: t("crossCluster.onlyIn"),
      render: (r) => <span className="block truncate text-xs text-content-secondary" title={r.only}>{r.only}</span>,
    },
    {
      key: "namespace", width: "8rem", label: t("common.namespace"),
      render: (r) => (r.namespace
        ? <span className="truncate font-mono text-xs text-content-secondary">{r.namespace}</span>
        : <span className="text-xs text-content-tertiary">{t("crossCluster.clusterWide")}</span>),
    },
    {
      key: "apiGroups", width: "minmax(8rem, 1fr)", label: t("crossCluster.apiGroups"),
      render: (r) => <span className="block truncate text-xs text-content-secondary">{(r.apiGroups ?? []).map((g) => g || t("crossCluster.coreGroup")).join(", ")}</span>,
    },
    {
      key: "resources", width: "minmax(10rem, 1.5fr)", label: t("crossCluster.resources"),
      render: (r) => {
        const text = ruleTargets(r);
        return <span className="block truncate text-xs text-content-secondary" title={text}>{text}</span>;
      },
    },
    {
      key: "verbs", width: "minmax(10rem, 1.5fr)", label: t("crossCluster.verbs"),
      render: (r) => <span className="block truncate font-mono text-xs text-content-secondary">{(r.verbs ?? []).join(", ")}</span>,
    },
  ], []);

  const summary = t("crossCluster.rulesSummary", {
    subject: `${result.subjectKind} ${result.subjectName}`,
    sourceCount: result.summary?.totalSource ?? 0,
    source,
    targetCount: result.summary?.totalTarget ?? 0,
    target,
  });
  if (rows.length === 0) {
    return <h2 className="text-sm text-content-secondary">{summary} {t("crossCluster.rbacPermissionsAreIdentical")}</h2>;
  }
  const sides = [
    { cluster: source, count: result.onlyInSource?.length ?? 0 },
    { cluster: target, count: result.onlyInTarget?.length ?? 0 },
  ];
  return (
    <section className="flex flex-col gap-2" aria-label={t("crossCluster.result")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-sm text-content-secondary">{summary}</h2>
        {sides.map((s) => (s.count > 0 || only === s.cluster) && (
          <CountToggle key={s.cluster} tone="neutral" on={only === s.cluster} onClick={() => setOnly(only === s.cluster ? "" : s.cluster)}>
            {t("crossCluster.onlyInCount", { count: s.count, cluster: s.cluster })}
          </CountToggle>
        ))}
      </div>
      <DataTable<RuleRow>
        tableId="compare-access"
        columns={columns}
        data={shown}
        filterKey={`${verb}\n${only}`}
        rowKey={(r) => r.key}
        toolbar={verbs.length > 1 ? (
          <Select
            value={verb}
            onChange={setVerb}
            aria-label={t("crossCluster.verbs")}
            className="h-8 py-0 pl-2 pr-7 text-xs"
            options={[{ value: "", label: t("crossCluster.allVerbs") }, ...verbs.map((v) => ({ value: v, label: v }))]}
          />
        ) : undefined}
        emptyMessage={t("crossCluster.noRulesMatch")}
        filterPlaceholder={t("crossCluster.filterRules")}
        exportName="cross-cluster-access"
      />
    </section>
  );
}
