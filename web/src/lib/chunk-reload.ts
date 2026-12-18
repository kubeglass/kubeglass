// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * After an update the old page's code files are gone from the server, so a
 * page or panel it loads later fails (Vite's vite:preloadError). A reload
 * fetches the new ones. Once: a file missing for another reason then shows
 * the error boundary, with Reload page, instead of reloading in a loop. And
 * only online and when the KubeGlass server answers, so someone offline, or
 * whose KubeGlass is restarting after the update, keeps the app and its
 * reconnect cover rather than the browser's error page; once the server is
 * back, the boundary's Reload page is theirs to press, so nothing typed
 * elsewhere goes.
 *
 * The failed import goes on to the boundary while the server is asked, so
 * the boundary shows for that moment before the reload.
 */
import { withBase } from "@/lib/base-path";

const RELOADED_AT = "kg-reloaded-for-code";
/** A failure this soon after such a reload is left to the page. */
export const RELOAD_AGAIN_AFTER_MS = 10_000;
/** How long the server has to answer before the page is left as it is. */
const ANSWER_TIMEOUT_MS = 2_000;

/**
 * Whether the server that serves the page answers, so a reload gets one: a
 * request for its /healthz past the browser's cache. KubeGlass's /healthz
 * always answers 200, whatever the cluster's state, and a 5xx is from a
 * proxy in front that can't reach it. Any other answer counts too (the
 * static demo's 404, a sign-in proxy's redirect), since a reload gets a
 * page there.
 */
export async function serverAnswers(): Promise<boolean> {
  try {
    const res = await fetch(withBase("/healthz"), { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) });
    return res.status < 500;
  } catch {
    return false;
  }
}

interface Deps {
  now?: number;
  storage?: Pick<Storage, "getItem" | "setItem">;
  online?: boolean;
  answers?: () => Promise<boolean>;
  reload?: () => void;
}

/** Reloads for code that failed to load, and says whether it did. */
export async function reloadForMissingCode({ now = Date.now(), storage, online = navigator.onLine, answers = serverAnswers, reload = () => window.location.reload() }: Deps = {}): Promise<boolean> {
  if (!online || !(await answers())) return false;
  try {
    // Read and written together, after the answer: of two failures at
    // once (a page's script and its styles), the second finds the first's.
    const store = storage ?? window.sessionStorage;
    if (now - (Number(store.getItem(RELOADED_AT)) || 0) < RELOAD_AGAIN_AFTER_MS) return false;
    store.setItem(RELOADED_AT, String(now));
  } catch {
    // Without storage a loop can't be told apart.
    return false;
  }
  reload();
  return true;
}

/** Listens for code that failed to load, from startup. */
export function reloadWhenCodeIsMissing(): void {
  window.addEventListener("vite:preloadError", () => { void reloadForMissingCode(); });
}
