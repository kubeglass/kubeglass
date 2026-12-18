// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Closing dock tabs. A YAML tab with edits not applied asks first, wherever
 * it is closed from (its ×, the tab menus, Ctrl+Shift+W on a Mac, :tabclose), and the page
 * asks before it unloads while one has edits.
 */
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { t } from "@/i18n";
import { tabCluster } from "@/lib/terminal/dock";
import { holdUnload } from "@/lib/unload-guard";
import { useAppStore } from "@/stores/appStore";
import { isDockSession, useTerminalStore } from "@/stores/terminalStore";

/** The cluster a tab's requests name (tabCluster), as the cluster the app shows changes. */
export function useTabCluster(session: { clusterContext?: string } | undefined): string | undefined {
  const current = useAppStore((s) => s.currentContext);
  return session ? tabCluster(session, current) : undefined;
}

/** Tabs with edits that aren't applied. */
const unsaved = new Set<string>();
/** Lets the page go without the browser asking, while a tab has edits. */
let releaseUnload: (() => void) | undefined;

/** Marks a tab as having edits that aren't applied, or not. */
export function setDockTabUnsaved(id: string, dirty: boolean) {
  const had = unsaved.size > 0;
  if (dirty) unsaved.add(id);
  else unsaved.delete(id);
  if (typeof window === "undefined") return;
  if (!had && unsaved.size > 0) releaseUnload = holdUnload();
  if (had && unsaved.size === 0) {
    releaseUnload?.();
    releaseUnload = undefined;
  }
}

/**
 * Closes the tab, after asking when it has edits that aren't applied.
 * Pinned tabs stay. Resolves to whether it closed.
 */
export async function closeDockTab(id: string): Promise<boolean> {
  const session = useTerminalStore.getState().sessions.find((s) => s.id === id);
  if (!session || session.pinned) return false;
  if (unsaved.has(id)) {
    const ok = await confirm({
      title: t("dock.discard.title", { label: session.customLabel || session.label }),
      description: t("dock.discard.body"),
      confirmLabel: t("dock.discard.confirm"),
      variant: "warning",
    });
    if (!ok) return false;
  }
  setDockTabUnsaved(id, false);
  useTerminalStore.getState().removeSession(id);
  return true;
}

/** Closes each tab, one after another, so each with edits asks in turn. */
export async function closeDockTabs(ids: readonly string[]): Promise<void> {
  for (const id of ids) await closeDockTab(id);
}

/**
 * Closes every dock tab but the pinned ones, each as its × does (a YAML tab
 * with edits asks first). A page's own shell (a pod's Shell tab) isn't the
 * dock's and stays.
 */
export function closeAllDockTabs(): Promise<void> {
  return closeDockTabs(useTerminalStore.getState().sessions.filter((s) => isDockSession(s) && !s.pinned).map((s) => s.id));
}
