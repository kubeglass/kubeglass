// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The containers this tab has found to have no shell (the server's
 * "no_shell"), by cluster, namespace, pod and container, so the pod's Shell
 * and Files open in its running debug container next time instead of
 * finding out again. They are forgotten when the page reloads.
 */
import { useSyncExternalStore } from "react";

const known = new Set<string>();
const listeners = new Set<() => void>();

const key = (cluster: string, namespace: string, pod: string, container: string) => [cluster, namespace, pod, container].join("\u0000");

export function markNoShell(cluster: string, namespace: string, pod: string, container: string): void {
  const k = key(cluster, namespace, pod, container);
  if (known.has(k)) return;
  known.add(k);
  for (const l of listeners) l();
}

export function hasNoShell(cluster: string, namespace: string, pod: string, container: string): boolean {
  return known.has(key(cluster, namespace, pod, container));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether this tab found no shell in the container; false when container is unset. */
export function useKnownNoShell(cluster: string, namespace: string, pod: string, container: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!container && hasNoShell(cluster, namespace, pod, container));
}
