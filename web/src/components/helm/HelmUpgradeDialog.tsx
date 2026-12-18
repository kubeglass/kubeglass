// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Upgrade a Helm release, as helm upgrade does: the chart from a
 * repository, a version from its list, and the values, starting from the
 * release's own or from the new version's defaults. A dry run shows which
 * objects and values would change, against what runs now.
 */
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircle } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { Button, Checkbox, TabBar, ViewSwitch } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { useHelmRelease, useHelmReleaseValues } from "@/hooks/kube-query";
import { useHelmRepos } from "@/hooks/operations/useHelmCatalog";
import { useChartReadme, useChartValues, useChartVersions } from "@/hooks/operations/useHelmCharts";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { keyHere } from "@/lib/extension-keys";
import { guessChartRepo, POPULAR_REPOS, rememberChartRepo, rememberedChartRepo, splitChart } from "@/lib/helm-repos";
import { parseValues, type Values, valuesOverrides, valuesYaml } from "@/lib/helm-values";
import { routeTimeoutMs } from "@/lib/route-timeouts";
import { cn } from "@/lib/utils";
import type { HelmRelease } from "@/types/helm";
import type { APIEnvelope } from "@/types/kubernetes";

import { ChartReadme } from "./ChartReadme";
import { ChartVersionSelect, defaultChartVersion } from "./ChartVersionSelect";
import { DryRunVerdict } from "./DryRunVerdict";
import { HelmDialogShell } from "./HelmDialogShell";
import { DiscardConfirm } from "./HelmInstallDialog";
import { HelmProgress } from "./HelmProgress";
import {
  describeOperation, HELM_WAIT_SECONDS, helmErrorMessage, type HelmOperationState, type HelmRunResult,
  newOperationId, RESPOND_ASYNC, runHelmOperation, runningHelmOperation, useHelmOperationEnd, useHelmOperations,
} from "./operations";
import { ReleaseDiff } from "./ReleaseDiff";
import { ValuesEditor } from "./ValuesEditor";

type Tab = "values" | "readme" | "changes";
type Base = "release" | "defaults";

const NO_VALUES: Values = {};
/** An upgrade's guard is the cluster's marks alone. */
const NO_GUARD = {};

export function HelmUpgradeDialog({ release, open, onClose, initialVersion, initialRepoURL }: {
  release: HelmRelease;
  open: boolean;
  onClose: () => void;
  /** The version to start at, as the releases list's update offers. */
  initialVersion?: string;
  initialRepoURL?: string;
}) {
  const qc = useQueryClient();
  const ids = { chart: useId(), repo: useId(), repos: useId(), tabs: useId() };
  const current = splitChart(release.chart);
  const [chart, setChart] = useState(current.name);
  const remembered = useMemo(() => rememberedChartRepo(release, current.name), [release, current.name]);
  // Repositories on the server that have this chart, a likely source.
  const { data: serverRepos } = useHelmRepos(current.name, { enabled: !remembered && !initialRepoURL });
  const { data: allRepos } = useHelmRepos();
  // Until it's edited, the repository is the best guess there is.
  const [typedRepo, setRepoURL] = useState<string | null>(null);
  const repoURL = (typedRepo ?? (initialRepoURL || remembered || serverRepos?.[0]?.url || guessChartRepo(current.name))).trim();
  const suggestions = useMemo(() => {
    const seen = new Set<string>();
    return [...(allRepos ?? []), ...POPULAR_REPOS].filter((r) => !seen.has(r.url) && seen.add(r.url));
  }, [allRepos]);

  const [pickedVersion, setVersion] = useState<string | null>(initialVersion ?? null);
  const [base, setBase] = useState<Base>("release");
  // The values as edited, what they started from, and for defaults, the version.
  const [draft, setDraft] = useState<{ text: string; base: Base; version: string } | null>(null);
  const [wait, setWait] = useState(true);
  // Take over fields other field managers own, as helm upgrade --force-conflicts does.
  const [forceConflicts, setForceConflicts] = useState(false);
  const [tab, setTab] = useState<Tab>("values");
  const [busy, setBusy] = useState(false);
  // A dry run's or the upgrade's error, or, with a title, why its outcome is unknown.
  const [error, setError] = useState<{ kind: "dry" | "run" | "unknown"; message: string; title?: string } | null>(null);
  const [dryRun, setDryRun] = useState<{ key: string; result: HelmRunResult } | null>(null);
  // An upgrade, rollback or uninstall of the release still running shows here
  // rather than letting a second start, which Helm would refuse.
  const [opId, setOpId] = useState<string | null>(() => runningHelmOperation({ namespace: release.namespace, name: release.name })?.id ?? null);
  // Throwing edits away asks first, in the footer: to close, or to start from other values.
  const [confirming, setConfirming] = useState<{ close: true } | { base: Base } | null>(null);
  const op = useHelmOperations((s) => (opId ? s.ops[opId] : undefined));
  // That the cluster is production, before the release changes there.
  const { notices } = useGuard(NO_GUARD);

  const versions = useChartVersions(repoURL, chart.trim());
  const version = pickedVersion ?? defaultChartVersion(versions.data);
  const releaseValues = useHelmReleaseValues(release.namespace, release.name, { enabled: open });
  const defaults = useChartValues(repoURL, chart.trim(), version, { enabled: open && base === "defaults" });
  // Edits of the defaults are what differs from the version they started
  // from; after a version change the values not edited take the new defaults.
  const startedVersion = draft?.base === "defaults" ? draft.version : version;
  const started = useChartValues(repoURL, chart.trim(), startedVersion, { enabled: open && base === "defaults" });
  const readme = useChartReadme(repoURL, chart.trim(), version, { enabled: tab === "readme" });
  const currentManifest = useHelmRelease(release.namespace, release.name, { enabled: open && !!dryRun });

  const baseValues = releaseValues.data ?? NO_VALUES;
  const baseText = base === "release" ? valuesYaml(releaseValues.data) : (defaults.data?.values ?? "");
  const startedText = base === "release" ? baseText : (started.data?.values ?? "");
  const baseReady = base === "release" ? !!releaseValues.data : !!defaults.data && !!started.data;
  const baseError = base === "release" ? releaseValues.error : defaults.error ?? started.error;
  const text = draft?.base === base ? draft.text : baseText;
  const edited = draft?.base === base && draft.text !== startedText;
  const versionChanged = base === "defaults" && edited && startedVersion !== version;
  const parsed = useMemo(() => parseValues(text), [text]);
  const parsedStarted = useMemo(() => parseValues(started.data?.values ?? ""), [started.data]);

  // Both start from the new chart's defaults (--reset-values): the
  // release's values as edited, or only what differs from the defaults
  // the edits started from.
  const sendValues = parsed.values
    ? valuesYaml(base === "defaults" ? valuesOverrides(parsedStarted.values ?? {}, parsed.values) : parsed.values)
    : "";
  const body = { chartName: chart.trim(), repoURL, version, values: sendValues, resetValues: true, wait, timeout: HELM_WAIT_SECONDS, ...(forceConflicts ? { forceConflicts: true } : {}) };
  const bodyKey = JSON.stringify(body);
  const valuesErr = parsed.error ? t("helmInstall.valuesInvalid", { line: parsed.line ?? 1, error: parsed.error }) : undefined;
  const running = op?.status === "running";
  const ready = !!chart.trim() && !!repoURL && baseReady && !valuesErr && !busy && !running;

  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); setError(null); };
  const path = `/api/v1/helm/releases/${P(release.namespace)}/${P(release.name)}`;

  const dryRunWith = async (sent: typeof body) => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiClient.put<APIEnvelope<HelmRunResult>>(path, { ...sent, dryRun: true, wait: false }, { timeoutMs: routeTimeoutMs("PUT /api/v1/helm/releases/{namespace}/{name}"), retries: 0 });
      setDryRun({ key: JSON.stringify(sent), result: res?.data ?? {} });
      setTab("changes");
    } catch (e) {
      setError({ kind: "dry", message: helmErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  // The verdict takes the keyboard's focus from Take over, which goes with
  // the conflicts it offers to take over, and from the footer's Dry run,
  // disabled while it runs: while the check runs, the verdict or the tab
  // panel has it, and then the new verdict, which is read out as it gets
  // focus, or what went wrong.
  const verdictRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const focusVerdict = useRef(false);
  useEffect(() => {
    if (focusVerdict.current && !busy) {
      focusVerdict.current = false;
      (errorRef.current ?? verdictRef.current ?? panelRef.current)?.focus();
    }
  }, [busy, dryRun]);
  const dryRunNow = () => {
    if (!ready) return;
    (verdictRef.current ?? panelRef.current)?.focus();
    focusVerdict.current = true;
    void dryRunWith(body);
  };
  // The upgrade takes the fields over too, so the check is run again with it.
  const takeOver = () => {
    setForceConflicts(true);
    verdictRef.current?.focus();
    focusVerdict.current = true;
    void dryRunWith({ ...body, forceConflicts: true });
  };

  // The server answers at once and upgrades in the background; the dialog
  // shows its steps until it ends.
  const upgrade = () => {
    if (!ready) return;
    setError(null);
    const id = newOperationId();
    setOpId(id);
    const chartName = chart.trim();
    void runHelmOperation({ id, action: "upgrade", namespace: release.namespace, name: release.name, wait, timeout: HELM_WAIT_SECONDS },
      () => apiClient.put<APIEnvelope<HelmOperationState<HelmRunResult>>>(path, { ...body, operationId: id }, { headers: RESPOND_ASYNC, timeoutMs: routeTimeoutMs("PUT /api/v1/helm/releases/{namespace}/{name}"), retries: 0 }),
      () => rememberChartRepo(release, chartName, repoURL),
    ).catch(() => { /* the dialog, or the notification, says why */ })
      .finally(() => {
        void qc.invalidateQueries({ queryKey: ["helm-releases"] });
        for (const key of ["helm-history", "helm-values", "helm-release"]) {
          void qc.invalidateQueries({ queryKey: [key, release.namespace, release.name] });
        }
      });
  };

  useHelmOperationEnd(open ? opId : null, (ended) => {
    if (ended.status === "done") {
      if (!ended.notified) {
        const revision = (ended.result as HelmRunResult | undefined)?.release?.revision;
        kubeToast.success(ended.action === "upgrade" && revision ? t("helmUpgrade.done", { name: ended.name, revision }) : describeOperation(ended, "done"));
      }
      onClose();
      return;
    }
    setOpId(null);
    const unknown = ended.status === "unknown";
    setError({ kind: unknown ? "unknown" : "run", message: ended.error ?? "", title: ended.action !== "upgrade" || unknown ? describeOperation(ended, ended.status) : undefined });
  });

  // Closed while it runs, the upgrade goes on, with a notification.
  const requestClose = () => {
    if (running) {
      onClose();
    } else if (edited) {
      setConfirming({ close: true });
    } else {
      onClose();
    }
  };

  const startFrom = (next: Base) => {
    setConfirming(null);
    setDraft(null);
    setBase(next);
    setError(null);
  };
  const switchBase = (next: Base) => {
    if (next === base) return;
    if (edited) setConfirming({ base: next });
    else startFrom(next);
  };

  if (!open) return null;
  const result = dryRun?.result;
  const next = result?.release;
  const conflicts = !!result?.check?.problems.some((p) => p.conflicts?.length);

  return (
    <HelmDialogShell
      title={t("helmUpgrade.title", { name: release.name })}
      description={t("helmUpgrade.description", { chart: release.chart })}
      icon={<ArrowUpCircle className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />}
      onRequestClose={() => (confirming ? setConfirming(null) : requestClose())}
      onSubmit={upgrade}
      footer={confirming ? (
        "close" in confirming
          ? <DiscardConfirm onKeep={() => setConfirming(null)} onDiscard={onClose} />
          : <DiscardConfirm onKeep={() => setConfirming(null)} onDiscard={() => startFrom(confirming.base)} title={t("helmUpgrade.replaceTitle")} body={t("helmUpgrade.replaceBody")} action={t("createResource.replace")} />
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <p className="hidden min-w-0 flex-1 text-xs text-content-tertiary lg:block">{running ? t("helmProgress.hint") : t("helmUpgrade.keysHere", { key: keyHere("Mod-Enter") })}</p>
          <div className="flex shrink-0 justify-end gap-2">
            {running ? (
              <Button size="sm" onClick={requestClose}>{t("helmProgress.closeKeepRunning")}</Button>
            ) : (
              <>
                <Button size="sm" onClick={requestClose}>{t("common.cancel")}</Button>
                <Button size="sm" onClick={dryRunNow} loading={busy} disabled={!ready}>{t("helmUpgrade.dryRun")}</Button>
                <Button size="sm" variant="primary" onClick={upgrade} disabled={!ready} iconLeft={<ArrowUpCircle className="size-3.5" aria-hidden />}>
                  {t("helmUpgrade.upgrade")}
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    >
      {op && running ? (
        <div className="min-h-0 flex-1 overflow-auto"><HelmProgress op={op} /></div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:overflow-hidden">
          {error && (
            <div ref={errorRef} tabIndex={-1} className="mx-4 mt-3 shrink-0 rounded-lg sm:mx-5">
              <InlineError
                tone={error.kind === "unknown" ? "warning" : "error"}
                message={error.title ?? (error.kind === "dry" ? t("helmUpgrade.dryRunFailed") : t("helmUpgrade.failed"))}
                detail={<span className={cn("break-words text-xs", error.kind !== "unknown" && "font-mono")}>{error.message}</span>}
              />
            </div>
          )}
          <GuardNotices notices={notices} className="mx-4 mt-3 shrink-0 sm:mx-5" />
          <div className="grid shrink-0 grid-cols-1 gap-x-4 gap-y-3 border-b border-border px-4 py-3 sm:grid-cols-2 sm:px-5 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.6fr)_minmax(0,1fr)_auto]">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.chart} className="text-xs font-medium text-content-secondary">{t("helmUpgrade.chart")}</label>
              <input id={ids.chart} className="kg-input h-8 py-0 font-mono text-xs pointer-coarse:h-11" value={chart} spellCheck={false} autoCapitalize="none"
                onChange={(e) => { edit(setChart)(e.target.value); setVersion(null); }} />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.repo} className="text-xs font-medium text-content-secondary">{t("helmUpgrade.repository")}</label>
              <input
                id={ids.repo}
                list={ids.repos}
                aria-describedby={`${ids.repo}-hint`}
                className="kg-input h-8 py-0 font-mono text-xs pointer-coarse:h-11"
                value={repoURL}
                spellCheck={false}
                autoCapitalize="none"
                placeholder={t("helmUpgrade.repoPlaceholder", { http: "https://charts.example.com", oci: "oci://registry/charts" })}
                onChange={(e) => { edit(setRepoURL)(e.target.value); setVersion(null); }}
              />
              <datalist id={ids.repos}>
                {suggestions.map((r) => <option key={r.url} value={r.url}>{r.name}</option>)}
              </datalist>
              <p id={`${ids.repo}-hint`} className="text-xs text-content-tertiary">{t("helmUpgrade.repositoryHint")}</p>
            </div>
            <ChartVersionSelect
              versions={versions.data}
              loading={versions.isLoading && !!repoURL}
              error={versions.error ? helmErrorMessage(versions.error) : undefined}
              value={version}
              onChange={edit(setVersion)}
              installed={current.version}
            />
            {/* gap-2: two 16 px boxes 24 px apart or more, the least target spacing (WCAG 2.5.8). */}
            <div className="flex flex-col justify-end gap-2">
              <Checkbox checked={wait} onChange={edit(setWait)} label={t("helmInstall.wait", { minutes: HELM_WAIT_SECONDS / 60 })} wrapperClassName="text-xs text-content-secondary" />
              {(forceConflicts || conflicts) && (
                <Checkbox checked={forceConflicts} onChange={edit(setForceConflicts)} label={t("helmUpgrade.forceConflicts")} wrapperClassName="text-xs text-content-secondary" />
              )}
            </div>
          </div>

          <TabBar
            variant="underline"
            className="shrink-0 px-2 sm:px-3"
            ariaLabel={t("helmInstall.tabs")}
            activeTab={tab}
            onTabChange={(id) => setTab(id as Tab)}
            getPanelId={(id) => `${ids.tabs}-${id}`}
            tabs={[
              { id: "values", label: t("helm.values") },
              { id: "readme", label: t("helmReadme.title") },
              ...(dryRun ? [{ id: "changes", label: t("helmUpgrade.changesTab") }] : []),
            ]}
          />

          <div ref={panelRef} tabIndex={-1} id={`${ids.tabs}-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} className="flex min-h-[24rem] flex-1 flex-col lg:min-h-0">
            {tab === "values" && (
              <>
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs sm:px-5">
                  <span className="text-content-secondary">{t("helmUpgrade.startFrom")}</span>
                  <ViewSwitch
                    label={t("helmUpgrade.startFrom")}
                    value={base}
                    onChange={switchBase}
                    options={[
                      { value: "release", label: t("helmUpgrade.fromRelease") },
                      { value: "defaults", label: t("helmUpgrade.fromDefaults", { version: version || t("helmUpgrade.latest") }) },
                    ]}
                  />
                  <span className="basis-full text-content-tertiary sm:basis-auto">
                    {base === "release" ? t("helmUpgrade.fromReleaseHint") : t("helmUpgrade.fromDefaultsHint")}
                  </span>
                  {valuesErr && <span className="text-status-error" role="alert">{valuesErr}</span>}
                  {edited && <Button size="xs" className="ml-auto" onClick={() => setDraft(null)}>{t("helmInstall.reset")}</Button>}
                </div>
                {baseError && <InlineError className="m-4 shrink-0" message={t("helmUpgrade.valuesFailed")} detail={helmErrorMessage(baseError)} />}
                {defaults.data?.tooLarge && base === "defaults" && <p className="shrink-0 px-4 py-1.5 text-xs text-status-warning sm:px-5">{t("helmInstall.defaultsTooLarge")}</p>}
                {versionChanged && <p className="shrink-0 bg-status-info-muted px-4 py-1.5 text-xs text-content sm:px-5">{t("helmInstall.keptEdits", { version })}</p>}
                <div className={cn("min-h-0 flex-1", !baseReady && !baseError && "opacity-60")}>
                  <ValuesEditor
                    value={text}
                    readOnly={!baseReady}
                    onChange={(v) => { setDraft({ text: v, base, version: draft?.base === base ? draft.version : version }); setError(null); }}
                    label={base === "release" ? t("helmUpgrade.releaseValuesLabel") : t("helmInstall.valuesLabel", { version })}
                  />
                </div>
              </>
            )}
            {tab === "readme" && (
              <div className="min-h-0 flex-1 overflow-auto">
                {readme.isLoading && <p className="p-4 text-xs text-content-tertiary">{t("helmReadme.loading")}</p>}
                {readme.error && <InlineError className="m-4" message={t("helmReadme.failed")} detail={helmErrorMessage(readme.error)} />}
                {readme.data && <ChartReadme text={readme.data.readme} name={readme.data.name} truncated={readme.data.truncated} />}
              </div>
            )}
            {tab === "changes" && result && (
              <ReleaseDiff
                namespace={release.namespace}
                beforeManifest={currentManifest.data?.manifest ?? ""}
                afterManifest={result.manifest ?? ""}
                beforeValues={baseValues}
                afterValues={result.config ?? NO_VALUES}
                beforeLabel={t("helmUpgrade.now", { revision: release.revision })}
                afterLabel={t("helmUpgrade.after", { revision: next?.revision ?? release.revision + 1 })}
                header={
                  <>
                    {/* A new dry run's verdict is a new element, so focus on it reads it out. */}
                    <div key={dryRun?.key} ref={verdictRef} tabIndex={-1} className="rounded-lg">
                      <DryRunVerdict
                        check={result.check}
                        action="upgrade"
                        namespace={release.namespace}
                        onTakeOver={forceConflicts || busy ? undefined : takeOver}
                        accepted={t("helmUpgrade.dryRunPassed", { revision: next?.revision ?? release.revision + 1, chart: next?.chart ?? chart, app: next?.app_version || "-" })}
                      />
                    </div>
                    {dryRun?.key !== bodyKey && <p className="rounded-md bg-status-warning-muted px-2 py-1 text-xs text-content">{t("helmInstall.stale")}</p>}
                  </>
                }
              />
            )}
          </div>
        </div>
      )}
    </HelmDialogShell>
  );
}
