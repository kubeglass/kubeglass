// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { defaultShouldDehydrateQuery, dehydrate, type DehydratedState, hydrate, notifyManager, type Query, type QueryClient } from "@tanstack/react-query";

import { kubeToast } from "@/components/notifications/Toast";
import type { HealthStatus } from "@/hooks/cluster/useHealthCheck";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { confirmLeave, leaveLosses } from "@/lib/leave-guard";
import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";
import type { KubeContext } from "@/types/cluster";

/** Clusters whose cached data is kept after switching away, most recent last. */
const MAX_KEPT_CONTEXTS = 5;
const keptCaches = new Map<string, DehydratedState>();

/** How a switch goes. */
export interface SwitchOptions {
  /** The namespace to open the cluster on, a link's, rather than the one it opens in. */
  namespace?: string;
  /**
   * The switch began before the page asked for anything (a link's, as the
   * app opens: hooks/ui/useUrlScope): every read went to the cluster
   * switched to (lib/cluster-marks: switchingTo), so none is made again
   * and none is kept for the cluster the browser remembered.
   */
  opened?: boolean;
}

/**
 * Switch the active Kubernetes context.
 *
 * Calls the backend API to change the server-side context and updates the
 * store. The old cluster's cached data is put aside and the new cluster's is
 * restored if it was used recently, so switching back shows data at once
 * while it refreshes. An open object's page closes on the switch, so its
 * unsaved work (lib/leave-guard) is asked about first.
 *
 * @param contextName - The Kubernetes context name to switch to.
 * @param queryClient - The React Query `QueryClient` instance.
 * @param opts - The namespace to open it on, and whether the page has read anything before the switch.
 * @returns `true` if the switch succeeded, `false` otherwise or when the
 * user kept their unsaved work.
 */
export async function switchContext(
  contextName: string,
  queryClient: QueryClient,
  opts: SwitchOptions = {},
): Promise<boolean> {
  if (leaveLosses().length > 0 && !(await confirmLeave())) return false;
  const store = useAppStore.getState();
  const previous = store.currentContext;
  // What is kept for the cluster being left is the cache as the switch
  // starts: a read made while the server moves the session goes to the new
  // cluster (lib/cluster-marks: switchingTo), and its answer lands under
  // the old cluster's keys.
  // Not while Act As is on: the switch ends it, and coming back would show
  // what the identity it took could see as your own until it refreshed.
  // Secret values a page asked for (meta.secretValues) are for that page.
  // Its health check only while it answered: one from when it was down, or
  // checking again after a failure, would say so on the way back until the
  // next check answered, and none at all reads as connecting, which covers
  // the kept page.
  const answered = (q: Query) => q.queryKey[0] !== "healthz" || ((q.state.data as HealthStatus | undefined)?.healthy === true && !(q.state.data as HealthStatus).rechecking);
  const leaving = store.impersonation || opts.opened ? undefined : dehydrate(queryClient, {
    shouldDehydrateQuery: (q) => defaultShouldDehydrateQuery(q) && !q.meta?.secretValues && answered(q),
  });
  // What is being read now was asked of the cluster left; what starts
  // reading from here on goes to the one switched to.
  const readingBefore = new Set(queryClient.getQueryCache().findAll({ fetchStatus: "fetching" }));
  store.setContextSwitching(true, contextName);
  try {
    await apiClient.put(`/api/v1/contexts/${encodeURIComponent(contextName)}/switch`);
    keptCaches.delete(previous);
    if (leaving) keptCaches.set(previous, leaving);
    while (keptCaches.size > MAX_KEPT_CONTEXTS) keptCaches.delete(keptCaches.keys().next().value!);
    if (opts.opened) {
      // The cluster list was read before the session moved, and names the
      // one it was on as current: following it would switch back.
      await queryClient.cancelQueries({ queryKey: ["contexts"], exact: true });
      queryClient.setQueryData<KubeContext[]>(["contexts"], (list) => list?.map((c) => ({ ...c, isCurrent: c.name === contextName })));
    } else {
      // Reset rather than remove: an open page's queries keep their place,
      // so their "previous data" while loading is nothing, not the last
      // cluster's (a removed query is replaced by a new one, and the page
      // would show the old one's data as a placeholder: its problems, dots
      // and counts). Nothing is read yet: the kept data goes in first, and
      // the pages read once they show the new cluster and its namespace.
      // A read the page began during the switch (it opens again as the
      // switch starts) is for the new cluster: it goes on, with nothing of
      // the last cluster's shown meanwhile.
      notifyManager.batch(() => {
        for (const query of queryClient.getQueryCache().getAll()) {
          if (query.state.fetchStatus === "fetching" && !readingBefore.has(query)) {
            query.setState({ ...query.resetState, fetchStatus: "fetching", fetchMeta: query.state.fetchMeta });
          } else {
            query.reset();
          }
        }
      });
      const kept = keptCaches.get(contextName);
      if (kept) {
        hydrate(queryClient, kept);
        // What no page shows now is read when one does.
        void queryClient.invalidateQueries({ refetchType: "none" });
      }
    }
    store.setCurrentContext(contextName, opts.namespace);
    store.resetForContextSwitch();
    // The server just put the session on it.
    store.setContextConfirmed(true);
    // The cluster switcher lists these after the pinned ones.
    const fleet = useFleetStore.getState();
    if (previous) fleet.addRecentCluster(previous);
    fleet.addRecentCluster(contextName);
    // The server just answered, so don't pause queries for a health check.
    store.setBackendHealthy(true);
    if (!opts.opened) readOnceShown(queryClient);
    return true;
  } catch (error) {
    store.setContextSwitching(false);
    kubeToast.apiError(t("context.failedToSwitchContext"), error);
    return false;
  }
}

/**
 * Reads what the open pages show, once, after they have rendered the
 * cluster switched to and its namespace. A query the switch reset keeps
 * its key and doesn't read by itself; one whose key changed with the
 * namespace, or that the switch's end enabled, is reading already and
 * isn't asked again. Read before that, a query of the namespace left was
 * read for nothing, and kept data was read twice.
 */
function readOnceShown(queryClient: QueryClient): void {
  setTimeout(() => void queryClient.refetchQueries({ type: "active" }, { cancelRefetch: false }), 0);
}
