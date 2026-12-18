// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The browser's "Leave site?" prompt, for work closing the page would lose:
 * a dock tab's YAML edits, an editor's changes, transfers under way. Each
 * holds it (holdUnload) while it has some. A way out that asks in the app
 * first (signing out) stands the prompt down for its navigation, so the
 * browser doesn't ask again and hold the navigation at its prompt.
 */

/** Each hold, and whether it is soft: one the app's own navigations pass (leaveForApp). */
const holds = new Map<symbol, boolean>();
let answered = false;

function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (!answered) e.preventDefault();
}

/**
 * The browser asks before the page goes until the returned function runs:
 * there is work closing the page would lose. A soft hold (a live shell)
 * doesn't hold the app's own navigations, such as to the sign-in page.
 */
export function holdUnload({ soft = false }: { soft?: boolean } = {}): () => void {
  const hold = Symbol("unload");
  if (holds.size === 0) window.addEventListener("beforeunload", onBeforeUnload);
  holds.set(hold, soft);
  return () => {
    if (!holds.delete(hold)) return;
    if (holds.size === 0) window.removeEventListener("beforeunload", onBeforeUnload);
  };
}

/**
 * The app takes the page elsewhere itself (the sign-in page, out of the
 * demo): only soft holds, such as a live shell, are let go without the
 * browser asking; edits not applied and transfers still ask.
 */
export function leaveForApp(): void {
  if ([...holds.values()].every((soft) => soft)) answered = true;
}

/** Whether closing the page now would lose work (something holds it). */
export function unloadHeld(): boolean {
  return holds.size > 0;
}

/** The user has answered for the navigation that comes next: the page goes without the browser asking. */
export function standDownUnloadGuards(): void {
  answered = true;
}

/** The navigation didn't take the page away: the browser asks again before the next one. */
export function resumeUnloadGuards(): void {
  answered = false;
}
