// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import {
  AlertCircle,
  Download,
  Loader2,
  Package,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { memo, useCallback, useId, useMemo, useRef, useState } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { HelmInstallDialog } from "@/components/helm/HelmInstallDialog";
import { helmErrorMessage } from "@/components/helm/operations";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState } from "@/components/shared/EmptyState";
import { CardSkeleton } from "@/components/shared/EmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { Button } from "@/components/ui";
import { SearchInput } from "@/components/ui/SearchInput";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import {
  type HelmChartResult,
  isRepoNameTaken,
  type RepoChart,
  useAddHelmRepo,
  useAllReposChartSearch,
  useCanEditHelmRepos,
  useHelmChartSearch,
  useHelmRepos,
  useRemoveHelmRepo,
} from "@/hooks/operations/useHelmCatalog";
import { useUpdateHelmRepos } from "@/hooks/operations/useHelmCharts";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useSearchParam } from "@/hooks/useSearchParam";
import { t } from "@/i18n";
import { POPULAR_REPOS } from "@/lib/helm-repos";
import { cn, namesWithMore } from "@/lib/utils";

/** Charts shown from every repository before Show all, so a large index doesn't fill the page. */
const FIRST_CHARTS = 24;

// Main page

/** A repository URL as Helm writes it, with or without a trailing slash. */
const repoURLKey = (url: string) => url.replace(/\/+$/, "");

function HelmCatalogPage() {
  const inHub = useIsInsideHub();
  const readOnly = useReadOnly();
  // The repositories are the server's, for every user: adding one and
  // updating their indexes is for admins, and read-only mode refuses it too.
  const canEditRepos = useCanEditHelmRepos();
  const [repoName, setRepoName] = useSearchParam("repo", "");
  const [keyword, setKeyword] = useSearchParam("q", "");
  // A link with ?q= searches for it at once; typing waits for a pause.
  const [debouncedKeyword, setDebouncedKeyword] = useState(keyword);

  const [showAddRepo, setShowAddRepo] = useState(false);
  const [newRepoName, setNewRepoName] = useState("");
  const [newRepoURL, setNewRepoURL] = useState("");

  const [installChart, setInstallChart] = useState<{ chart: HelmChartResult; repo: string } | null>(null);
  const [showAll, setShowAll] = useState(false);

  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const handleKeywordChange = useCallback((v: string) => {
    setKeyword(v);
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setDebouncedKeyword(v), 350);
  }, [setKeyword]);

  const chartSearch = useHelmChartSearch(repoName, debouncedKeyword || undefined);
  const addRepo = useAddHelmRepo();
  const updateRepos = useUpdateHelmRepos();
  const reposQuery = useHelmRepos();
  const repos = useMemo(() => reposQuery.data ?? [], [reposQuery.data]);
  // Until the list is in, nothing is known of what is set up: no popular
  // repositories (one may be set up already) and no "none".
  const reposKnown = !!reposQuery.data;
  const repoNames = useMemo(() => repos.map((r) => r.name), [repos]);
  // Without a repository picked, every repository's index is searched.
  const everywhere = useAllReposChartSearch(repoNames, debouncedKeyword, !repoName);
  const configured = useMemo(() => new Set(repos.map((r) => repoURLKey(r.url))), [repos]);
  const morePopular = POPULAR_REPOS.filter((r) => !configured.has(repoURLKey(r.url)));

  // Closed, by any way, the panel no longer shows the add's error, so the
  // add stops counting as shown and the app's toast says it (lib/mutation-errors).
  const resetAdd = addRepo.reset;
  const closeAddRepo = useCallback(() => {
    setShowAddRepo(false);
    resetAdd();
  }, [resetAdd]);

  const opened = useCallback((name: string) => {
    setRepoName(name);
    closeAddRepo();
    setNewRepoName("");
    setNewRepoURL("");
  }, [setRepoName, closeAddRepo]);

  const handleAddRepo = useCallback(() => {
    const name = newRepoName.trim();
    if (!name || !newRepoURL.trim()) return;
    addRepo.mutate(
      { name, url: newRepoURL.trim() },
      {
        onSuccess: (res) => {
          // "exists": it was there, and its index was fetched again; "updated": with the credentials sent.
          const status = (res as { data?: { status?: string } } | undefined)?.data?.status;
          kubeToast.success(status === "updated" ? t("helmCatalog.repoCredentialsUpdated", { name })
            : status === "exists" ? t("helmCatalog.repoUpdated", { name }) : t("helmCatalog.addedRepo", { value: name }));
          opened(name);
        },
      },
    );
  }, [addRepo, newRepoName, newRepoURL, opened]);

  // One click adds a popular repository; when its name is taken, the form
  // opens with it, to pick another name or update the one there is.
  const handleQuickAdd = useCallback(
    (repo: { name: string; url: string }) => {
      addRepo.mutate(
        { name: repo.name, url: repo.url },
        {
          onSuccess: () => setRepoName(repo.name),
          onError: () => {
            setNewRepoName(repo.name);
            setNewRepoURL(repo.url);
            setShowAddRepo(true);
          },
        },
      );
    },
    [addRepo, setRepoName],
  );

  // Removed after asking, as helm repo remove removes it.
  const removeRepo = useRemoveHelmRepo();
  const addRepoRef = useRef<HTMLButtonElement>(null);
  const handleRemoveRepo = useCallback(async (name: string) => {
    const ok = await confirm({
      title: t("helmCatalog.removeRepoTitle", { name }),
      description: t("helmCatalog.removeRepoBody"),
      confirmLabel: t("helmCatalog.remove"),
      variant: "danger",
    });
    if (!ok) return;
    // The trash button the focus came back to goes with the repository: the next one gets it, or Add repository.
    const names = repos.map((r) => r.name);
    const at = names.indexOf(name);
    const next = names[at + 1] ?? names[at - 1];
    removeRepo.mutate(name, {
      onSuccess: () => {
        kubeToast.success(t("helmCatalog.removedRepo", { name }));
        const target = next ? document.querySelector<HTMLElement>(`[data-helm-repo="${CSS.escape(next)}"]`) : addRepoRef.current;
        target?.focus();
      },
      onError: (e) => kubeToast.apiError(t("helmCatalog.removeRepoFailed", { name }), e),
    });
  }, [removeRepo, repos]);

  // Instead of adding a repository under a taken name: update that one.
  const updateTaken = useCallback((name: string) => {
    updateRepos.mutate({ name }, {
      // The hook says why it wasn't updated.
      onSuccess: (res) => {
        if (res.some((r) => r.error)) return;
        kubeToast.success(t("helmCatalog.repoUpdated", { name }));
        addRepo.reset();
        opened(name);
      },
      onError: (e) => kubeToast.apiError(t("helmUpdates.checkFailed"), e),
    });
  }, [updateRepos, addRepo, opened]);

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto">
      <div className={cn("flex items-center", inHub ? "justify-end" : "justify-between")}>
        {!inHub && (
          <div>
            <h1 className="text-xl font-semibold text-content">{t("helmCatalog.helmChartCatalog")}</h1>
            <p className="mt-1 text-sm text-content-tertiary">
              {t("helmCatalog.browseSearchAndInstall")}
            </p>
          </div>
        )}
        {canEditRepos && (
          <Button
            ref={addRepoRef}
            onClick={() => (showAddRepo ? closeAddRepo() : setShowAddRepo(true))}
            variant="primary"
            iconLeft={<Plus size={16} />}
          >
            {t("helmCatalog.addRepository")}
          </Button>
        )}
      </div>

      {showAddRepo && canEditRepos && (
        <AddRepoPanel
          name={newRepoName}
          url={newRepoURL}
          onNameChange={(v) => { setNewRepoName(v); addRepo.reset(); }}
          onURLChange={(v) => { setNewRepoURL(v); addRepo.reset(); }}
          onSubmit={handleAddRepo}
          onCancel={closeAddRepo}
          isPending={addRepo.isPending}
          error={addRepo.error}
          onUpdateTaken={() => updateTaken(newRepoName.trim())}
          updating={updateRepos.isPending}
        />
      )}

      {!repoName && reposQuery.isLoading && <CardSkeleton lines={4} />}

      {!repoName && !reposKnown && reposQuery.error && (
        <QueryError error={reposQuery.error} onRetry={() => void reposQuery.refetch()} headings={{ failed: t("helmCatalog.reposFailed") }} />
      )}

      {!repoName && reposKnown && repos.length === 0 && !canEditRepos && (
        <EmptyState
          icon={<Package className="h-7 w-7 text-content-tertiary" aria-hidden />}
          title={t("helmCatalog.noReposSetUp")}
          description={readOnly ? t("helmCatalog.noReposReadOnly") : t("helmCatalog.noReposAskAdmin")}
        />
      )}

      {!repoName && repos.length > 0 && (
        <section aria-labelledby="catalog-all" className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 id="catalog-all" className="sr-only">{t("helmCatalog.allCharts")}</h2>
            <SearchInput
              value={keyword}
              onChange={(v) => { handleKeywordChange(v); setShowAll(false); }}
              placeholder={t("helmCatalog.searchAllRepos", { count: repos.length })}
              aria-label={t("helmCatalog.searchAllRepos", { count: repos.length })}
              wrapperClassName="flex-1 min-w-[240px]"
            />
            {!everywhere.isLoading && (
              <span className="text-xs text-content-tertiary" role="status">
                {t("helmCatalog.chartCount", { count: everywhere.charts.length })}
              </span>
            )}
          </div>
          {everywhere.unindexed.length > 0 && (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-surface-inset px-3 py-2 text-xs text-content-secondary">
              <span>{t("helmCatalog.unindexed", { count: everywhere.unindexed.length, repos: namesWithMore(everywhere.unindexed) })}</span>
              {canEditRepos && (
                <Button size="xs" loading={updateRepos.isPending} onClick={() => updateRepos.mutate(undefined, { onError: (e) => kubeToast.apiError(t("helmUpdates.checkFailed"), e) })}>{t("helmCatalog.updateRepos")}</Button>
              )}
            </p>
          )}
          {everywhere.failed.length > 0 && (
            <p className="text-xs text-status-error">{t("helmCatalog.searchFailedIn", { count: everywhere.failed.length, repos: namesWithMore(everywhere.failed) })}</p>
          )}
          {everywhere.isLoading ? (
            <CardSkeleton lines={4} />
          ) : (
            <>
              <ChartGrid
                charts={showAll ? everywhere.charts : everywhere.charts.slice(0, FIRST_CHARTS)}
                isLoading={false}
                error={null}
                onRetry={() => {}}
                onInstall={readOnly ? undefined : (c) => setInstallChart({ chart: c, repo: (c as RepoChart).repo })}
                showRepo
              />
              {!showAll && everywhere.charts.length > FIRST_CHARTS && (
                <Button size="sm" onClick={() => setShowAll(true)}>{t("helmCatalog.showAll", { count: everywhere.charts.length })}</Button>
              )}
            </>
          )}
        </section>
      )}

      {!repoName && repos.length > 0 && (
        <div className="rounded-xl border border-border bg-surface-secondary p-4">
          <h2 className="mb-3 text-sm font-semibold text-content-primary">{t("helmCatalog.yourRepositories")}</h2>
          <div className="flex flex-wrap gap-2">
            {repos.map((r) => (
              <span key={r.name} className="inline-flex items-center gap-0.5">
                <Button onClick={() => setRepoName(r.name)} size="xs" iconLeft={<Package size={12} />} title={r.url} data-helm-repo={r.name}>
                  {r.name}
                </Button>
                {canEditRepos && (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={t("helmCatalog.removeRepo", { name: r.name })}
                    title={t("helmCatalog.removeRepo", { name: r.name })}
                    loading={removeRepo.isPending && removeRepo.variables === r.name}
                    onClick={() => void handleRemoveRepo(r.name)}
                  >
                    <Trash2 size={12} aria-hidden />
                  </Button>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {!repoName && canEditRepos && reposKnown && morePopular.length > 0 && (
        <div className="rounded-xl border border-border bg-surface-secondary p-4">
          <h2 className="mb-3 text-sm font-semibold text-content-primary">{t("helmCatalog.popularRepositories")}</h2>
          <p className="mb-4 text-xs text-content-tertiary">
            {t("helmCatalog.clickToAddA")}
          </p>
          <div className="flex flex-wrap gap-2">
            {morePopular.map((r) => (
              <Button
                key={r.name}
                onClick={() => handleQuickAdd(r)}
                disabled={addRepo.isPending}
                size="xs"
                iconLeft={<Package size={12} />}
              >
                {r.name}
              </Button>
            ))}
          </div>
        </div>
      )}

      {repoName && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex items-center gap-2 rounded-lg border border-accent-primary/30 bg-accent-primary/10 px-3 py-1.5 text-sm font-medium text-accent-primary">
            <Package size={14} />
            {repoName}
            <button
              onClick={() => { setRepoName(""); setKeyword(""); setDebouncedKeyword(""); }}
              className="ml-1 rounded p-0.5 transition hover:bg-accent-primary/20"
              aria-label={t("common.close")}
            >
              <X size={12} />
            </button>
          </div>

          <SearchInput
            value={keyword}
            onChange={handleKeywordChange}
            placeholder={t("helmCatalog.searchCharts")}
            wrapperClassName="flex-1 min-w-[240px]"
          />
        </div>
      )}

      {repoName && (
        <ChartGrid
          charts={chartSearch.data ?? []}
          isLoading={chartSearch.isLoading}
          error={chartSearch.error}
          onRetry={() => void chartSearch.refetch()}
          onInstall={readOnly ? undefined : (c) => setInstallChart({ chart: c, repo: repoName })}
        />
      )}

      {installChart && (
        <HelmInstallDialog
          chart={installChart.chart}
          repoName={installChart.repo}
          repoURL={repos.find((r) => r.name === installChart.repo)?.url ?? POPULAR_REPOS.find((r) => r.name === installChart.repo)?.url ?? ""}
          onClose={() => setInstallChart(null)}
        />
      )}

    </div>
  );
}

export default memo(HelmCatalogPage);

// Sub-components

/** Panel for adding a custom repository. */
const AddRepoPanel = memo(function AddRepoPanel(props: {
  name: string;
  url: string;
  onNameChange: (v: string) => void;
  onURLChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  isPending: boolean;
  error: Error | null;
  /** Updates the repository that has the name, when the add was refused for it. */
  onUpdateTaken: () => void;
  updating: boolean;
}) {
  const taken = isRepoNameTaken(props.error);
  const titleId = useId();
  return (
    // A form: Enter in either field adds. The server says what is wrong with a name or URL, in the UI's words.
    <form
      noValidate
      className="rounded-xl border border-border bg-surface-secondary p-4"
      aria-labelledby={titleId}
      onSubmit={(e) => {
        e.preventDefault();
        if (!props.isPending && props.name.trim() && props.url.trim()) props.onSubmit();
      }}
    >
      <h2 id={titleId} className="mb-3 text-sm font-semibold text-content-primary">{t("helmCatalog.addHelmRepository")}</h2>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-content-secondary">
          {t("common.name")}
          {/* Opened from Add repository: the focus goes to the first field. */}
          {/* eslint-disable jsx-a11y/no-autofocus */}
          <input
            autoFocus
            value={props.name}
            onChange={(e) => props.onNameChange(e.target.value)}
            placeholder="my-repo"
            required
            maxLength={253}
            pattern="[a-z0-9][a-z0-9.-]*[a-z0-9]"
            className="kg-input w-48"
          />
          {/* eslint-enable jsx-a11y/no-autofocus */}
        </label>
        <label className="flex flex-1 min-w-[280px] flex-col gap-1 text-xs text-content-secondary">
          {t("helmCatalog.url")}
          <input
            type="url"
            value={props.url}
            onChange={(e) => props.onURLChange(e.target.value)}
            /* i18n-ignore */ placeholder="https://charts.example.com"
            required
            className="kg-input w-full"
          />
        </label>
        <div className="flex gap-2">
          <Button
            type="submit"
            disabled={props.isPending || !props.name.trim() || !props.url.trim()}
            variant="primary"
            iconLeft={props.isPending ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
          >
            {t("helmCatalog.add")}
          </Button>
          <Button
            onClick={props.onCancel}
          >
            {t("common.cancel")}
          </Button>
        </div>
      </div>
      {props.error && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs" role="alert">
          <p className={cn("flex min-w-0 items-start gap-1.5", taken ? "text-content-secondary" : "text-status-error")}>
            <AlertCircle size={12} className="mt-0.5 shrink-0" aria-hidden /> <span className="min-w-0 break-words">{helmErrorMessage(props.error)}</span>
          </p>
          {taken && (
            <Button size="xs" onClick={props.onUpdateTaken} loading={props.updating}>
              {t("helmCatalog.updateTaken", { name: props.name.trim() })}
            </Button>
          )}
        </div>
      )}
    </form>
  );
});

/** Grid of chart cards. */
const ChartGrid = memo(function ChartGrid(props: {
  charts: HelmChartResult[];
  isLoading: boolean;
  error: Error | null;
  onRetry: () => void;
  onInstall?: (c: HelmChartResult) => void;
  /** Name each chart's repository, for results from several. */
  showRepo?: boolean;
}) {
  if (props.isLoading) {
    return (
      <div className="py-6">
        <CardSkeleton lines={6} />
      </div>
    );
  }

  if (props.error) {
    return <QueryError error={props.error} headings={{ failed: t("helmCatalog.failedToSearchCharts") }} onRetry={props.onRetry} />;
  }

  if (props.charts.length === 0) {
    return (
      <EmptyState
        icon={<Package className="w-7 h-7 text-content-tertiary" />}
        title={t("helmCatalog.noChartsFound")}
        description={t("helmCatalog.tryADifferentSearch")}
      />
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {props.charts.map((c) => (
        <ChartCard key={c.name + c.version} chart={c} onInstall={props.onInstall} showRepo={props.showRepo} />
      ))}
    </div>
  );
});

/** Individual chart card. */
const ChartCard = memo(function ChartCard(props: {
  chart: HelmChartResult;
  onInstall?: (c: HelmChartResult) => void;
  showRepo?: boolean;
}) {
  const { chart, onInstall, showRepo } = props;
  const [repo, shortName] = chart.name.includes("/") ? chart.name.split("/") : ["", chart.name];

  return (
    <div className="group flex flex-col kg-card p-4">
      {/* avatar + name */}
      <div className="mb-3 flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent-primary/10 text-accent-primary">
          <Package size={20} />
        </div>
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-content-primary" title={chart.name}>
            {shortName}
          </h3>
          <p className="text-xs text-content-tertiary">{showRepo && repo ? `${repo} · ${chart.version}` : chart.version}</p>
        </div>
      </div>

      {/* description */}
      <p className="mb-4 line-clamp-2 flex-1 text-xs leading-relaxed text-content-secondary">
        {chart.description || t("helmCatalog.noDescriptionAvailable")}
      </p>

      {/* footer */}
      <div className="flex items-center justify-between">
        {chart.app_version && (
          <span className="rounded-md bg-surface-secondary px-2 py-0.5 text-xs font-medium text-content-tertiary">
            {t("helmCatalog.app", { app_version: chart.app_version })}
          </span>
        )}
        {onInstall && (
          <Button
            onClick={() => onInstall(chart)}
            variant="primary"
            size="xs"
            className="ml-auto"
            iconLeft={<Download size={12} />}
          >
            {t("helmCatalog.install")}
          </Button>
        )}
      </div>
    </div>
  );
});
