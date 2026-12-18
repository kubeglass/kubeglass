// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Install a chart, as helm install does: a release name and namespace, a
 * version from the repository, and the chart's default values to edit.
 * Only the edits are sent, so the release's values stay small and later
 * chart defaults still apply. A dry run renders what would be made first.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Download, Package } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { Button, Checkbox, TabBar } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { useHelmReleases } from "@/hooks/kube-query";
import { useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useChartReadme, useChartValues, useChartVersions } from "@/hooks/operations/useHelmCharts";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { keyHere } from "@/lib/extension-keys";
import { rememberChartRepo } from "@/lib/helm-repos";
import { mergeValues, parseValues, valuesOverrides, valuesYaml } from "@/lib/helm-values";
import { namespaceNameProblem } from "@/lib/namespace-name";
import { routeTimeoutMs } from "@/lib/route-timeouts";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope } from "@/types/kubernetes";

import { ChartReadme } from "./ChartReadme";
import { ChartVersionSelect, defaultChartVersion } from "./ChartVersionSelect";
import { HelmDialogShell } from "./HelmDialogShell";
import { HelmProgress } from "./HelmProgress";
import { InstallPreview } from "./InstallPreview";
import {
  describeOperation, HELM_WAIT_SECONDS, helmErrorMessage, type HelmOperationState, type HelmRunResult,
  newOperationId, RESPOND_ASYNC, runHelmOperation, runningHelmOperation, useHelmOperationEnd, useHelmOperations,
} from "./operations";
import { ValuesChanges } from "./ValuesChanges";
import { ValuesEditor } from "./ValuesEditor";

/** An install has no objects to look up yet: its guard is the cluster's marks alone. */
const NO_GUARD = {};

/** Helm's rule for release names: a DNS subdomain of at most 53 characters. */
const RELEASE_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

export function releaseNameError(name: string): string | undefined {
  if (!name) return t("helmInstall.nameRequired");
  if (name.length > 53) return t("helmInstall.nameTooLong");
  if (!RELEASE_NAME.test(name)) return t("helmInstall.nameInvalid");
  return undefined;
}

export function namespaceError(ns: string): string | undefined {
  if (!ns) return t("helmInstall.namespaceRequired");
  return namespaceNameProblem(ns);
}

export interface InstallChart {
  /** "podinfo" or, from a repository's search, "podinfo/podinfo". */
  name: string;
  version: string;
  app_version?: string;
  description?: string;
}

type Tab = "values" | "readme" | "preview";

export function HelmInstallDialog({ chart, repoName, repoURL, onClose }: {
  chart: InstallChart;
  repoName: string;
  repoURL: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const ids = { name: useId(), namespace: useId(), nsList: useId(), tabs: useId() };
  const chartName = chart.name.includes("/") ? chart.name.split("/").pop()! : chart.name;
  const curNs = useAppStore((s) => s.currentNamespace);

  // An install of this chart still running, from when the dialog was open before, shows again.
  const [adopted] = useState(() => runningHelmOperation({ chart: chartName }));
  const [releaseName, setReleaseName] = useState(adopted?.name ?? chartName);
  const [namespace, setNamespace] = useState(adopted?.namespace ?? (curNs && curNs !== "all" ? curNs : "default"));
  const [pickedVersion, setVersion] = useState<string | null>(null);
  const [createNsChoice, setCreateNs] = useState<boolean | null>(null);
  const [wait, setWait] = useState(true);
  // The values as edited, and the version whose defaults they started from.
  const [draft, setDraft] = useState<{ text: string; version: string } | null>(null);
  const [tab, setTab] = useState<Tab>("values");
  const [valuesView, setValuesView] = useState<"edit" | "changes">("edit");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<"dry" | null>(null);
  // A dry run's or the install's error, or, with a title, why its outcome is unknown.
  const [error, setError] = useState<{ kind: "dry" | "run" | "unknown"; message: string; title?: string } | null>(null);
  const [dryRun, setDryRun] = useState<{ key: string; result: HelmRunResult } | null>(null);
  const [opId, setOpId] = useState<string | null>(adopted?.id ?? null);
  // Closing with edited values asks first, in the footer.
  const [confirmingClose, setConfirmingClose] = useState(false);
  const op = useHelmOperations((s) => (opId ? s.ops[opId] : undefined));
  // That the cluster is production, before anything is installed there.
  const { notices } = useGuard(NO_GUARD);

  const versions = useChartVersions(repoURL, chartName);
  const version = pickedVersion ?? (defaultChartVersion(versions.data) || chart.version);
  const defaults = useChartValues(repoURL, chartName, version);
  const readme = useChartReadme(repoURL, chartName, version, { enabled: tab === "readme" });
  const { data: namespaces } = useNamespaces({ select: (list) => list.map((n) => n.metadata.name) });
  const { data: releases } = useHelmReleases();

  // Edits are what differs from the defaults they started from. After a
  // version change those are still the edits, and every value not edited
  // takes the new version's default, as the banner says.
  const started = useChartValues(repoURL, chartName, draft?.version ?? version);
  const defaultsText = defaults.data?.values ?? "";
  const startedText = started.data?.values ?? "";
  const text = draft?.text ?? defaultsText;
  const edited = draft !== null && draft.text !== startedText;
  const parsedDefaults = useMemo(() => parseValues(defaultsText), [defaultsText]);
  const parsedStarted = useMemo(() => parseValues(startedText), [startedText]);
  const parsed = useMemo(() => parseValues(text), [text]);
  // Without the defaults they started from, every value would count as an edit.
  const startedReady = !draft || !!started.data;
  const overrides = useMemo(
    () => (parsed.values && startedReady ? valuesOverrides(parsedStarted.values ?? {}, parsed.values) : undefined),
    [parsed, parsedStarted, startedReady],
  );
  // What the release would have: the defaults with the overrides on top.
  const resulting = useMemo(() => mergeValues(parsedDefaults.values ?? {}, overrides ?? {}), [parsedDefaults, overrides]);

  const nsKnown = !!namespaces?.length;
  const nsExists = !nsKnown || namespaces.includes(namespace);
  const createNs = createNsChoice ?? !nsExists;
  const nameErr = releaseNameError(releaseName)
    ?? (releases?.some((r) => r.name === releaseName && r.namespace === namespace) ? t("helmInstall.exists", { name: releaseName, namespace }) : undefined);
  const nsErr = namespaceError(namespace);
  const valuesErr = parsed.error ? t("helmInstall.valuesInvalid", { line: parsed.line ?? 1, error: parsed.error }) : undefined;
  const running = op?.status === "running";

  const body = {
    releaseName, namespace, chartName, repoURL, version,
    values: overrides ? valuesYaml(overrides) : "",
    createNamespace: createNs, wait, timeout: HELM_WAIT_SECONDS,
  };
  const bodyKey = JSON.stringify(body);
  const ready = !nameErr && !nsErr && !valuesErr && !!version && startedReady && !busy && !running;

  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); setError(null); };

  // Dry run is disabled while it runs, so the keyboard's focus goes to the
  // preview's verdict, or the tab panel, and then to the new verdict, which
  // is read out as it gets focus, or to what went wrong.
  const previewRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const focusResult = useRef(false);
  useEffect(() => {
    if (focusResult.current && !busy) {
      focusResult.current = false;
      (errorRef.current ?? previewRef.current ?? panelRef.current)?.focus();
    }
  }, [busy, dryRun]);

  const dryRunNow = async () => {
    setTouched(true);
    if (!ready) return;
    (previewRef.current ?? panelRef.current)?.focus();
    focusResult.current = true;
    setBusy("dry");
    setError(null);
    try {
      const res = await apiClient.post<APIEnvelope<HelmRunResult>>("/api/v1/helm/releases", { ...body, dryRun: true, wait: false }, { timeoutMs: routeTimeoutMs("POST /api/v1/helm/releases"), retries: 0 });
      setDryRun({ key: bodyKey, result: res?.data ?? {} });
      setTab("preview");
    } catch (e) {
      setError({ kind: "dry", message: helmErrorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  // The server answers at once and installs in the background; the dialog
  // shows its steps until it ends.
  const install = () => {
    setTouched(true);
    if (!ready) return;
    setError(null);
    const id = newOperationId();
    const release = { namespace, name: releaseName };
    setOpId(id);
    void runHelmOperation({ id, action: "install", ...release, wait, timeout: HELM_WAIT_SECONDS, chart: chartName },
      () => apiClient.post<APIEnvelope<HelmOperationState<HelmRunResult>>>("/api/v1/helm/releases", { ...body, operationId: id }, { headers: RESPOND_ASYNC, timeoutMs: routeTimeoutMs("POST /api/v1/helm/releases"), retries: 0 }),
      () => rememberChartRepo(release, chartName, repoURL),
    ).catch(() => { /* the dialog, or the notification, says why */ })
      .finally(() => void qc.invalidateQueries({ queryKey: ["helm-releases"] }));
  };

  useHelmOperationEnd(opId, (ended) => {
    if (ended.status === "done") {
      if (!ended.notified) {
        const release = encodeURIComponent(`${ended.namespace}/${ended.name}`);
        kubeToast.action(t("helmOps.done.install", { name: ended.name, namespace: ended.namespace }), t("helmInstall.openRelease"), () => void navigate(`/apps?tab=helm&release=${release}`));
      }
      onClose();
      return;
    }
    setOpId(null);
    const unknown = ended.status === "unknown";
    setError({ kind: unknown ? "unknown" : "run", message: ended.error ?? "", title: unknown ? describeOperation(ended, "unknown") : undefined });
  });

  // Closed while it runs, the install goes on, with a notification.
  const requestClose = () => {
    if (running) {
      onClose();
    } else if (edited && !confirmingClose) {
      setConfirmingClose(true);
    } else {
      onClose();
    }
  };

  const versionChanged = edited && draft?.version !== version;
  const showNameErr = touched || releaseName !== chartName ? nameErr : undefined;

  return (
    <HelmDialogShell
      title={t("helmInstall.title", { chart: chartName })}
      description={t("helmInstall.from", { repo: repoName || repoURL, url: repoURL })}
      icon={<Package className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />}
      onRequestClose={() => (confirmingClose ? setConfirmingClose(false) : requestClose())}
      onSubmit={install}
      footer={confirmingClose ? (
        <DiscardConfirm onKeep={() => setConfirmingClose(false)} onDiscard={onClose} />
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <p className="hidden min-w-0 flex-1 text-xs text-content-tertiary lg:block">{running ? t("helmProgress.hint") : t("helmInstall.keysHere", { key: keyHere("Mod-Enter") })}</p>
          <div className="flex shrink-0 justify-end gap-2">
            {running ? (
              <Button size="sm" onClick={requestClose}>{t("helmProgress.closeKeepRunning")}</Button>
            ) : (
              <>
                <Button size="sm" onClick={requestClose}>{t("common.cancel")}</Button>
                <Button size="sm" onClick={() => void dryRunNow()} loading={busy === "dry"} disabled={!!busy}>{t("helmUpgrade.dryRun")}</Button>
                <Button size="sm" variant="primary" onClick={install} disabled={!!busy} iconLeft={<Download className="size-3.5" aria-hidden />}>
                  {t("helmCatalog.install")}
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
                message={error.title ?? (error.kind === "dry" ? t("helmUpgrade.dryRunFailed") : t("helmInstall.failed"))}
                detail={<span className={cn("break-words text-xs", error.kind !== "unknown" && "font-mono")}>{error.message}</span>}
              />
            </div>
          )}
          <GuardNotices notices={notices} className="mx-4 mt-3 shrink-0 sm:mx-5" />
          <div className="grid shrink-0 grid-cols-1 gap-x-4 gap-y-3 border-b border-border px-4 py-3 sm:grid-cols-2 sm:px-5 lg:grid-cols-[1fr_1fr_1fr_auto]">
            <Field id={ids.name} label={t("helmCatalog.releaseName")} error={showNameErr}>
              <input
                id={ids.name}
                className={cn("kg-input h-8 py-0 font-mono text-xs pointer-coarse:h-11", showNameErr && "border-status-error")}
                value={releaseName}
                onChange={(e) => edit(setReleaseName)(e.target.value.trim())}
                spellCheck={false}
                autoCapitalize="none"
                aria-invalid={!!showNameErr || undefined}
                aria-describedby={showNameErr ? `${ids.name}-error` : undefined}
              />
            </Field>
            <Field id={ids.namespace} label={t("common.namespace")} error={nsErr} hint={!nsErr && !nsExists ? t("helmInstall.namespaceNew", { namespace }) : undefined}>
              <input
                id={ids.namespace}
                className={cn("kg-input h-8 py-0 font-mono text-xs pointer-coarse:h-11", nsErr && "border-status-error")}
                value={namespace}
                onChange={(e) => edit(setNamespace)(e.target.value.trim())}
                list={ids.nsList}
                spellCheck={false}
                autoCapitalize="none"
                aria-invalid={!!nsErr || undefined}
                aria-describedby={nsErr || !nsExists ? `${ids.namespace}-error` : undefined}
              />
              <datalist id={ids.nsList}>{(namespaces ?? []).map((n) => <option key={n} value={n} />)}</datalist>
            </Field>
            <ChartVersionSelect
              versions={versions.data}
              loading={versions.isLoading}
              error={versions.error ? helmErrorMessage(versions.error) : undefined}
              value={version}
              onChange={edit(setVersion)}
            />
            <div className="flex flex-col justify-end gap-1.5">
              <Checkbox checked={createNs} onChange={edit(setCreateNs)} label={t("helmInstall.createNamespace")} wrapperClassName="text-xs text-content-secondary" />
              <Checkbox checked={wait} onChange={edit(setWait)} label={t("helmInstall.wait", { minutes: HELM_WAIT_SECONDS / 60 })} wrapperClassName="text-xs text-content-secondary" />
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
              ...(dryRun ? [{ id: "preview", label: t("helmInstall.dryRunTab") }] : []),
            ]}
          />

          <div ref={panelRef} tabIndex={-1} id={`${ids.tabs}-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} className="flex min-h-[24rem] flex-1 flex-col lg:min-h-0">
            {tab === "values" && (
              <>
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs sm:px-5">
                  <span className="text-content-secondary">
                    {defaults.isLoading
                      ? t("helmInstall.loadingDefaults", { version })
                      : overrides && countLeaves(overrides) > 0
                        ? t("helmInstall.changes", { count: countLeaves(overrides), version })
                        : t("helmInstall.unchanged", { version })}
                  </span>
                  {valuesErr && <span className="text-status-error" role="alert">{valuesErr}</span>}
                  {defaults.data?.tooLarge && <span className="text-status-warning">{t("helmInstall.defaultsTooLarge")}</span>}
                  {defaults.error && <span className="text-status-error">{t("helmInstall.defaultsFailed", { error: helmErrorMessage(defaults.error) })}</span>}
                  <div className="ml-auto flex items-center gap-2">
                    <div role="group" aria-label={t("helmInstall.valuesViews")} className="inline-flex rounded-md border border-border bg-surface-inset p-0.5">
                      {(["edit", "changes"] as const).map((v) => (
                        <button key={v} type="button" aria-pressed={valuesView === v} onClick={() => setValuesView(v)}
                          className={cn("rounded px-2 py-0.5", valuesView === v ? "bg-surface text-content shadow-sm" : "text-content-tertiary hover:text-content-secondary")}>
                          {t(`helmInstall.view.${v}`)}
                        </button>
                      ))}
                    </div>
                    {edited && <Button size="xs" onClick={() => setDraft(null)}>{t("helmInstall.reset")}</Button>}
                  </div>
                </div>
                {versionChanged && <p className="shrink-0 bg-status-info-muted px-4 py-1.5 text-xs text-content sm:px-5">{t("helmInstall.keptEdits", { version })}</p>}
                <div className="min-h-0 flex-1">
                  {valuesView === "edit"
                    ? <ValuesEditor value={text} onChange={(v) => { setDraft({ text: v, version: draft?.version ?? version }); setError(null); }} label={t("helmInstall.valuesLabel", { version })} />
                    : <div className="h-full overflow-auto"><ValuesChanges before={parsedDefaults.values ?? {}} after={resulting} label={t("helmInstall.changesLabel")} empty={t("helmInstall.noChanges")} /></div>}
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
            {tab === "preview" && dryRun && <InstallPreview runKey={dryRun.key} verdictRef={previewRef} result={dryRun.result} stale={dryRun.key !== bodyKey} namespace={namespace} />}
          </div>
        </div>
      )}
    </HelmDialogShell>
  );
}

/** How many values an override sets. */
export function countLeaves(v: Record<string, unknown>): number {
  return Object.values(v).reduce<number>(
    (n, x) => n + (x && typeof x === "object" && !Array.isArray(x) ? countLeaves(x as Record<string, unknown>) : 1),
    0,
  );
}

/** Asks before edited values are thrown away. */
export function DiscardConfirm({ onKeep, onDiscard, title = t("helmInstall.discardTitle"), body = t("helmInstall.discardBody"), action = t("createResource.discard") }: {
  onKeep: () => void;
  onDiscard: () => void;
  title?: string;
  body?: string;
  action?: string;
}) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center" role="alertdialog" aria-label={title}>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-content">{title}</p>
        <p className="text-xs text-content-secondary">{body}</p>
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        <Button size="sm" onClick={onKeep} ref={(el) => el?.focus()}>{t("createResource.keepEditing")}</Button>
        <Button size="sm" variant="danger" onClick={onDiscard}>{action}</Button>
      </div>
    </div>
  );
}

function Field({ id, label, error, hint, children }: { id: string; label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-content-secondary">{label}</label>
      {children}
      {(error || hint) && (
        <p id={`${id}-error`} className={cn("text-xs", error ? "text-status-error" : "text-content-tertiary")} role={error ? "alert" : undefined}>{error ?? hint}</p>
      )}
    </div>
  );
}
