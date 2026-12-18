// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The requests of an action on many objects (delete, restart, scale,
 * suspend, resume, run, cordon), a few at a time. Sent all at once, a
 * thousand of them ran into KubeGlass's own rate limit within a second and
 * most failed; a few at a time, each change the limit refuses waits as it
 * asks and goes again (lib/api), and the others wait behind it. Past a
 * moment, a toast says how far the action has got.
 */
import { kubeToast } from "@/components/notifications/Toast";

/**
 * Requests of one action in flight at a time: fewer than the six
 * connections a browser opens to a server, so the page's own reads still
 * go while it runs.
 */
export const BULK_AT_ONCE = 4;

/** How long an action runs before its toast says how far it has got, and how often that changes. */
const PROGRESS_AFTER_MS = 500;
const PROGRESS_EVERY_MS = 200;

/**
 * Calls fn for every item, BULK_AT_ONCE at a time, and settles as
 * Promise.allSettled does, in the items' order. progress words how many
 * of the items are done, for the toast an action of more than a moment
 * shows; it goes once all are.
 */
export async function runBulk<T>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<unknown>,
  { progress, atOnce = BULK_AT_ONCE }: { progress?: (done: number, total: number) => string; atOnce?: number } = {},
): Promise<PromiseSettledResult<unknown>[]> {
  const results: PromiseSettledResult<unknown>[] = new Array<PromiseSettledResult<unknown>>(items.length);
  let next = 0;
  let done = 0;
  let toast: string | number | undefined;
  let shownAt = 0;
  const say = () => {
    if (!progress) return;
    toast = kubeToast.loading(progress(done, items.length), toast);
    shownAt = Date.now();
  };
  const timer = progress && items.length > atOnce ? setTimeout(say, PROGRESS_AFTER_MS) : undefined;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]!, i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
      done++;
      if (toast !== undefined && Date.now() - shownAt >= PROGRESS_EVERY_MS) say();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  } finally {
    clearTimeout(timer);
    if (toast !== undefined) kubeToast.dismiss(toast);
  }
  return results;
}
