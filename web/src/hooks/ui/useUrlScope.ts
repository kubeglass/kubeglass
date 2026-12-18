// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Keeps the cluster and namespace in the address (?ctx=, ?ns=), so a link
 * opens the same view for whoever follows it, and back and forward restore
 * them. When the address changes, it wins; when you pick a cluster or
 * namespace, the address follows.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useHref, useLocation, useNavigate } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { useContexts } from "@/hooks/kube-query";
import { t } from "@/i18n";
import { switchContext } from "@/lib/context";
import { isNamespaceChoice } from "@/lib/namespace-name";
import { useAppStore } from "@/stores/appStore";

/** The address's search with ctx and ns set to the current scope. */
export function scopedSearch(search: string, scope: { ctx?: string; ns?: string; multipleClusters: boolean; detailPage: boolean }): string {
  const q = new URLSearchParams(search);
  // Detail pages have the namespace in their path. "all" is written too: an
  // address without ns opens the namespace its reader last used.
  if (!scope.detailPage && scope.ns) q.set("ns", scope.ns);
  else q.delete("ns");
  // With one cluster there is nothing to choose.
  if (scope.multipleClusters && scope.ctx) q.set("ctx", scope.ctx);
  else q.delete("ctx");
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** An address's ns= when it names a namespace (or all), for switchContext to open the cluster on. */
function namespaceOf(ns: string | null): string | undefined {
  return ns && isNamespaceChoice(ns) ? ns : undefined;
}

/** Pages with the namespace in their path: objects (/resources/kind/ns/name) and applications (/apps/ns/name). */
export function namespaceInPath(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  return parts.length >= 4 || (parts[0] === "apps" && parts.length === 3);
}

/**
 * True when the browser's address is already past this location, whose
 * path in the address bar (with the router's basename) is href. Only for
 * the browser router, which keeps its index in history.state; memory
 * routers (tests) don't use the address bar. A trailing slash doesn't
 * count: the Overview under /kubeglass is at /kubeglass/, and its href is
 * /kubeglass.
 */
function browserMovedOn(href: string, search: string): boolean {
  const state = window.history.state as { idx?: unknown } | null;
  if (typeof state?.idx !== "number") return false;
  const bare = (path: string) => path.replace(/\/+$/, "");
  return bare(window.location.pathname) !== bare(href) || window.location.search !== search;
}

export function useUrlScope(): void {
  const location = useLocation();
  // The page's path in the address bar: under the base path (/kubeglass).
  const href = useHref({ pathname: location.pathname });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const ns = useAppStore((s) => s.currentNamespace);
  const setNs = useAppStore((s) => s.setCurrentNamespace);
  const ctx = useAppStore((s) => s.currentContext);
  const { data: contexts, isPlaceholderData } = useContexts();
  const names = useMemo(() => (contexts ?? []).map((c) => c.name), [contexts]);
  // Right after a switch the list is the one from before it, which still names the old cluster as current.
  const serverCtx = isPlaceholderData ? undefined : contexts?.find((c) => c.isCurrent)?.name;

  // The search last applied from the address; a different one is a new link.
  const seen = useRef<string | null>(null);
  // A cluster switch the address asked for, and the namespace to apply after
  // it (switching restores that cluster's own last namespace).
  const pending = useRef<{ ctx: string; ns: string | null } | null>(null);
  // The cluster a link opened the app with. Until the cluster list is in,
  // the page says it is switching to it, rather than showing the cluster
  // the browser remembers and then switching.
  const opened = useRef<string | null>(null);
  const firstSearch = useRef(location.search);
  // The address's namespace, before the page renders: its first lists are
  // for it. It stays when the cluster it is for is shown (setCurrentContext)
  // rather than that cluster's own. Set in an effect, it came after the
  // page's queries had been made for the namespace the browser remembered,
  // and every namespace's pods were listed first.
  useState(() => {
    const first = new URLSearchParams(location.search);
    const linkedNs = first.get("ns");
    if (linkedNs && isNamespaceChoice(linkedNs)) useAppStore.getState().openAddressNamespace(first.get("ctx"), linkedNs);
  });
  // Before the page asks for anything: its reads go to the address's
  // cluster (lib/cluster-marks: switchingTo).
  useLayoutEffect(() => {
    const linked = new URLSearchParams(firstSearch.current).get("ctx");
    if (linked) {
      opened.current = linked;
      useAppStore.getState().setContextSwitching(true, linked);
    }
  }, []);

  useEffect(() => {
    const linked = opened.current;
    if (linked && names.length > 0) {
      opened.current = null;
      const store = useAppStore.getState();
      if (names.includes(linked)) {
        if (linked === serverCtx) {
          // Already the server's cluster: show it. Showing another one runs
          // this again, which applies the address's namespace; when it is
          // shown already, nothing would, so that happens below.
          store.setContextSwitching(false);
          if (ctx !== linked) {
            store.setCurrentContext(linked);
            return;
          }
        } else {
          seen.current = location.search;
          const want = new URLSearchParams(location.search).get("ns");
          pending.current = { ctx: linked, ns: want };
          // Still switching since the first layout effect: whatever the page
          // read went to the link's cluster.
          const opens = store.isSwitchingContext && store.switchingContextName === linked;
          void switchContext(linked, queryClient, { namespace: namespaceOf(want), opened: opens }).then((ok) => {
            if (!ok) pending.current = null;
          });
          return;
        }
      } else {
        // Not a cluster here: the code below says so. What the page read
        // meanwhile went to that name (lib/cluster-marks: switchingTo), so
        // it reads again from the cluster it shows.
        store.setContextSwitching(false);
        void queryClient.invalidateQueries();
      }
    }

    if (pending.current) {
      if (ctx !== pending.current.ctx) return; // still switching
      const want = pending.current.ns;
      pending.current = null;
      if (want && want !== ns) {
        if (isNamespaceChoice(want)) {
          setNs(want);
          return;
        }
        kubeToast.error(t("urlScope.badNamespace", { name: want }));
      }
    }

    // Until the cluster list is in and the UI shows the server's cluster,
    // a namespace set now would be replaced by that cluster's saved one.
    if (names.length === 0 || (serverCtx && ctx !== serverCtx)) return;

    const q = new URLSearchParams(location.search);
    if (seen.current !== location.search) {
      const urlCtx = q.get("ctx");
      if (urlCtx && urlCtx !== ctx) {
        if (names.includes(urlCtx)) {
          seen.current = location.search;
          pending.current = { ctx: urlCtx, ns: q.get("ns") };
          void switchContext(urlCtx, queryClient, { namespace: namespaceOf(q.get("ns")) }).then((ok) => {
            if (!ok) pending.current = null;
          });
          return;
        }
        kubeToast.error(t("urlScope.unknownCluster", { name: urlCtx }));
      }
      seen.current = location.search;
      const urlNs = q.get("ns");
      // One that isn't a namespace's name ("/web", "app=web") would make every request fail: the address gets the current one.
      if (urlNs && urlNs !== ns && !isNamespaceChoice(urlNs)) {
        kubeToast.error(t("urlScope.badNamespace", { name: urlNs }));
      } else if (urlNs && (urlNs !== ns || useAppStore.getState().addressNamespace)) {
        // Shown since the app opened, it is now this cluster's too.
        setNs(urlNs);
        return;
      }
    }

    const next = scopedSearch(location.search, {
      ctx,
      ns,
      multipleClusters: names.length > 1,
      detailPage: namespaceInPath(location.pathname),
    });
    if (next === location.search) return;
    // React Router renders navigations as transitions, so a redirect made
    // in this same render (an old address, say) can reach the browser
    // before it reaches this location. Write on the next tick, and only if
    // the browser's address is still the one this run saw; otherwise this
    // runs again with the newer location.
    const timer = setTimeout(() => {
      if (browserMovedOn(href, location.search)) return;
      seen.current = next;
      void navigate({ pathname: location.pathname, search: next, hash: location.hash }, { replace: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [location.pathname, location.search, location.hash, href, ns, ctx, names, serverCtx, setNs, navigate, queryClient]);
}
