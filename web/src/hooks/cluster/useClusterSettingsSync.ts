// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where a user's cluster settings live (lib/cluster-settings.ts). In local
 * mode the app store keeps them in this browser, and the server a copy of
 * the namespaces the user works in, for its change recorder. When several
 * people sign in to one KubeGlass the server keeps each user's, and this
 * keeps the store and the server the same: the server's replace the
 * browser's when they arrive, and every change made here is sent back.
 */
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { retryUpTo } from "@/hooks/kube-query/polling";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { fromOtherTab } from "@/lib/app-storage";
import { baseScoped } from "@/lib/base-path";
import { changedClusters, fromServer, hasLocalSettings, type LocalClusterSettings, type MyClusterSettings, sameNamespaces, toServer, workNamespaces } from "@/lib/cluster-settings";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope } from "@/types/core";

export const MY_CLUSTERS_KEY = ["me", "clusters"] as const;

const IN_BROWSER: MyClusterSettings = { storage: "browser", clusters: {} };

/** Whose settings the store holds, so one user's never go up as another's. */
const OWNER_KEY = "kubeglass-cluster-settings-user";

/** The user's cluster settings as the server keeps them, or that the browser does. */
export function useMyClusterSettings() {
  const demo = useAppStore((s) => s.demoActive);
  return useQuery<MyClusterSettings>({
    queryKey: MY_CLUSTERS_KEY,
    queryFn: async ({ signal }) => (await apiClient.get<APIEnvelope<MyClusterSettings>>("/api/v1/me/clusters", { signal }))?.data ?? IN_BROWSER,
    enabled: !demo,
    staleTime: 30_000,
    retry: retryUpTo(1),
    // Served by KubeGlass itself, so it loads while a cluster is unreachable.
    networkMode: "always",
  });
}

// Saves in flight. While there are any, what the server sends may be older
// than what the store has, so it waits.
let saving = 0;
// Set while the store takes the server's settings, so they aren't sent back.
let applying = false;

function storeSettings(): LocalClusterSettings {
  const s = useAppStore.getState();
  return { marks: s.clusterMarks ?? {}, allowed: s.allowedNamespacesByContext ?? {} };
}

function apply(next: LocalClusterSettings) {
  applying = true;
  try {
    useAppStore.setState({ clusterMarks: next.marks, allowedNamespacesByContext: next.allowed });
  } finally {
    applying = false;
  }
}

function owner(): string | null {
  try {
    return localStorage.getItem(baseScoped(OWNER_KEY));
  } catch {
    return null;
  }
}

function setOwner(user: string) {
  try {
    localStorage.setItem(baseScoped(OWNER_KEY), user);
  } catch {
    // Without storage the server's settings are applied every time, which is right too.
  }
}

/** Sends the clusters' settings to the server; on failure the store goes back to the server's. */
export async function saveClusterSettings(queryClient: QueryClient, clusters: readonly string[], from: LocalClusterSettings): Promise<void> {
  saving += 1;
  try {
    await Promise.all(clusters.map((c) => apiClient.put(`/api/v1/me/clusters/${P(c)}`, toServer(from.marks[c], from.allowed[c]))));
  } catch (err) {
    kubeToast.apiError(t("clusterSettings.saveFailed"), err);
    const server = queryClient.getQueryData<MyClusterSettings>(MY_CLUSTERS_KEY);
    if (server?.storage === "server") apply(fromServer(server.clusters));
  } finally {
    saving -= 1;
    if (saving === 0) void queryClient.invalidateQueries({ queryKey: MY_CLUSTERS_KEY });
  }
}

/**
 * What the store does with the server's settings: take them, or, when the
 * store's are from before this user's settings were kept on the server and
 * the server has none, send the store's up so nothing set before is lost.
 */
export function reconcile(server: MyClusterSettings, here: LocalClusterSettings, previousOwner: string | null): { apply?: LocalClusterSettings; upload?: string[] } {
  const theirs = fromServer(server.clusters);
  if (previousOwner === null && !hasLocalSettings(theirs) && hasLocalSettings(here)) {
    return { upload: changedClusters(theirs, here) };
  }
  return changedClusters(here, theirs).length > 0 ? { apply: theirs } : {};
}

// The namespaces worked in, by cluster, as the server has them as far as
// this tab knows, those to send next, and the clusters with a PUT in flight.
// One PUT per cluster at a time, so they arrive in the order they were made.
const namespacesThere = new Map<string, readonly string[]>();
const namespacesNext = new Map<string, readonly string[]>();
const namespacesSending = new Set<string>();

/** Sends the namespaces worked in for cluster, after the one in flight if there is one, unless the server has them. */
export function sendNamespaces(cluster: string, namespaces: readonly string[]): Promise<void> {
  namespacesNext.set(cluster, namespaces);
  return namespacesSending.has(cluster) ? Promise.resolve() : flushNamespaces(cluster);
}

async function flushNamespaces(cluster: string): Promise<void> {
  namespacesSending.add(cluster);
  try {
    for (let next = namespacesNext.get(cluster); next; next = namespacesNext.get(cluster)) {
      namespacesNext.delete(cluster);
      if (sameNamespaces(namespacesThere.get(cluster) ?? [], next)) continue;
      try {
        await apiClient.put(`/api/v1/me/clusters/${P(cluster)}/namespaces`, { namespaces: next });
        namespacesThere.set(cluster, next);
      } catch {
        // The recorder goes on with what it has; the next change, or the
        // next start, sends them again.
      }
    }
  } finally {
    namespacesSending.delete(cluster);
  }
}

/** Sends the clusters whose namespaces differ between before and after. */
function sendChangedNamespaces(before: Record<string, string[]>, after: Record<string, string[]>) {
  for (const cluster of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!sameNamespaces(before[cluster] ?? [], after[cluster] ?? [])) void sendNamespaces(cluster, after[cluster] ?? []);
  }
}

export function useClusterSettingsSync(): void {
  const queryClient = useQueryClient();
  const { data } = useMyClusterSettings();
  const demo = useAppStore((s) => s.demoActive);
  const user = data?.storage === "server" ? data.user ?? "" : null;
  // Set in local mode, by a server that takes the namespaces worked in.
  const namespacesOnServer = !demo && data?.storage === "browser" ? data.namespaces : undefined;
  const namespacesStarted = useRef(false);

  useEffect(() => {
    if (!data || data.storage !== "server" || saving > 0) return;
    const user = data.user ?? "";
    const here = storeSettings();
    const plan = reconcile(data, here, owner());
    setOwner(user);
    if (plan.upload) void saveClusterSettings(queryClient, plan.upload, here);
    else if (plan.apply) apply(plan.apply);
  }, [data, queryClient]);

  // Every change made here goes to the server.
  useEffect(() => {
    if (user === null) return undefined;
    return useAppStore.subscribe((state, prev) => {
      // Another tab's change: that tab sends it.
      if (applying || fromOtherTab() || (state.clusterMarks === prev.clusterMarks && state.allowedNamespacesByContext === prev.allowedNamespacesByContext)) return;
      const next = { marks: state.clusterMarks ?? {}, allowed: state.allowedNamespacesByContext ?? {} };
      const changed = changedClusters({ marks: prev.clusterMarks ?? {}, allowed: prev.allowedNamespacesByContext ?? {} }, next);
      if (changed.length > 0) void saveClusterSettings(queryClient, changed, next);
    });
  }, [user, queryClient]);

  // In local mode the server's copy of the namespaces worked in follows the
  // store: what differs when the server's first arrives, and every change
  // made here after. With two tabs the last to change them wins; a tab that
  // reads the server's copy again doesn't send its own over it.
  useEffect(() => {
    if (!namespacesOnServer) return undefined;
    namespacesThere.clear();
    for (const [cluster, namespaces] of Object.entries(namespacesOnServer)) namespacesThere.set(cluster, namespaces);
    if (!namespacesStarted.current) {
      namespacesStarted.current = true;
      sendChangedNamespaces(namespacesOnServer, workNamespaces(useAppStore.getState()));
    }
    return useAppStore.subscribe((state, prev) => {
      if (state.demoActive || (state.clusterMarks === prev.clusterMarks && state.allowedNamespacesByContext === prev.allowedNamespacesByContext && state.recentNamespaces === prev.recentNamespaces)) return;
      const before = workNamespaces(prev);
      const after = workNamespaces(state);
      if (fromOtherTab()) {
        // Another tab's change, which that tab sends: the server has these then.
        for (const cluster of new Set([...Object.keys(before), ...Object.keys(after)])) namespacesThere.set(cluster, after[cluster] ?? []);
        return;
      }
      sendChangedNamespaces(before, after);
    });
  }, [namespacesOnServer]);
}
