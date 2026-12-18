// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";

import { useReadOnly, useWhoAmI } from "@/hooks/security/usePermissions";
import { apiClient, ApiError, P } from "@/lib/api";
import { routeTimeoutMs } from "@/lib/route-timeouts";
import type { APIEnvelope } from "@/types/kubernetes";

// Types

/** A single chart returned by `helm search repo`. */
export interface HelmChartResult {
  name: string;
  version: string;
  app_version: string;
  description: string;
}

/** A chart repository the server has configured. */
export interface HelmRepo {
  name: string;
  url: string;
}

/** Body for POST /api/v1/helm/repos (add a repo). */
interface AddRepoRequest {
  name: string;
  url: string;
}

// Hooks

/**
 * The server's chart repositories, including any added with helm repo add.
 * With a chart name, only the repositories that have that chart.
 */
export function useHelmRepos(chart?: string, opts?: { enabled?: boolean }) {
  return useQuery<HelmRepo[], Error>({
    queryKey: ["helm-repos", chart ?? ""],
    queryFn: async ({ signal }) => {
      const qs = chart ? `?chart=${encodeURIComponent(chart)}` : "";
      const res = await apiClient.get<APIEnvelope<HelmRepo[]>>(`/api/v1/helm/repos${qs}`, { signal });
      return res?.data ?? [];
    },
    enabled: opts?.enabled ?? true,
    staleTime: 60_000,
  });
}

/**
 * Search charts within a named Helm repository.
 *
 * @param repoName - The local repo name (e.g. "bitnami").
 * @param keyword  - Optional search term to filter charts.
 */
export function useHelmChartSearch(repoName: string, keyword?: string) {
  const params = new URLSearchParams();
  if (keyword) params.set("keyword", keyword);
  const qs = params.toString();

  return useQuery<HelmChartResult[], Error>({
    queryKey: ["helm-chart-search", repoName, keyword ?? ""],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<HelmChartResult[]>>(
        `/api/v1/helm/repos/${encodeURIComponent(repoName)}/charts${qs ? `?${qs}` : ""}`,
        { signal, timeoutMs: routeTimeoutMs("GET /api/v1/helm/repos/{name}/charts") },
      );
      return res?.data ?? [];
    },
    enabled: !!repoName,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

async function searchRepo(repoName: string, keyword: string, signal: AbortSignal): Promise<HelmChartResult[]> {
  const qs = keyword ? `?${new URLSearchParams({ keyword })}` : "";
  const res = await apiClient.get<APIEnvelope<HelmChartResult[]>>(`/api/v1/helm/repos/${encodeURIComponent(repoName)}/charts${qs}`, { signal, timeoutMs: routeTimeoutMs("GET /api/v1/helm/repos/{name}/charts") });
  return res?.data ?? [];
}

/** A chart found by searching every repository, with the repository it is in. */
export interface RepoChart extends HelmChartResult {
  repo: string;
}

export interface AllReposSearch {
  /** By name, the repositories' answers together. */
  charts: RepoChart[];
  /** No repository has answered yet. */
  isLoading: boolean;
  /** Repositories the server has no cached index for (never fetched), so they weren't searched. */
  unindexed: string[];
  /** Repositories whose search failed for another reason. */
  failed: string[];
}

/**
 * Searches every configured repository's cached index at once, one request
 * each and in the same cache entries a single repository's search uses.
 * A repository whose index the server hasn't fetched answers 404; it is
 * named in unindexed rather than failing the whole search.
 */
export function useAllReposChartSearch(repos: readonly string[], keyword: string, enabled = true): AllReposSearch {
  const combine = useCallback((results: UseQueryResult<HelmChartResult[], Error>[]): AllReposSearch => {
    const charts: RepoChart[] = [];
    const unindexed: string[] = [];
    const failed: string[] = [];
    results.forEach((r, i) => {
      const repo = repos[i]!;
      if (r.data) for (const c of r.data) charts.push({ ...c, repo });
      else if (r.error instanceof ApiError && r.error.status === 404) unindexed.push(repo);
      else if (r.error) failed.push(repo);
    });
    const short = (c: RepoChart) => c.name.split("/").pop() ?? c.name;
    charts.sort((a, b) => short(a).localeCompare(short(b)) || a.repo.localeCompare(b.repo));
    return { charts, isLoading: enabled && results.length > 0 && results.every((r) => r.isPending), unindexed, failed };
  }, [repos, enabled]);
  return useQueries({
    queries: repos.map((repo) => ({
      queryKey: ["helm-chart-search", repo, keyword],
      queryFn: ({ signal }: { signal: AbortSignal }) => searchRepo(repo, keyword, signal),
      enabled,
      staleTime: 60_000,
      retry: false,
    })),
    combine,
  });
}

/**
 * Mutation: add a new Helm chart repository. A name another repository
 * has answers 409 repo_name_taken (isRepoNameTaken).
 * Invalidates chart-search queries on success.
 */
export function useAddHelmRepo() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, AddRepoRequest>({
    // Its callers say what failed while they're on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: (body) => apiClient.post<unknown>("/api/v1/helm/repos", body, { timeoutMs: routeTimeoutMs("POST /api/v1/helm/repos") }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["helm-chart-search"] });
      void qc.invalidateQueries({ queryKey: ["helm-repos"] });
    },
  });
}

/**
 * Removes a chart repository, as helm repo remove does: from Helm's
 * repositories file, with its cached index. Like adding one, for admins.
 */
export function useRemoveHelmRepo() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (name) => apiClient.delete<unknown>(`/api/v1/helm/repos/${P(name)}`),
    onSuccess: () => {
      for (const key of ["helm-repos", "helm-chart-search", "helm-chart-latest", "helm-chart-versions"]) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
  });
}

/** Whether an add was refused because another repository has the name. */
export function isRepoNameTaken(e: unknown): boolean {
  return e instanceof ApiError && e.status === 409 && e.errorCode === "repo_name_taken";
}

/**
 * Whether the user may add chart repositories and update their indexes.
 * They are the server's, read by every user's catalog and Update
 * available, so with sign-in only admins may; never in read-only mode.
 */
export function useCanEditHelmRepos(): boolean {
  const readOnly = useReadOnly();
  // The demo's user is an admin (useWhoAmI).
  const admin = useWhoAmI().data?.isAdmin !== false;
  return admin && !readOnly;
}
