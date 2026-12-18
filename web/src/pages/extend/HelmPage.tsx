// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Helm releases: list, inspect, roll back, upgrade and uninstall them. */
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRightLeft, ArrowUpCircle, Boxes,
ChevronDown, ChevronRight, Eye, EyeOff, FileCode, History,
Loader2, RefreshCw, RotateCcw, StickyNote, Trash2,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { HelmOperationsBanner } from "@/components/helm/HelmOperationsBanner";
import { HelmUpgradeDialog } from "@/components/helm/HelmUpgradeDialog";
import { type HelmOperationState, newOperationId, RESPOND_ASYNC, runHelmOperation, useHelmOperations, useRefreshWhenHelmOperationsEnd } from "@/components/helm/operations";
import { ReleaseDiff } from "@/components/helm/ReleaseDiff";
import { ReleaseValues } from "@/components/helm/ReleaseValues";
import { TextPane } from "@/components/helm/TextPane";
import { kubeToast } from "@/components/notifications/Toast";
import { NamespaceEmptyState } from "@/components/shared/NamespaceEmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { Button, Tooltip, ViewSwitch } from "@/components/ui";
import { useHelmRelease, useHelmReleaseHistory, useHelmReleases, useHelmReleaseSecretValues, useHelmReleaseValues } from "@/hooks/kube-query";
import { useCanEditHelmRepos } from "@/hooks/operations/useHelmCatalog";
import { useChartUpdates, useUpdateHelmRepos } from "@/hooks/operations/useHelmCharts";
import { useCanI } from "@/hooks/security/useCanI";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useOnChange } from "@/hooks/useOnChange";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { appHref } from "@/lib/applications";
import { releaseApplication } from "@/lib/helm-manifest";
import { chartRefs, type ReleaseUpdate, releaseUpdate } from "@/lib/helm-repos";
import { ageSortValue, cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope, HelmRelease, HelmReleaseHistory } from "@/types/kubernetes";

function getStatusStyle(status: string) {
  const s = (status ?? "").toLowerCase();
  if (s === "deployed") return { color: "text-status-success", bg: "bg-status-success/15", label: status, pulse: true };
  if (s === "failed") return { color: "text-status-error", bg: "bg-status-error/15", label: status, pulse: false };
  if (s.startsWith("pending")) return { color: "text-status-warning", bg: "bg-status-warning/15", label: status, pulse: true };
  if (s === "superseded") return { color: "text-content-tertiary", bg: "bg-surface-inset", label: status, pulse: false };
  if (s === "uninstalling") return { color: "text-status-error", bg: "bg-status-error/15", label: status, pulse: true };
  return { color: "text-content-secondary", bg: "bg-surface-inset", label: status, pulse: false };
}

const StatusPill = memo(function StatusPill({ status }: { status: string }) {
  const s = getStatusStyle(status);
  return (
    <span className={cn("kg-badge inline-flex items-center gap-1.5", s.color, s.bg)}>
      <span className="relative flex h-2 w-2">
        {s.pulse && <span className={cn("animate-ping absolute inline-flex h-full w-full rounded-full opacity-50", s.bg.replace("/15", "/60"))} />}
        <span className={cn("relative inline-flex rounded-full h-2 w-2", s.bg.replace("/15", ""))} />
      </span>
      {s.label}
    </span>
  );
});

const TimelineNode = memo(function TimelineNode({ entry, isCurrent, isExpanded, onToggle, onRollback }: {
  entry: HelmReleaseHistory; isCurrent: boolean; isExpanded: boolean; onToggle: () => void; onRollback?: () => void;
}) {
  return (
    <div className="flex gap-4 animate-fade-in" role="listitem">
      <div className="flex flex-col items-center">
        <div className={cn("w-3 h-3 rounded-full border-2 shrink-0 mt-1", isCurrent ? "border-accent bg-accent" : "border-border bg-surface-elevated")} />
        <div className="flex-1 w-px bg-border" />
      </div>
      <div className="flex-1 pb-6 min-w-0">
        {/* Named by what it shows (WCAG 2.5.3): "Revision #1 superseded 6m". */}
        <button className="w-full text-left group" onClick={onToggle} aria-expanded={isExpanded}>
          <div className="flex items-center gap-2 flex-wrap">
            {/* The spaces keep the words apart in the name; the flex gap spaces them on screen. */}
            <span className="font-mono text-sm text-content font-medium"><span className="sr-only">{t("helm.revision")}</span>{` #${entry.revision}`}</span>{" "}
            {isCurrent && <><span className="text-xs font-medium px-1.5 py-0.5 rounded-full bg-accent/10 text-accent">{t("helm.current")}</span>{" "}</>}
            <StatusPill status={entry.status} />{" "}
            <span className="text-xs text-content-tertiary ml-auto">{formatAge(entry.updated)}</span>
            {isExpanded ? <ChevronDown className="w-3.5 h-3.5 text-content-tertiary" /> : <ChevronRight className="w-3.5 h-3.5 text-content-tertiary" />}
          </div>
        </button>
        {isExpanded && (
          <div className="mt-2 space-y-2 animate-fade-in text-xs">
            <div className="flex items-center gap-4 flex-wrap text-content-tertiary">
              <span>{t("helm.chart")} <span className="text-content font-mono">{entry.chart}</span></span>
              <span>{t("helm.app")} <span className="text-content font-mono">{entry.appVersion || "-"}</span></span>
            </div>
            {entry.description && <p className="text-content-secondary">{entry.description}</p>}
            {!isCurrent && onRollback && (
              <button className="kg-btn text-xs mt-1 inline-flex items-center gap-1" onClick={onRollback} aria-label={t("helm.rollbackToRevision", { revision: entry.revision })}>
                <RotateCcw className="w-3 h-3" /> {t("helm.rollbackToThisRevision")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

/**
 * How many uninstalls a bulk uninstall runs at once: each holds one of the
 * user's Helm operations on the server (api.maxUserHelmOperations, 16).
 */
const BULK_UNINSTALLS_AT_ONCE = 4;

/** Runs run on each item, at most limit at a time; failures say why on their own. */
async function eachAtMost<T>(items: readonly T[], limit: number, run: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await run(item).catch(() => { /* the operation's notice says why */ });
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** A rollback's guard is the cluster's marks alone. */
const NO_GUARD = {};

const RollbackCompare = memo(function RollbackCompare({ release, target, current, onConfirm, onCancel, isLoading }: {
  release: HelmRelease; target: HelmReleaseHistory; current: HelmReleaseHistory | undefined;
  onConfirm: () => void; onCancel: () => void; isLoading: boolean;
}) {
  // What rolling back changes: the target revision's objects and values against the current ones.
  const now = useHelmRelease(release.namespace, release.name);
  const then = useHelmRelease(release.namespace, release.name, { revision: target.revision });
  const nowValues = useHelmReleaseValues(release.namespace, release.name);
  const thenValues = useHelmReleaseValues(release.namespace, release.name, { revision: target.revision });
  // Each revision's own values, not another's kept on screen while they load.
  const diffReady = !!now.data && !!then.data && !!nowValues.data && !!thenValues.data && !nowValues.isPlaceholderData && !thenValues.isPlaceholderData;
  // That the cluster is production, before the release goes back there.
  const { notices } = useGuard(NO_GUARD);
  const RevCard = ({ label, cls, data }: { label: string; cls: string; data: { chart: string; appVersion: string; status: string; updated: string; description?: string; revision: number } }) => (
    <div className="kg-card-flat p-4 space-y-2">
      <p className={cn("text-xs font-medium", cls)}>{t("helm.rev2", { label, revision: data.revision })}</p>
      <div className="space-y-1 text-xs">
        <p className="text-content-secondary">{t("helm.chart")} <span className="font-mono text-content">{data.chart}</span></p>
        <p className="text-content-secondary">{t("helm.app")} <span className="font-mono text-content">{data.appVersion || "-"}</span></p>
        <p className="text-content-secondary">{t("helm.status")} <StatusPill status={data.status} /></p>
        <p className="text-content-secondary">{t("helm.updated", { updated: formatAge(data.updated) })}</p>
        {data.description && <p className="text-content-tertiary italic">{data.description}</p>}
      </div>
    </div>
  );
  return (
    <div className="kg-card p-4 space-y-4 animate-fade-in" role="region" aria-label={t("helm.rollbackComparison")}>
      <div className="flex items-center gap-2 text-sm font-semibold text-content">
        <ArrowRightLeft className="w-4 h-4 text-accent" /> {t("helm.rollbackComparison2", { name: release.name })}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <RevCard label={t("helm.current2")} cls="text-content-tertiary" data={{ chart: current?.chart ?? release.chart, appVersion: current?.appVersion ?? release.appVersion, status: current?.status ?? release.status, updated: current?.updated ?? release.updated, description: current?.description, revision: current?.revision ?? release.revision }} />
        <RevCard label={t("helm.target")} cls="text-accent" data={target} />
      </div>
      <GuardNotices notices={notices} />
      <div className="flex items-center justify-end gap-2 pt-2">
        <button className="kg-btn text-xs" onClick={onCancel} disabled={isLoading}>{t("common.cancel")}</button>
        <button className="kg-btn-primary text-xs inline-flex items-center gap-1" onClick={onConfirm} disabled={isLoading} aria-label={t("helm.confirmRollbackToRevision", { revision: target.revision })}>
          {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
          {t("helm.rollbackToRev", { revision: target.revision })}
        </button>
      </div>
      <div className="kg-card-flat h-[26rem] overflow-hidden" aria-busy={!diffReady || undefined}>
        {diffReady ? (
          <ReleaseDiff
            namespace={release.namespace}
            beforeManifest={now.data.manifest}
            afterManifest={then.data.manifest}
            beforeValues={nowValues.data}
            afterValues={thenValues.data}
            beforeLabel={t("helmUpgrade.now", { revision: release.revision })}
            afterLabel={t("helm.revisionAria", { revision: target.revision })}
          />
        ) : (
          <div className="flex h-full items-center justify-center"><Loader2 className="size-4 animate-spin text-content-tertiary" aria-label={t("helm.loading")} /></div>
        )}
      </div>
    </div>
  );
});

const DETAIL_VIEWS = ["history", "values", "notes", "manifest"] as const;
type DetailView = (typeof DETAIL_VIEWS)[number];

/** A Secret value as the server shows it in a manifest: a short hash of it (internal/k8s DigestSecret). */
const SECRET_HASH = /\bsha256:[0-9a-f]{12}\b/;

/**
 * Apps › Helm: the releases, and one release (?release=namespace/name) with
 * its history, values, notes and manifest (?view=).
 */
export const HelmPage = memo(function HelmPage() {
  // The open release, "namespace/name", so links and reloads keep it.
  const [releaseKey, setReleaseKey] = useSearchParam("release");
  const [view, setView] = useTabSearchParam<DetailView>("view", "history", DETAIL_VIEWS);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [expandedTL, setExpandedTL] = useState<Set<number>>(new Set());
  const [rollbackTarget, setRollbackTarget] = useState<HelmReleaseHistory | null>(null);
  const [isRollingBack, setIsRollingBack] = useState(false);
  // The release being upgraded, and the update the list offered, if any.
  const [upgrading, setUpgrading] = useState<{ release: HelmRelease; update?: ReleaseUpdate } | null>(null);
  const readOnly = useReadOnly();
  // Checking for updates fetches the server's repositories' indexes, for every user.
  const canEditRepos = useCanEditHelmRepos();

  const detailRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  // Rollbacks, uninstalls and upgrades left running say they ended in the list too.
  useRefreshWhenHelmOperationsEnd();
  const curNs = useAppStore(s => s.currentNamespace);
  const setCurrentNamespace = useAppStore(s => s.setCurrentNamespace);
  const ns = curNs === "all" ? undefined : curNs;

  // The picked namespace is asked for by name: a user who may read only there gets its releases.
  const { data: rawReleases, isLoading: rLoading, isError: rError, error: rRawError, refetch: rRefetch } = useHelmReleases({ namespace: ns });
  // The release as last listed, so a rollback or upgrade shows its new revision.
  const selectedRelease = useMemo(
    () => (releaseKey && rawReleases?.find(r => `${r.namespace}/${r.name}` === releaseKey)) || null,
    [releaseKey, rawReleases],
  );
  const open = !!selectedRelease;
  const { data: history, isLoading: hLoading, isPlaceholderData: hPlaceholder } = useHelmReleaseHistory(selectedRelease?.namespace ?? "", selectedRelease?.name ?? "", { enabled: open });
  // An operation running on the open release: rolling back meanwhile would fail.
  const cluster = useAppStore((s) => s.currentContext);
  const releaseBusy = useHelmOperations((s) => !!selectedRelease && Object.values(s.ops).some((o) =>
    o.status === "running" && o.namespace === selectedRelease.namespace && o.name === selectedRelease.name && o.cluster === cluster));
  // Its notes and manifest; the manifest also says whether it has workloads, and so an application.
  const { data: detail, isLoading: dLoading } = useHelmRelease(selectedRelease?.namespace ?? "", selectedRelease?.name ?? "", { enabled: open });
  // Where its application is: one request, the manifest, not the cluster's workload lists. null: it has none.
  const releaseApp = useMemo(() => {
    if (!selectedRelease || !detail) return undefined;
    const app = releaseApplication(detail.manifest, selectedRelease);
    return app ? appHref(app) : null;
  }, [selectedRelease, detail]);
  // The manifest shows each Secret value as a hash; someone who may read
  // Secrets in the release's namespace can ask for the values, for this
  // release until they hide them or open another.
  const hasSecrets = !!detail && SECRET_HASH.test(detail.manifest);
  const canReadSecrets = useCanI(selectedRelease && hasSecrets ? { verb: "get", group: "", resource: "secrets", namespace: selectedRelease.namespace } : null) === true;
  const withValues = useHelmReleaseSecretValues(selectedRelease?.namespace ?? "", selectedRelease?.name ?? "", { enabled: open && view === "manifest" && canReadSecrets });
  const showSecretValues = canReadSecrets && withValues.shown;

  // Newer chart versions in the configured repositories.
  const refs = useMemo(() => chartRefs(rawReleases ?? []), [rawReleases]);
  const latest = useChartUpdates(refs);
  const updateRepos = useUpdateHelmRepos();
  const updates = useMemo(() => {
    const m = new Map<string, ReleaseUpdate>();
    for (const r of rawReleases ?? []) {
      const u = releaseUpdate(r, latest.data ?? []);
      if (u) m.set(`${r.namespace}/${r.name}`, u);
    }
    return m;
  }, [rawReleases, latest.data]);
  const indexAge = useMemo(() => {
    const times = (latest.data ?? []).map((l) => l.indexUpdated).filter((x): x is string => !!x).sort();
    return times[0];
  }, [latest.data]);

  const releases = useMemo(() => {
    if (!rawReleases) return [];
    return ns ? rawReleases.filter(r => r.namespace === ns) : rawReleases;
  }, [rawReleases, ns]);

  const curHistory = useMemo(() => history?.find(h => h.revision === selectedRelease?.revision), [history, selectedRelease]);


  const helmColumns = useMemo<TableColumn<HelmRelease>[]>(() => [
    {
      key: "name", width: "minmax(10rem, 1.4fr)", label: t("common.name"),
      render: (r) => (
        <span className="font-mono text-content truncate" title={r.name}>{r.name}</span>
      ),
      sortValue: (r) => r.name,
      searchValue: (r) => r.name,
    },
    {
      key: "namespace", width: "minmax(8.5rem, 0.9fr)", priority: 3, label: t("common.namespace"),
      // The app's namespace, as picking it in the top bar does, which
      // shows and clears it. In it already, the badge is just its name.
      render: (r) => r.namespace === ns ? (
        <span className="kg-badge bg-surface-inset text-content-secondary text-xs font-mono">{r.namespace}</span>
      ) : (
        <Tooltip content={t("helm.switchToNamespace", { namespace: r.namespace })}>
        <button className="kg-badge bg-surface-inset text-content-secondary hover:bg-accent/10 hover:text-accent transition-colors text-xs font-mono focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none"
          onClick={(e) => { e.stopPropagation(); setCurrentNamespace(r.namespace); }}
          aria-label={t("helm.switchToNamespace", { namespace: r.namespace })}>
          {r.namespace}
        </button>
        </Tooltip>
      ),
      sortValue: (r) => r.namespace,
      searchValue: (r) => r.namespace,
    },
    // Away from the row's end, where the row actions float on hover and would
    // cover its button. On a narrow list it is the last column to make way.
    {
      key: "update", width: "minmax(14rem, 1.2fr)", mobile: true, priority: 2, label: t("helmUpdates.column"),
      headerTitle: t("helmUpdates.columnHint"),
      render: (r) => {
        const u = updates.get(`${r.namespace}/${r.name}`);
        if (!u) return <span className="text-content-tertiary text-xs">-</span>;
        return (
          // A phone shows the new version on the button; the current one is in the release's chart.
          <span className="flex min-w-0 items-center gap-2" title={t("helmUpdates.from", { repo: u.repo, url: u.repoURL })}>
            <span className={cn("truncate font-mono text-xs text-content", !readOnly && "hidden sm:inline")}>
              <span className="text-content-tertiary">{u.current} → </span>{u.version}
            </span>
            {!readOnly && (
              <button
                type="button"
                className="kg-list-action shrink-0 text-accent"
                onClick={(e) => { e.stopPropagation(); setUpgrading({ release: r, update: u }); }}
                aria-label={t("helmUpdates.upgradeTo", { name: r.name, version: u.version })}
              >
                <ArrowUpCircle className="size-3.5" aria-hidden />
                <span className="hidden sm:inline">{t("helmUpgrade.upgrade")}</span>
                <span className="font-mono sm:hidden">{u.version}</span>
              </button>
            )}
          </span>
        );
      },
      sortValue: (r) => (updates.has(`${r.namespace}/${r.name}`) ? 0 : 1),
      searchValue: (r) => updates.get(`${r.namespace}/${r.name}`)?.version ?? "",
    },
    {
      key: "chart", width: "minmax(10rem, 1.3fr)", priority: 3, label: t("helm.chart2"),
      render: (r) => <span className="text-content-secondary font-mono text-xs" title={r.chart}>{r.chart}</span>,
      sortValue: (r) => r.chart,
      searchValue: (r) => r.chart,
    },
    {
      key: "appVersion", width: "minmax(6rem, 0.7fr)", priority: 4, label: t("helm.appVersion"),
      render: (r) => <span className="text-content-secondary font-mono text-xs">{r.appVersion || "-"}</span>,
      sortValue: (r) => r.appVersion,
    },
    {
      key: "revision", width: "5.5rem", priority: 4, label: t("helm.revision"), numeric: true,
      render: (r) => <span className="text-content-secondary font-mono text-xs">{r.revision}</span>,
      sortValue: (r) => r.revision,
    },
    {
      key: "status", width: "minmax(7rem, 0.8fr)", mobile: true, priority: 1, label: t("common.status"),
      render: (r) => <StatusPill status={r.status} />,
      sortValue: (r) => r.status,
      searchValue: (r) => r.status,
    },
    {
      key: "updated", width: "5rem", priority: 2, label: t("common.age"), numeric: true,
      render: (r) => <span className="text-content-tertiary text-xs">{formatAge(r.updated)}</span>,
      sortValue: (r) => ageSortValue(r.updated),
    },
  ], [ns, setCurrentNamespace, updates, readOnly]);

  const invalidate = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["helm-releases"] });
    if (selectedRelease) {
      void qc.invalidateQueries({ queryKey: ["helm-history", selectedRelease.namespace, selectedRelease.name] });
      void qc.invalidateQueries({ queryKey: ["helm-values", selectedRelease.namespace, selectedRelease.name] });
      void qc.invalidateQueries({ queryKey: ["helm-release", selectedRelease.namespace, selectedRelease.name] });
    }
  }, [qc, selectedRelease]);

  // Opening a release adds a history entry, as opening a page does, so the
  // browser's Back closes it. Helm releases then goes back to that entry;
  // a release opened from a link has none, and the list replaces it.
  const navigate = useNavigate();
  const updateParams = useUpdateSearchParams();
  const [openedHere, setOpenedHere] = useState(false);
  useOnChange(releaseKey, (key) => { if (!key) setOpenedHere(false); });
  const selectRelease = useCallback((r: HelmRelease) => {
    updateParams((p) => { p.set("release", `${r.namespace}/${r.name}`); p.delete("view"); });
    setOpenedHere(true);
    setRollbackTarget(null); setExpandedTL(new Set());
    setTimeout(() => detailRef.current?.focus(), 50);
  }, [updateParams]);

  // The release's page goes, and the focus with it: the list takes it once it shows.
  const listRef = useRef<HTMLDivElement>(null);
  const focusList = useRef(false);
  const backToList = useCallback(() => {
    setRollbackTarget(null); setUpgrading(null);
    focusList.current = true;
    if (openedHere) void navigate(-1);
    else { setReleaseKey(""); setView("history"); }
  }, [openedHere, navigate, setView, setReleaseKey]);
  useEffect(() => {
    if (selectedRelease || !focusList.current) return;
    focusList.current = false;
    listRef.current?.focus();
  }, [selectedRelease]);

  // Uninstalls and rollbacks run on their own and say how they ended, even
  // once this page is left.
  const uninstall = useCallback((r: HelmRelease) => {
    const id = newOperationId();
    return runHelmOperation({ id, action: "uninstall", namespace: r.namespace, name: r.name, detached: true }, () =>
      apiClient.delete<APIEnvelope<HelmOperationState>>(`/api/v1/helm/releases/${P(r.namespace)}/${P(r.name)}?operation=${P(id)}`, { headers: RESPOND_ASYNC, retries: 0 }),
    ).finally(() => {
      void qc.invalidateQueries({ queryKey: ["helm-releases"] });
    });
  }, [qc]);

  const handleUninstall = useCallback(async (r: HelmRelease) => {
    if (!await confirm({ title: t("helm.uninstallHelmRelease"), description: t("helm.thisWillPermanentlyRemove", { name: r.name, namespace: r.namespace }), confirmLabel: t("helm.uninstall"), variant: "danger", guard: { destructive: true, typeName: r.name } })) return;
    if (selectedRelease?.name === r.name) backToList();
    await uninstall(r).catch(() => { /* the operation's notice says why */ });
  }, [selectedRelease, backToList, uninstall]);

  const handleBulkUninstall = useCallback(async () => {
    if (!selectedKeys.size) return;
    if (!await confirm({ title: t("helm.bulkUninstallTitle", { count: selectedKeys.size }), description: t("helm.allSelectedReleasesAnd"), confirmLabel: t("helm.uninstallAll"), variant: "danger", guard: { destructive: true } })) return;
    const targets = (rawReleases ?? []).filter((r) => selectedKeys.has(`${r.namespace}/${r.name}`));
    setSelectedKeys(new Set());
    await eachAtMost(targets, BULK_UNINSTALLS_AT_ONCE, uninstall);
  }, [selectedKeys, rawReleases, uninstall]);

  const handleRollback = useCallback(async (r: HelmRelease, rev: number) => {
    setIsRollingBack(true);
    const id = newOperationId();
    const done = runHelmOperation({ id, action: "rollback", namespace: r.namespace, name: r.name, detached: true }, () =>
      apiClient.post<APIEnvelope<HelmOperationState>>(`/api/v1/helm/releases/${P(r.namespace)}/${P(r.name)}/rollback`, { revision: rev, operationId: id }, { headers: RESPOND_ASYNC, retries: 0 }));
    try { await done; setRollbackTarget(null); }
    catch { /* the operation's notice says why */ }
    finally { setIsRollingBack(false); invalidate(); }
  }, [invalidate]);

  if (rError && !rawReleases) {
    return (
      <QueryError
        error={rRawError}
        onRetry={() => void rRefetch()}
        headings={{ failed: t("helm.errorLoad"), forbidden: t("helm.forbiddenTitle") }}
        // Helm reads its releases from Secrets, which view doesn't allow.
        forbiddenCause={ns ? t("helm.forbiddenIn", { namespace: ns }) : t("helm.forbiddenAll")}
      />
    );
  }

  // A link to a release opens it once the list says it exists.
  if (releaseKey && rLoading) return <div className="kg-card p-4"><TableSkeleton columns={1} rows={6} /></div>;

  if (!selectedRelease) {
    const checkedAgo = indexAge ? formatAge(indexAge) : "";
    return (
      <div ref={listRef} tabIndex={-1} role="region" aria-label={t("helm.title")} className="space-y-3 outline-none animate-fade-in">
        <HelmOperationsBanner />
        {releaseKey && (
          <p className="text-xs text-content-tertiary" role="status">{t("helm.releaseNotFound", { release: releaseKey })}</p>
        )}
        {/* None in the namespace picked: say so, and offer All namespaces. */}
        {ns && !rLoading && releases.length === 0 ? (
          <div className="kg-card p-0">
            <NamespaceEmptyState title={t("helm.noneInNamespace", { namespace: ns })} />
          </div>
        ) : (
          <DataTable<HelmRelease>
            columns={helmColumns}
            data={releases}
            filterKey={ns}
            isLoading={rLoading}
            rowKey={(r) => `${r.namespace}/${r.name}`}
            onRowClick={(r) => selectRelease(r)}
            selectable={!readOnly}
            selected={selectedKeys}
            onSelectedChange={setSelectedKeys}
            bulkActions={readOnly ? [] : [{ label: t("helm.uninstall"), icon: Trash2, variant: "danger", onClick: () => void handleBulkUninstall() }]}
            rowActions={readOnly ? undefined : (r) => (
              <button type="button" className="kg-list-action kg-list-action-icon hover:!text-status-error" onClick={() => void handleUninstall(r)} aria-label={t("helm.uninstall2", { name: r.name })} title={t("helm.uninstall")}>
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            )}
            rowTone={(r) => (r.status === "failed" ? "error" : r.status.startsWith("pending") ? "warn" : undefined)}
            emptyMessage={t("helm.noHelmReleasesFound")}
            filterPlaceholder={t("search.releases")}
            statusAccessor={(r) => r.status}
            toolbar={refs.length > 0 && (
              <span className="flex items-center gap-2 text-xs text-content-tertiary">
                {checkedAgo && <span className="hidden sm:inline">{t("helmUpdates.checked", { age: checkedAgo })}</span>}
                {canEditRepos && (
                  <Button
                    size="xs"
                    loading={updateRepos.isPending}
                    iconLeft={<RefreshCw className="size-3.5" aria-hidden />}
                    title={t("helmUpdates.checkHint")}
                    onClick={() => updateRepos.mutate(undefined, {
                      // The hook names the repositories that weren't updated.
                      onSuccess: (res) => {
                        if (!res.some((r) => r.error)) kubeToast.success(t("helmUpdates.checkedNow", { count: res.length }));
                      },
                      onError: (e) => kubeToast.apiError(t("helmUpdates.checkFailed"), e),
                    })}
                  >
                    {t("helmUpdates.check")}
                  </Button>
                )}
              </span>
            )}
          />
        )}
        {upgrading && <HelmUpgradeDialog key={`${upgrading.release.namespace}/${upgrading.release.name}`} release={upgrading.release} initialVersion={upgrading.update?.version} initialRepoURL={upgrading.update?.repoURL} open onClose={() => setUpgrading(null)} />}
      </div>
    );
  }

  const loading = hLoading || (dLoading && (view === "notes" || view === "manifest")) || (showSecretValues && withValues.isLoading);
  const manifest = (showSecretValues && withValues.data ? withValues.data : detail)?.manifest.trim() ?? "";
  const update = updates.get(`${selectedRelease.namespace}/${selectedRelease.name}`);
  return (
    <div ref={detailRef} tabIndex={-1} className="space-y-3 outline-none animate-fade-in">
      <button type="button" onClick={backToList} className="inline-flex items-center gap-1 text-xs text-content-tertiary hover:text-content">
        <ArrowLeft className="size-3.5" aria-hidden /> {t("helm.title")}
      </button>
      <HelmOperationsBanner />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold text-content">
            <span className="truncate font-mono">{selectedRelease.name}</span>
            <StatusPill status={selectedRelease.status} />
          </h2>
          <div role="region" aria-label={t("helm.releaseOverview")}>
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {([
              [t("helm.chart2"), selectedRelease.chart],
              [t("common.namespace"), selectedRelease.namespace],
              [t("helm.appVersion"), selectedRelease.appVersion || "-"],
              [t("helm.revision"), String(selectedRelease.revision)],
              [t("helm.updatedLabel"), formatAge(selectedRelease.updated)],
              ...(update ? [[t("helmUpdates.column"), t("helmUpdates.available", { version: update.version, repo: update.repo })] as const] : []),
            ] as const).map(([label, value]) => (
              <div key={label} className="flex items-baseline gap-1.5">
                <dt className="text-content-tertiary">{label}</dt>
                <dd className="font-mono text-content">{value}</dd>
              </div>
            ))}
          </dl>
          </div>
          {/* "deployed" is Helm's word for a manifest applied; whether what it made runs is on the application's
              page. Its line is kept while the manifest loads, so nothing moves when it comes. */}
          <p className="min-h-5 text-xs">
            {releaseApp ? (
              <Link to={releaseApp} className="inline-flex items-center gap-1 text-content-link hover:underline" title={t("helm.objectsHint")}>
                <Boxes className="size-3.5" aria-hidden /> {t("helm.objects")}
              </Link>
            ) : releaseApp === null && <span className="text-content-tertiary">{t("helm.noWorkloads")}</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && (
            <>
              <button className="kg-btn text-xs inline-flex items-center gap-1" onClick={() => setUpgrading({ release: selectedRelease, update })}><ArrowUpCircle className="w-3.5 h-3.5" aria-hidden /> {t("helmUpgrade.upgrade")}</button>
              <button className="kg-btn-danger text-xs inline-flex items-center gap-1" onClick={() => void handleUninstall(selectedRelease)}><Trash2 className="w-3.5 h-3.5" aria-hidden /> {t("helm.uninstall")}</button>
            </>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3">
        <ViewSwitch
          label={t("helm.releaseViews")}
          value={view}
          onChange={setView}
          options={[
            { value: "history", label: t("helm.history") },
            { value: "values", label: t("helm.values") },
            { value: "notes", label: t("helm.notes") },
            { value: "manifest", label: t("helm.manifest") },
          ]}
        />
        {loading && <Loader2 className="size-4 animate-spin text-content-tertiary" aria-label={t("helm.loading")} />}
      </div>

      {rollbackTarget && (
        <RollbackCompare release={selectedRelease} target={rollbackTarget} current={curHistory} isLoading={isRollingBack || releaseBusy}
          onConfirm={() => void handleRollback(selectedRelease, rollbackTarget.revision)} onCancel={() => setRollbackTarget(null)} />
      )}

      {view === "history" && (
        hLoading ? <div className="kg-card p-4"><TableSkeleton columns={1} rows={5} /></div>
          : history?.length ? (
            <div className="kg-card p-4" role="list" aria-label={t("helm.revisionTimeline")}>
              {[...history].sort((x, y) => y.revision - x.revision).map((h: HelmReleaseHistory) => (
                <TimelineNode key={h.revision} entry={h} isCurrent={h.revision === selectedRelease.revision} isExpanded={expandedTL.has(h.revision)}
                  onToggle={() => setExpandedTL(p => { const n = new Set(p); if (n.has(h.revision)) { n.delete(h.revision); } else { n.add(h.revision); } return n; })}
                  onRollback={readOnly || hPlaceholder || releaseBusy ? undefined : () => setRollbackTarget(h)} />
              ))}
            </div>
          ) : (
            <div className="py-6 text-center"><History className="w-8 h-8 text-content-tertiary/40 mx-auto mb-3" /><p className="text-sm text-content-tertiary">{t("helm.noHistoryAvailable")}</p></div>
          )
      )}

      {view === "values" && <ReleaseValues key={`${selectedRelease.namespace}/${selectedRelease.name}`} release={selectedRelease} history={history} />}

      {view === "notes" && (
        dLoading ? <div className="kg-card p-4"><TableSkeleton columns={1} rows={8} /></div> : (
          <TextPane text={detail?.notes ?? ""} label={t("helm.notes")} copyLabel={t("helm.copyNotes")} emptyIcon={StickyNote} emptyText={t("helm.noReleaseNotesAvailable")} />
        )
      )}

      {view === "manifest" && (
        dLoading ? <div className="kg-card p-4"><TableSkeleton columns={1} rows={12} /></div> : (
          <>
            {hasSecrets && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-content-tertiary">
                <p className={cn(showSecretValues && withValues.isError && "text-status-error")}>
                  {!showSecretValues ? t("helm.secretValuesHashed")
                    : withValues.isError ? t("helm.secretValuesFailed")
                    : t("helm.secretValuesShown")}
                </p>
                {canReadSecrets && (
                  <Button size="xs" aria-pressed={showSecretValues}
                    iconLeft={showSecretValues ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
                    onClick={withValues.toggle}>
                    {t("helm.showSecretValues")}
                  </Button>
                )}
              </div>
            )}
            <TextPane text={manifest} label={t("helm.manifest")} searchable={{ label: t("helm.searchManifest"), placeholder: t("helm.searchManifest") }}
              copyLabel={t("helm.copyManifest")} emptyIcon={FileCode} emptyText={t("helm.noManifest")} />
          </>
        )
      )}

      {upgrading && <HelmUpgradeDialog key={`${selectedRelease.namespace}/${selectedRelease.name}`} release={selectedRelease} initialVersion={upgrading.update?.version} initialRepoURL={upgrading.update?.repoURL} open onClose={() => setUpgrading(null)} />}
    </div>
  );
});

export default HelmPage;