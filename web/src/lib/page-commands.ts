// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the page in view offers the command palette besides its tabs: the
 * actions on an object's page that have no key or that people look for by
 * name ("Roll back", the problem banner's "Revert change"), each named as
 * its button is. A page registers one while it offers it, and the palette
 * lists those there are.
 */
import { type ElementType, useEffect, useSyncExternalStore } from "react";

export interface PageCommand {
  /** Its button's words, in the UI's language. */
  label: string;
  /** What it acts on, as the palette's row says it ("Deployment/web"). */
  description?: string;
  /** More words the palette finds it by, such as English ones ("rollback undo"). */
  words?: string;
  icon: ElementType;
  /** Its key on the page, as the button's tooltip shows it. */
  shortcut?: string;
  run: () => void;
}

const registered = new Map<string, PageCommand>();
let shown: readonly PageCommand[] = [];
const listeners = new Set<() => void>();

function changed() {
  shown = [...registered.values()];
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * Offers command (memoized by the caller) to the palette while the
 * component is mounted and command is set; id is the component's own
 * (useId), so two of a kind don't take each other's place.
 */
export function usePageCommand(id: string, command: PageCommand | undefined): void {
  useEffect(() => {
    if (!command) return;
    registered.set(id, command);
    changed();
    return () => {
      registered.delete(id);
      changed();
    };
  }, [id, command]);
}

/** The commands the page in view offers now, in the order offered. */
export function usePageCommands(): readonly PageCommand[] {
  return useSyncExternalStore(subscribe, () => shown, () => shown);
}
