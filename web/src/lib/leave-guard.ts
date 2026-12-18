// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Work on an object's page that closing it would lose: the YAML tab's
 * edits, the values editor's changes, the Files view's transfers. Each part
 * reports its own while it has some (useLeaveGuard, through its page), and
 * they are kept here for the whole app. A route change asks here first
 * (useLeaveBlocker): each page says where on it an address is, so another
 * tab of the page loses only what isn't there. Ways out that change no
 * route, or more than one thing at once, ask here before they go: a tab and
 * its view, a cluster switch, another object or Esc in the pane beside a
 * list.
 */
import type { Path } from "react-router";
import { create } from "zustand";

import { confirm } from "@/components/dialogs/ConfirmDialog";

/** Where on an object's page the user goes: a tab, a view of it, and a part of that (the Files view's container). */
export interface PagePlace {
  tab: string;
  /** "" for the tab's own view. */
  view?: string;
  /** Absent for any. */
  part?: string;
}

/** What is asked before going where the work is lost. */
export interface LeaveQuestion {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
}

/** A part's work: where on the page it is, what to ask before it is lost, and what to do once the user lets it go. */
export interface LeaveGuard {
  tab: string;
  /** The views of the tab that show it ("" for the tab's own); absent for any. */
  views?: readonly string[];
  /** Absent for any. */
  part?: string;
  ask: LeaveQuestion;
  /** Runs when the user lets the work go (the YAML tab forgets its draft). */
  onDiscard?: () => void;
}

/** A guard and the page it is on: each object's page, or the pane beside a list, is one. */
export interface PageGuard extends LeaveGuard {
  page: string;
  /**
   * Where an address is on the page, or undefined when it is off it
   * (another page, the page on another cluster, another object in the
   * pane). Without it every address is off the page.
   */
  placeOf?: (to: Path) => PagePlace | undefined;
}

const useLeaveGuards = create<{ guards: ReadonlyMap<string, PageGuard> }>(() => ({ guards: new Map() }));

/** Notes a part's guard, or that it has none any more. */
export function setLeaveGuard(id: string, guard: PageGuard | null): void {
  useLeaveGuards.setState(({ guards }) => {
    if (!guard && !guards.has(id)) return { guards };
    const next = new Map(guards);
    if (guard) next.set(id, guard);
    else next.delete(id);
    return { guards: next };
  });
}

/** Whether going to `to` keeps what is at `at` on the page; undefined goes off the page. */
export function keeps(at: Pick<LeaveGuard, "tab" | "views" | "part">, to: PagePlace | undefined): boolean {
  if (!to || to.tab !== at.tab) return false;
  if (at.views && !at.views.includes(to.view ?? "")) return false;
  return at.part === undefined || to.part === undefined || to.part === at.part;
}

/**
 * What going to `to` on page would lose. Without a page, on any page;
 * without `to`, everything there, as the page closes.
 */
export function leaveLosses(page?: string, to?: PagePlace): PageGuard[] {
  return [...useLeaveGuards.getState().guards.values()].filter((g) => (page === undefined || g.page === page) && !keeps(g, to));
}

/** What a route change to the address `to` would lose, on every page. */
export function routeLosses(to: Path): PageGuard[] {
  return [...useLeaveGuards.getState().guards.values()].filter((g) => !keeps(g, g.placeOf?.(to)));
}

/** Asks about each guard in turn and lets go of what the user lets go. True when there are none or the user let them all go. */
async function askAbout(guards: readonly PageGuard[]): Promise<boolean> {
  for (const guard of guards) {
    if (!(await confirm({ ...guard.ask, variant: "warning" }))) return false;
    guard.onDiscard?.();
  }
  return true;
}

/** Asks about what leaveLosses names. True when nothing is lost or the user let it all go. */
export function confirmLeave(page?: string, to?: PagePlace): Promise<boolean> {
  return askAbout(leaveLosses(page, to));
}

/** Asks about what a route change to `to` would lose (routeLosses). */
export function confirmRouteChange(to: Path): Promise<boolean> {
  return askAbout(routeLosses(to));
}

// Set while a way out the user has answered for runs: its route changes don't ask again.
let answered = false;

/**
 * Runs go without its route changes asking: for a way out the user has
 * answered for already, and for one that leaves nothing to lose (the
 * object was deleted).
 */
export function leaveWithoutAsking(go: () => void): void {
  const before = answered;
  answered = true;
  try {
    go();
  } finally {
    answered = before;
  }
}

/** Whether a route change to `to` asks first: it would lose work, and the user hasn't answered for it already. */
export function routeChangeAsks(to: Path): boolean {
  return !answered && routeLosses(to).length > 0;
}

/**
 * Runs go once nothing would be lost: at once when nothing is, after the
 * user lets it go otherwise, and never when they stay (stay runs then). Its
 * route changes ask nothing more: this has asked about where go goes.
 */
export function leaveThen(go: () => void, options: { page?: string; to?: PagePlace; stay?: () => void } = {}): void {
  const { page, to, stay } = options;
  if (leaveLosses(page, to).length === 0) {
    leaveWithoutAsking(go);
    return;
  }
  void confirmLeave(page, to).then((ok) => (ok ? leaveWithoutAsking(go) : stay?.()));
}

/** Whether page (any page, without one) has work that closing it would lose. */
export function useHasLeaveGuards(page?: string): boolean {
  return useLeaveGuards((s) => [...s.guards.values()].some((g) => page === undefined || g.page === page));
}
