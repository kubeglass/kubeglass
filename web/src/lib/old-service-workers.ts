// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * KubeGlass has no service worker. This unregisters any worker on its
 * origin, so none can serve cached HTML with stale asset hashes. Under a base path the host has other sites, whose workers are
 * theirs: only the workers whose scope is under the base path go. At the
 * root every worker on the origin was KubeGlass's.
 */
import { BASE_PATH } from "@/lib/base-path";

/** Whether a worker's scope (an absolute URL) is under base ("" for the root). */
export function scopeIsUnder(scope: string, base: string): boolean {
  if (!base) return true;
  let path: string;
  try {
    path = new URL(scope).pathname;
  } catch {
    return false;
  }
  return path === base || path.startsWith(`${base}/`);
}

/** Unregisters the old workers. Best effort: if it fails, the next page load tries again. */
export async function removeOldServiceWorkers(container: Pick<ServiceWorkerContainer, "getRegistrations"> | undefined, base: string = BASE_PATH): Promise<void> {
  if (!container) return;
  const regs = await container.getRegistrations();
  await Promise.all(regs.filter((r) => scopeIsUnder(r.scope, base)).map((r) => r.unregister()));
}
