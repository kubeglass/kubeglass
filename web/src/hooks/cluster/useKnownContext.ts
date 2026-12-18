// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useState } from "react";

import { useContexts } from "@/hooks/kube-query/resource-hooks";
import { useAppStore } from "@/stores/appStore";

/**
 * The cluster the UI is on, once the server's list of clusters says which.
 * Until then it is undefined, so nothing shows a cluster name the browser
 * merely remembers (or the store's placeholder) as if it were current.
 */
export function useKnownContext(): string | undefined {
  const current = useAppStore((s) => s.currentContext);
  // On the way to another cluster (a link with ?ctx=, the cluster switcher), the one we leave isn't it.
  const switchingTo = useAppStore((s) => (s.isSwitchingContext ? s.switchingContextName : ""));
  const { data, errorUpdatedAt, isPlaceholderData } = useContexts();
  if (switchingTo && switchingTo !== current) return undefined;
  // Once the list has failed, the shown cluster stays while it is asked for
  // again: with no list that fetch is pending, not an error, and dropping the
  // cluster then would remount the page (keyed by it), whose queries ask
  // again, without end while the server refuses (Act As it won't allow).
  if (!data) return errorUpdatedAt > 0 && current ? current : undefined;
  if (data.some((c) => c.name === current)) return current;
  // A list from before a switch names the old cluster as current.
  return isPlaceholderData ? undefined : data.find((c) => c.isCurrent)?.name;
}

/**
 * The cluster the routed page is keyed by, so that a new cluster gets a new
 * page. Until the server's list first names a cluster the page keeps one
 * key, and the cluster named then keeps it too when the page's requests
 * went to it (or, with none remembered, to the session's): a new page for
 * it asked every query twice at load. After that it is the cluster shown,
 * or the one a switch is opening, from the switch's start.
 */
export function usePageCluster(): string {
  const known = useKnownContext();
  // The cluster the page's requests go to: the one a link or the switcher opens, else the one shown.
  const asked = useAppStore((s) => (s.isSwitchingContext && s.switchingContextName) || s.currentContext);
  // reading: where the page's requests went until the list named a cluster;
  // first: that cluster, when they went to it, else null.
  const [load, setLoad] = useState<{ reading: string; first?: string | null }>({ reading: asked });
  if (load.first === undefined) {
    if (known === undefined) {
      if (load.reading !== asked) setLoad({ reading: asked });
      return "";
    }
    const first = load.reading === "" || load.reading === known ? known : null;
    setLoad({ reading: load.reading, first });
    return first === null ? known : "";
  }
  const cluster = known ?? asked;
  return cluster === load.first ? "" : cluster;
}
