// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A chart's versions, default values and README, and newer versions of installed charts. */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { kubeToast } from "@/components/notifications/Toast";
import { apiClient } from "@/lib/api";
import type { ChartLatest } from "@/lib/helm-repos";
import { routeTimeoutMs } from "@/lib/route-timeouts";
import type { APIEnvelope } from "@/types/kubernetes";

/** One version of a chart in its repository. */
export interface ChartVersion {
  version: string;
  appVersion?: string;
  /** RFC 3339; OCI registries don't say. */
  created?: string;
  prerelease?: boolean;
  deprecated?: boolean;
}

interface ChartValues {
  version: string;
  values: string;
  /** The file is over 1 MiB, more than an install accepts; values is empty. */
  tooLarge?: boolean;
}

interface ChartReadme {
  version: string;
  name?: string;
  readme: string;
  truncated?: boolean;
}

const chartParams = (repoURL: string, chart: string, version?: string) => {
  const q = new URLSearchParams({ repoURL, chart });
  if (version) q.set("version", version);
  return q.toString();
};

/** A chart's versions, newest first. */
export function useChartVersions(repoURL: string, chart: string, opts?: { enabled?: boolean }) {
  return useQuery<ChartVersion[], Error>({
    queryKey: ["helm-chart-versions", repoURL, chart],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ChartVersion[]>>(`/api/v1/helm/charts/versions?${chartParams(repoURL, chart)}`, { signal, timeoutMs: routeTimeoutMs("GET /api/v1/helm/charts/versions") });
      return res?.data ?? [];
    },
    enabled: (opts?.enabled ?? true) && !!repoURL && !!chart,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** A chart version's values.yaml, comments and all. */
export function useChartValues(repoURL: string, chart: string, version: string, opts?: { enabled?: boolean }) {
  return useQuery<ChartValues, Error>({
    queryKey: ["helm-chart-values", repoURL, chart, version],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ChartValues>>(`/api/v1/helm/charts/values?${chartParams(repoURL, chart, version)}`, { signal, timeoutMs: routeTimeoutMs("GET /api/v1/helm/charts/values") });
      return res?.data ?? { version, values: "" };
    },
    enabled: (opts?.enabled ?? true) && !!repoURL && !!chart && !!version,
    staleTime: Infinity,
    retry: false,
  });
}

/** A chart version's README. */
export function useChartReadme(repoURL: string, chart: string, version: string, opts?: { enabled?: boolean }) {
  return useQuery<ChartReadme, Error>({
    queryKey: ["helm-chart-readme", repoURL, chart, version],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ChartReadme>>(`/api/v1/helm/charts/readme?${chartParams(repoURL, chart, version)}`, { signal, timeoutMs: routeTimeoutMs("GET /api/v1/helm/charts/readme") });
      return res?.data ?? { version, readme: "" };
    },
    enabled: (opts?.enabled ?? true) && !!repoURL && !!chart && !!version,
    staleTime: Infinity,
    retry: false,
  });
}

/**
 * The newest versions of these charts ("podinfo@6.7.0") in each configured
 * repository, from the indexes helm repo update last fetched.
 */
export function useChartUpdates(refs: readonly string[], opts?: { enabled?: boolean }) {
  return useQuery<ChartLatest[], Error>({
    queryKey: ["helm-chart-latest", ...refs],
    queryFn: async ({ signal }) => {
      const q = new URLSearchParams(refs.map((r) => ["chart", r]));
      const res = await apiClient.get<APIEnvelope<ChartLatest[]>>(`/api/v1/helm/charts/latest?${q}`, { signal, timeoutMs: routeTimeoutMs("GET /api/v1/helm/charts/latest") });
      return res?.data ?? [];
    },
    enabled: (opts?.enabled ?? true) && refs.length > 0,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/** One repository's refresh. */
export interface RepoUpdate {
  name: string;
  updated?: string;
  error?: string;
}

/**
 * Refreshes the configured repositories' indexes, as helm repo update
 * does: all, or the one named. A repository whose index couldn't be
 * downloaded is in the answer, not a failed request, and this says so
 * itself, also once its page has gone; its callers say only that every
 * one was updated.
 */
export function useUpdateHelmRepos() {
  const qc = useQueryClient();
  return useMutation<RepoUpdate[], Error, { name?: string } | void>({
    // Its callers say what failed while they're on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: async (only) => {
      const qs = only?.name ? `?${new URLSearchParams({ name: only.name })}` : "";
      const res = await apiClient.post<APIEnvelope<RepoUpdate[]>>(`/api/v1/helm/repos/update${qs}`, undefined, { timeoutMs: routeTimeoutMs("POST /api/v1/helm/repos/update") });
      return res?.data ?? [];
    },
    onSuccess: (res) => {
      for (const key of ["helm-chart-latest", "helm-chart-versions", "helm-chart-search"]) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
      const failed = res.filter((r) => r.error);
      if (failed.length > 0) kubeToast.error(failed.map((f) => f.error).join("\n"));
    },
  });
}
