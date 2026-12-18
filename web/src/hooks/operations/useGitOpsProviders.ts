// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** GitOps provider discovery hooks (ArgoCD / Flux). */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { kubeRetry, refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient, ApiError } from "@/lib/api";
import type {
  GitOpsAppEvent,
  GitOpsApplication,
  GitOpsList,
  GitOpsListFailure,
  GitOpsManagedCluster,
  GitOpsProviderInfo,
  GitOpsResourceNode,
  GitOpsResourceOwnerRef,
  GitOpsSource,
  GitOpsSyncHistoryEntry,
  GitOpsSyncOptions,
  GitOpsSyncResult,
  GitOpsTopologyNode,
} from "@/types/gitops-providers";

// Query keys

const gitopsProviderKeys = {
  all: ["gitops-providers"] as const,
  providers: () => [...gitopsProviderKeys.all, "list"] as const,
  apps: () => [...gitopsProviderKeys.all, "apps"] as const,
  app: (ns: string, name: string) => [...gitopsProviderKeys.all, "app", ns, name] as const,
  tree: (ns: string, name: string) => [...gitopsProviderKeys.all, "tree", ns, name] as const,
  events: (ns: string, name: string) => [...gitopsProviderKeys.all, "events", ns, name] as const,
  sources: () => [...gitopsProviderKeys.all, "sources"] as const,
  ownership: () => [...gitopsProviderKeys.all, "ownership"] as const,
  clusters: () => [...gitopsProviderKeys.all, "clusters"] as const,
  topology: () => [...gitopsProviderKeys.all, "topology"] as const,
  history: (ns: string, name: string) => [...gitopsProviderKeys.all, "history", ns, name] as const,
  details: (ns: string, name: string) => [...gitopsProviderKeys.all, "details", ns, name] as const,
  manifests: (ns: string, name: string) => [...gitopsProviderKeys.all, "manifests", ns, name] as const,
};

/**
 * An application the per-application routes act on. A Flux Kustomization
 * and HelmRelease often share a namespace and name, so kind (its rawKind)
 * says which, and instance which Argo CD or Flux installation.
 */
export interface GitOpsAppRef {
  readonly namespace: string;
  readonly name: string;
  readonly instance?: string;
  readonly kind?: string;
}

/** The query parameters that pick app: its instance and kind. */
function appParams(app: GitOpsAppRef): Record<string, string> {
  const params: Record<string, string> = {};
  if (app.instance) params.instance = app.instance;
  if (app.kind) params.kind = app.kind;
  return params;
}

/** A per-application query's key: key, which names it, then app's instance and kind. */
const appKey = (key: readonly unknown[], app: GitOpsAppRef) => [...key, app.instance ?? "", app.kind ?? ""] as const;

const appPath = (app: GitOpsAppRef, route: string) =>
  `/api/v1/gitops/providers/apps/${encodeURIComponent(app.namespace)}/${encodeURIComponent(app.name)}/${route}`;

// Response wrappers (match Go writeJSON shape)

interface DataResponse<T> {
  data: T;
}

interface ListResponse<T> extends DataResponse<T> {
  total?: number;
}

/**
 * GET of one of the lists that read every installation (applications,
 * sources, clusters, topology). The server answers what it listed and the
 * installations it couldn't list in failed; when none listed, the route
 * fails with failed in its body (failedIn).
 */
async function getList<T>(path: string, signal: AbortSignal): Promise<GitOpsList<T>> {
  const res = await apiClient.get<ListResponse<T[]> & { failed?: GitOpsListFailure[] }>(path, { signal });
  return { items: res?.data ?? [], failed: res?.failed ?? [] };
}

/** The installations a failed list request names: every one failed, so nothing was listed. */
export function failedIn(error: unknown): readonly GitOpsListFailure[] {
  const failed = error instanceof ApiError ? (error.body as { failed?: unknown } | null)?.failed : undefined;
  return Array.isArray(failed) ? (failed as GitOpsListFailure[]) : [];
}

// Discover installed providers

/** Discover which GitOps controllers (ArgoCD, Flux) are installed on the cluster. */
export function useGitOpsProviders(opts?: { enabled?: boolean }) {
  return useQuery<GitOpsProviderInfo[], Error>({
    queryKey: gitopsProviderKeys.providers(),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<DataResponse<GitOpsProviderInfo[]>>(
        "/api/v1/gitops/providers",
        { signal },
      );
      return res?.data ?? [];
    },
    enabled: opts?.enabled ?? true,
    staleTime: 120_000, // 2 min - matches backend cache TTL
    refetchOnWindowFocus: false,
  });
}

// Application list

/** Every Argo CD and Flux application; the page filters them. */
export function useGitOpsApplications(opts?: { enabled?: boolean }) {
  return useQuery<GitOpsList<GitOpsApplication>, Error>({
    queryKey: gitopsProviderKeys.apps(),
    queryFn: ({ signal }) => getList("/api/v1/gitops/providers/apps", signal),
    enabled: opts?.enabled ?? true,
    staleTime: 15_000,
    // A refusal (403) isn't asked again, nor on a timer while there is nothing to show.
    retry: kubeRetry,
    refetchInterval: refreshEvery(30_000),
  });
}

// Application resource tree

/** Get the live resource tree for a GitOps application. */
export function useGitOpsAppTree(app: GitOpsAppRef, opts?: { enabled?: boolean }) {
  return useQuery<GitOpsResourceNode[], Error>({
    queryKey: appKey(gitopsProviderKeys.tree(app.namespace, app.name), app),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<DataResponse<GitOpsResourceNode[]>>(appPath(app, "tree"), { signal, params: appParams(app) });
      return res?.data ?? [];
    },
    enabled: (opts?.enabled ?? true) && !!app.namespace && !!app.name,
    staleTime: 15_000,
  });
}

// Application events

/** Get recent events for a GitOps application. */
export function useGitOpsAppEvents(app: GitOpsAppRef, opts?: { enabled?: boolean }) {
  return useQuery<GitOpsAppEvent[], Error>({
    queryKey: appKey(gitopsProviderKeys.events(app.namespace, app.name), app),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<DataResponse<GitOpsAppEvent[]>>(appPath(app, "events"), { signal, params: appParams(app) });
      return res?.data ?? [];
    },
    enabled: (opts?.enabled ?? true) && !!app.namespace && !!app.name,
    staleTime: 15_000,
  });
}

// Sources

/** List all configured GitOps source repositories. */
export function useGitOpsSources(opts?: { enabled?: boolean }) {
  return useQuery<GitOpsList<GitOpsSource>, Error>({
    queryKey: gitopsProviderKeys.sources(),
    queryFn: ({ signal }) => getList("/api/v1/gitops/providers/sources", signal),
    enabled: opts?.enabled ?? true,
    staleTime: 60_000,
    retry: kubeRetry,
  });
}

// Refresh (mutation)

/** Invalidate the GitOps discovery cache and re-probe the cluster. */
export function useGitOpsRefresh() {
  const queryClient = useQueryClient();

  return useMutation<GitOpsProviderInfo[], Error>({
    // The page shows its errors; a read's failure needs no toast after the page is gone.
    meta: { handlesOwnErrors: true },
    mutationFn: async () => {
      const res = await apiClient.post<DataResponse<GitOpsProviderInfo[]>>(
        "/api/v1/gitops/providers/refresh",
      );
      return res?.data ?? [];
    },
    onSuccess: () => {
      // Invalidate all gitops-provider queries to force refetch.
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.all });
    },
  });
}

// Resource ownership index

/**
 * Builds a reverse index of managed resources -> owning GitOps app.
 * Fetched at app level so every page can look up ownership instantly
 * from React Query's cache without an extra network request.
 */
function useGitOpsOwnership(opts?: { enabled?: boolean }) {
  return useQuery<GitOpsResourceOwnerRef[], Error>({
    queryKey: gitopsProviderKeys.ownership(),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<ListResponse<GitOpsResourceOwnerRef[]>>(
        "/api/v1/gitops/providers/ownership",
        { signal },
      );
      return res?.data ?? [];
    },
    enabled: opts?.enabled ?? true,
    staleTime: 60_000,
    refetchInterval: 60_000, // refresh every 60s
    refetchOnWindowFocus: false,
  });
}

/**
 * Lookup the GitOps owner of a specific resource by kind/namespace/name.
 *
 * Returns the matching {@link GitOpsResourceOwnerRef} if the resource is
 * managed by a detected GitOps controller, or `undefined` otherwise.
 *
 * Uses the global ownership index cached by React Query - no extra fetch.
 */
export function useResourceGitOpsOwner(
  kind: string | undefined,
  namespace: string | undefined,
  name: string | undefined,
): GitOpsResourceOwnerRef | undefined {
  const { data: ownership } = useGitOpsOwnership();

  if (!ownership || !kind || !name) return undefined;

  // Normalize kind to PascalCase for comparison (e.g. "deployment" -> "Deployment")
  const normKind = kind.charAt(0).toUpperCase() + kind.slice(1).toLowerCase();
  const ns = namespace ?? "";

  return ownership.find(
    (ref) =>
      ref.kind.toLowerCase() === normKind.toLowerCase() &&
      ref.namespace === ns &&
      ref.name === name,
  );
}

// Managed clusters (multi-cluster view)

/** Destination clusters discovered from application specs. */
export function useGitOpsManagedClusters(opts?: { enabled?: boolean }) {
  return useQuery<GitOpsList<GitOpsManagedCluster>, Error>({
    queryKey: gitopsProviderKeys.clusters(),
    queryFn: ({ signal }) => getList("/api/v1/gitops/providers/clusters", signal),
    enabled: opts?.enabled ?? true,
    staleTime: 30_000,
    retry: kubeRetry,
    refetchInterval: refreshEvery(60_000),
  });
}

// Topology (hierarchy graph)

/**
 * Management hierarchy graph: controllers -> apps -> clusters. The
 * controllers are always there, with failed naming the installations
 * whose applications couldn't be listed.
 */
export function useGitOpsTopology(opts?: { enabled?: boolean }) {
  return useQuery<GitOpsList<GitOpsTopologyNode>, Error>({
    queryKey: gitopsProviderKeys.topology(),
    queryFn: ({ signal }) => getList("/api/v1/gitops/providers/topology", signal),
    enabled: opts?.enabled ?? true,
    staleTime: 30_000,
    retry: kubeRetry,
    refetchInterval: refreshEvery(60_000),
  });
}

// --- Write operations ---

/** Trigger a sync operation on a GitOps application. */
export function useGitOpsSync() {
  const queryClient = useQueryClient();

  return useMutation<GitOpsSyncResult, Error, GitOpsAppRef & { opts?: GitOpsSyncOptions }>({
    // GitOpsAppActions toasts why it failed, as for the refresh, stop and rollback below.
    meta: { handlesOwnErrors: true },
    mutationFn: async ({ opts, ...app }) => {
      const res = await apiClient.post<DataResponse<GitOpsSyncResult>>(appPath(app, "sync"), opts ?? {}, { params: appParams(app) });
      return res?.data as GitOpsSyncResult;
    },
    onSuccess: (_data, { namespace, name }) => {
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.app(namespace, name) });
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.apps() });
    },
  });
}

/** Refresh an application (re-read from source). */
export function useGitOpsRefreshApp() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, GitOpsAppRef & { hard?: boolean }>({
    meta: { handlesOwnErrors: true },
    mutationFn: async ({ hard, ...app }) => {
      const params = appParams(app);
      if (hard) params.hard = "true";
      await apiClient.post(appPath(app, "refresh"), undefined, { params });
    },
    onSuccess: (_data, { namespace, name }) => {
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.app(namespace, name) });
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.tree(namespace, name) });
    },
  });
}

/** Stop a running Argo CD sync; Argo CD marks it Terminating and stops it. */
export function useGitOpsTerminateSync() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, GitOpsAppRef>({
    meta: { handlesOwnErrors: true },
    mutationFn: async (app) => {
      await apiClient.post(appPath(app, "terminate"), undefined, { params: appParams(app) });
    },
    onSuccess: (_data, { namespace, name }) => {
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.app(namespace, name) });
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.apps() });
    },
  });
}

/** Roll an Argo CD application back to an entry of its sync history (its id), without pruning. */
export function useGitOpsRollback() {
  const queryClient = useQueryClient();

  return useMutation<GitOpsSyncResult, Error, GitOpsAppRef & { revision: number }>({
    meta: { handlesOwnErrors: true },
    mutationFn: async ({ revision, ...app }) => {
      const params = { ...appParams(app), revision: String(revision) };
      const res = await apiClient.post<DataResponse<GitOpsSyncResult>>(appPath(app, "rollback"), undefined, { params });
      return res?.data as GitOpsSyncResult;
    },
    onSuccess: (_data, { namespace, name }) => {
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.app(namespace, name) });
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.apps() });
      void queryClient.invalidateQueries({ queryKey: gitopsProviderKeys.history(namespace, name) });
    },
  });
}

// --- Extended read hooks ---

/** Get the sync history for a GitOps application. */
export function useGitOpsSyncHistory(app: GitOpsAppRef, opts?: { enabled?: boolean }) {
  return useQuery<GitOpsSyncHistoryEntry[], Error>({
    queryKey: appKey(gitopsProviderKeys.history(app.namespace, app.name), app),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<ListResponse<GitOpsSyncHistoryEntry[]>>(appPath(app, "history"), { signal, params: appParams(app) });
      return res?.data ?? [];
    },
    enabled: (opts?.enabled ?? true) && !!app.namespace && !!app.name,
    staleTime: 15_000,
  });
}

// Global preloader (runs at App level)

/**
 * Preloads GitOps data at the top of the component tree. Call it once in
 * App.tsx so provider discovery runs immediately and the ownership index is
 * in the React Query cache for every page's useResourceGitOpsOwner.
 */
export function useGitOpsGlobalState() {
  const { data: providers } = useGitOpsProviders();
  const hasProviders = (providers?.length ?? 0) > 0;

  // Only fetch ownership when providers are present.
  useGitOpsOwnership({ enabled: hasProviders });

  return { providers, hasProviders };
}
