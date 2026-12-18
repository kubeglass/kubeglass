// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The failures QueryError asked again about lately, by their signature
 * (the cluster and Act As identity, status, the page's heading and the
 * message). A page that shows loading
 * while it asks again mounts a new QueryError when the answer fails once
 * more; without this, each would retry by itself, and a server that keeps
 * failing would be asked every few seconds for as long as the page is open.
 */
const REMEMBERED_MS = 2 * 60_000;
const MAX_REMEMBERED = 200;
const retried = new Map<string, number>();

/** Whether the failure was asked again about in the last two minutes. */
export function retriedLately(signature: string, now = Date.now()): boolean {
  const at = retried.get(signature);
  if (at === undefined) return false;
  if (now - at < REMEMBERED_MS) return true;
  retried.delete(signature);
  return false;
}

/** Notes that the failure was asked again about, by QueryError or by the user. */
export function noteRetry(signature: string, now = Date.now()): void {
  retried.delete(signature);
  retried.set(signature, now);
  if (retried.size > MAX_REMEMBERED) retried.delete(retried.keys().next().value!);
}

/** Forgets every one, for tests. */
export function forgetRetries(): void {
  retried.clear();
}
