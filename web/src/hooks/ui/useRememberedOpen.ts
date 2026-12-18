// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Whether a part of the page that starts closed is open, remembered in
 * the browser once someone opens it, for every page that has it: open the
 * problem banner's log lines on one pod and they are open on the next.
 * Every component with the same key follows the change at once. With the
 * browser's storage blocked or full it still opens and closes, for as
 * long as the page is open.
 */
import { useCallback, useSyncExternalStore } from "react";

import { appStorage } from "@/lib/app-storage";

const listeners = new Set<() => void>();
/** This page's choices that storage didn't keep. */
const unsaved = new Map<string, boolean>();

function notify() {
  for (const l of listeners) l();
}

/** Another tab's choice replaces this page's. */
function onStorage() {
  unsaved.clear();
  notify();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function useRememberedOpen(key: string): [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribe, () => unsaved.get(key) ?? appStorage.getItem(key) === "open", () => false);
  const setOpen = useCallback((next: boolean) => {
    // Closed is how it starts, so closing it again forgets the choice.
    if (next) appStorage.setItem(key, "open");
    else appStorage.removeItem(key);
    if ((appStorage.getItem(key) === "open") === next) unsaved.delete(key);
    else unsaved.set(key, next);
    notify();
  }, [key]);
  return [open, setOpen];
}
