// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ImagesPage - Cluster-wide container image inventory & audit.
 *
 * Shows unique images with pod counts, registries, :latest warnings,
 * and missing digest flags.
 */
import {
  AlertTriangle,
  Box,
  Package,
  Server,
  Shield,
} from "lucide-react";
import { useMemo } from "react";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { EmptyState } from "@/components/shared/EmptyState";
import { NamespaceEmptyState } from "@/components/shared/NamespaceEmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { Checkbox } from "@/components/ui";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { type ImageInfo, useImages } from "@/hooks/resources/useImages";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useBoolSearchParam } from "@/hooks/useSearchParam";
import { t } from "@/i18n";
import { cn, namesWithMore } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
function truncate(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)  }…` : s;
}

function ImagesPageBase() {
  const inHub = useIsInsideHub();
  const ns = useAppStore((s) => s.currentNamespace);
  const allowed = useAllowedNamespaces();
  const { data, isLoading, error, refetch } = useImages(ns, allowed);
  const [showLatestOnly, setShowLatestOnly] = useBoolSearchParam("latest", false);

  const images = useMemo(() => {
    if (!data?.images) return [];
    if (!showLatestOnly) return data.images;
    return data.images.filter((img) => img.isLatest);
  }, [data, showLatestOnly]);

  const imgColumns = useMemo<TableColumn<ImageInfo>[]>(
    () => [
      {
        key: "image", width: "minmax(16rem, 2.5fr)",
        label: t("images.image"),
        sortValue: (img) => img.image,
        searchValue: (img) => [img.image, img.registry, ...img.namespaces].join(" "),
        render: (img) => (
          <div className="flex items-center gap-2 min-w-0">
            <Package className="h-3.5 w-3.5 text-accent flex-shrink-0" />
            <div className="min-w-0">
              <div className="font-mono font-medium text-content truncate max-w-[360px]" title={img.image}>
                {img.image}
              </div>
              <div className="truncate text-xs text-content-tertiary">
                {img.registry} / {truncate(img.repository, 40)}
              </div>
            </div>
          </div>
        ),
      },
      {
        key: "tag", width: "minmax(7rem, 1fr)",
        label: t("images.tag"),
        sortValue: (img) => img.tag,
        render: (img) => (
          <span className={cn(
            "inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-xs",
            img.isLatest ? "bg-status-warning-muted text-status-warning" : "text-content-secondary",
          )}>
            {img.isLatest && <AlertTriangle className="h-2.5 w-2.5" />}
            {img.tag}
          </span>
        ),
      },
      {
        key: "pods", width: "4.5rem",
        label: t("images.pods"),
        numeric: true,
        sortValue: (img) => img.podCount,
        render: (img) => <span className="text-xs tabular-nums font-medium">{img.podCount}</span>,
      },
      {
        key: "containers", width: "6rem",
        label: t("images.containers"),
        numeric: true,
        sortValue: (img) => img.containers,
        render: (img) => <span className="text-xs tabular-nums">{img.containers}</span>,
      },
      {
        key: "namespaces", width: "minmax(8rem, 1.2fr)",
        label: t("images.namespaces"),
        searchValue: (img) => img.namespaces.join(" "),
        render: (img) => (
          <div className="flex flex-wrap gap-1">
            {img.namespaces.slice(0, 3).map((ns) => (
              <span key={ns} className="px-1.5 py-0.5 rounded bg-surface-inset text-xs">{ns}</span>
            ))}
            {img.namespaces.length > 3 && (
              <span className="text-xs text-content-tertiary">+{img.namespaces.length - 3}</span>
            )}
          </div>
        ),
      },
      {
        key: "pullPolicy", width: "7rem",
        label: t("images.pullPolicy"),
        align: "center" as const,
        sortValue: (img) => img.pullPolicy,
        render: (img) => <span className="text-xs text-content-tertiary">{img.pullPolicy}</span>,
      },
      {
        key: "digest", width: "minmax(8rem, 1fr)",
        label: t("images.digest"),
        align: "center" as const,
        sortValue: (img) => (img.hasDigest ? 1 : 0),
        render: (img) => img.hasDigest
          ? <Shield className="h-3.5 w-3.5 text-status-success mx-auto" />
          : <span className="text-xs text-content-tertiary">-</span>,
      },
    ],
    [],
  );

  // In the address, so a pod's image links (?q=) filter the list, and Back keeps it.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");

  if (isLoading) {
    return (
      <div className="flex-1">
        <TableSkeleton columns={7} rows={10} />
      </div>
    );
  }

  // A refresh that fails keeps the images already shown.
  if (error && !data) {
    return (
      <div className="flex-1">
        <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("images.failedToLoadImages") }} />
      </div>
    );
  }

  const summary = data?.summary;
  const skipped = data?.skippedNamespaces ?? [];
  const leftOut = data?.namespacesLeftOut ?? 0;

  return (
    <div className="flex-1 min-h-0 space-y-3 overflow-y-auto">
      {!inHub && (
        <div>
          <h1 className="text-xl font-semibold text-content">{t("images.containerImages")}</h1>
          <p className="text-sm text-content-tertiary mt-1">
            {t("images.clusterWideImageInventory")}
          </p>
        </div>
      )}

      {skipped.length > 0 && (
        <p className="text-xs text-content-tertiary">
          {t("images.skippedNamespaces", { count: skipped.length, namespaces: namesWithMore(skipped) })}
        </p>
      )}
      {leftOut > 0 && (
        <p className="text-xs text-content-tertiary">{t("images.namespacesLeftOut", { count: leftOut })}</p>
      )}

      {/* Summary cards */}
      {summary && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="kg-card p-4">
            <div className="text-xs text-content-tertiary">{t("images.uniqueImages")}</div>
            <div className="text-2xl font-bold mt-1">{summary.totalImages}</div>
          </div>
          <div className="kg-card p-4">
            <div className="text-xs text-content-tertiary">{t("images.totalPods")}</div>
            <div className="text-2xl font-bold mt-1">{summary.totalPods}</div>
          </div>
          {/* Amber only when there are some: a count of none is nothing to look at. */}
          <div className="kg-card p-4">
            <div className={cn("flex items-center gap-1 text-xs", summary.latestCount > 0 ? "text-status-warning" : "text-content-tertiary")}>
              <AlertTriangle className="h-3 w-3" aria-hidden />
              {t("images.latestTags")}
            </div>
            <div className={cn("text-2xl font-bold mt-1 tabular-nums", summary.latestCount > 0 && "text-status-warning")}>{summary.latestCount}</div>
          </div>
          <div className="kg-card p-4">
            <div className="text-xs text-content-tertiary">{t("images.noDigest")}</div>
            <div className="text-2xl font-bold mt-1">{summary.noDigestCount}</div>
          </div>
          <div className="kg-card p-4">
            <div className="flex items-center gap-1 text-xs text-content-tertiary">
              <Server className="h-3 w-3" />
              {t("images.registries")}
            </div>
            <div className="text-2xl font-bold mt-1">{summary.uniqueRegistries}</div>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="flex items-center gap-3">
        <Checkbox
          checked={showLatestOnly}
          onChange={setShowLatestOnly}
          wrapperClassName="text-xs"
        >
          <span className="flex items-center gap-1">
            <AlertTriangle className="h-3 w-3 text-status-warning" />
            {t("images.latestOnly")}
          </span>
        </Checkbox>
      </div>

      {/* Table */}
      {images.length === 0 && !isLoading && ns && ns !== "all" && !showLatestOnly ? (
        <NamespaceEmptyState title={t("images.noneInNamespace", { namespace: ns })} body={t("images.noneInNamespaceBody")} />
      ) : images.length === 0 && !isLoading ? (
        <EmptyState
          icon={<Box className="w-6 h-6 text-content-tertiary" />}
          title={t("images.noImagesFound")}
          description={t("images.tryBroadeningYourSearch")}
          compact
        />
      ) : (
        <DataTable<ImageInfo>
          columns={imgColumns}
          data={images}
          filterKey={String(showLatestOnly)}
          rowKey={(img) => img.image}
          emptyMessage={t("images.noImagesMatchThe")}
          filterPlaceholder={t("search.images")}
          filter={filter}
          onFilterChange={setFilter}
        />
      )}
    </div>
  );
}

export default ImagesPageBase;
