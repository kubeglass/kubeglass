// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Moving a tab to the cluster its session is on, when the server refused a
 * request or a socket because the tab shows another (lib/api, lib/ws-url):
 * the cluster was switched in a copy of the tab, KubeGlass restarted, or the
 * cluster the tab showed left the kubeconfig and the server moved the
 * session to the default one (internal/api ClientsMiddleware).
 */
import type { QueryClient } from "@tanstack/react-query";

import { kubeToast } from "@/components/notifications/Toast";
import { fetchContexts } from "@/hooks/kube-query";
import { t } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

/**
 * Shows cluster, the session's, in this tab and says why the tab moved.
 * Shown first, so the refetches name the session's cluster; queries are
 * reset, not removed, so nothing shows the other cluster's data while this
 * one's loads (lib/context.ts).
 */
export async function followSessionCluster(queryClient: QueryClient, cluster: string): Promise<void> {
  const store = useAppStore.getState();
  if (!cluster || cluster === store.currentContext || store.isSwitchingContext) return;
  const shown = store.currentContext;
  store.setCurrentContext(cluster);
  void queryClient.resetQueries();
  store.resetForContextSwitch();
  kubeToast.warning(await whyMoved(queryClient, shown, cluster));
}

/** Why the tab moved from shown to cluster: shown left the kubeconfig, or the usual reasons. */
async function whyMoved(queryClient: QueryClient, shown: string, cluster: string): Promise<string> {
  if (shown) {
    try {
      const contexts = await queryClient.query({ queryKey: ["contexts"], queryFn: fetchContexts, staleTime: 0, retry: false });
      if (!contexts.some((c) => c.name === shown)) return t("app.contextRemoved", { removed: shown, cluster });
    } catch {
      // The list didn't load: the usual reasons, then.
    }
  }
  return t("app.sessionMoved", { cluster });
}
