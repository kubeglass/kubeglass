// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Cluster picks kept in the browser: pinned and recent clusters, each cluster's previous namespace, the clusters lists show, density and the onboarding state. */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { appStorage, registerPersistedStore } from "@/lib/app-storage";
import { devtoolsInDev } from "@/lib/store-middleware";
import type { DensityMode } from "@/types/fleet";

/** Maximum number of pinned clusters. */
const MAX_PINNED = 50;

/** How many recently used clusters the switcher remembers. */
const MAX_RECENT = 5;

/** How many clusters' previous namespaces are kept, the latest. */
const MAX_PREVIOUS_NAMESPACES = 50;

/** The most clusters a list shows at once. */
export const MAX_LIST_CLUSTERS = 10;

interface FleetState {
  /** Context names of clusters pinned for quick access. */
  pinnedClusters: string[];
  /** Pin a cluster by context name (capped at {@link MAX_PINNED}). */
  pinCluster: (context: string) => void;
  /** Unpin a cluster by context name. */
  unpinCluster: (context: string) => void;

  /** Clusters switched to or from, most recent first. */
  recentClusters: string[];
  /** Put a cluster at the front of the recent list. */
  addRecentCluster: (context: string) => void;

  /** By context, the namespace it was on before the one it is on now, for ":ns -" (kubens -); "all" for every namespace. */
  previousNamespaces: Record<string, string>;
  /** Remember namespace as the one context was on before (lib/previous-namespace). */
  setPreviousNamespace: (context: string, namespace: string) => void;

  /**
   * The clusters lists show, picked in the cluster switcher ("Show in
   * lists"), with the cluster that was current then. Lists show these and
   * the current cluster; empty, or only the current one, means lists show
   * the current cluster alone (see lib/list-clusters).
   */
  listClusters: string[];
  setListClusters: (contexts: string[]) => void;
  /** Lists that show several clusters put each cluster's rows together, under its name. */
  groupByCluster: boolean;
  setGroupByCluster: (on: boolean) => void;

  /** UI density preference: comfortable or compact. */
  densityMode: DensityMode;
  /** Set the density mode and apply the CSS data attribute to the document root. */
  setDensityMode: (mode: DensityMode) => void;

  /** Whether the user has completed the onboarding tour. */
  tourCompleted: boolean;
  /** Mark the onboarding tour as completed or not. */
  setTourCompleted: (completed: boolean) => void;
  /** Running count of unique page visits (used for onboarding hints). */
  visitCount: number;
  /** Increment the visit counter by one. */
  incrementVisitCount: () => void;
}

type PersistedFleet = Pick<FleetState, "pinnedClusters" | "recentClusters" | "previousNamespaces" | "listClusters" | "groupByCluster" | "densityMode" | "tourCompleted" | "visitCount">;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** The latest entries of record, at most max, those with a string value. */
const latestStrings = (value: unknown, max: number): Record<string, string> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string");
  return Object.fromEntries(entries.slice(-max));
};

/**
 * The cluster switched from last, for ":ctx -" (kubectx -) and the cluster
 * switcher's Back to: the latest recent cluster that isn't current, and is
 * still a context when known lists them.
 */
export function previousCluster(recent: readonly string[], current: string, known?: readonly string[]): string | undefined {
  return recent.find((c) => c !== current && (!known || known.includes(c)));
}

/**
 * The stored state as the store takes it, whatever the storage holds: a
 * value of the wrong type gets the default, lists keep their strings up to
 * their limits, and keys the store doesn't have are dropped.
 */
export function storedFleet(persisted: unknown): PersistedFleet {
  const saved = (persisted && typeof persisted === "object" ? persisted : {}) as Record<string, unknown>;
  return {
    pinnedClusters: strings(saved.pinnedClusters).slice(0, MAX_PINNED),
    recentClusters: strings(saved.recentClusters).slice(0, MAX_RECENT),
    previousNamespaces: latestStrings(saved.previousNamespaces, MAX_PREVIOUS_NAMESPACES),
    listClusters: strings(saved.listClusters).slice(0, MAX_LIST_CLUSTERS),
    groupByCluster: saved.groupByCluster === true,
    densityMode: saved.densityMode === "comfortable" ? "comfortable" : "compact",
    tourCompleted: saved.tourCompleted === true,
    visitCount: typeof saved.visitCount === "number" && Number.isFinite(saved.visitCount) ? saved.visitCount : 0,
  };
}

export const useFleetStore = create<FleetState>()(
  devtoolsInDev(
  persist(
    (set) => ({
      pinnedClusters: [],

      pinCluster: (context) =>
        set((state) => {
          if (state.pinnedClusters.includes(context)) return state;
          return { pinnedClusters: [...state.pinnedClusters, context].slice(0, MAX_PINNED) };
        }),

      unpinCluster: (context) =>
        set((state) => ({
          pinnedClusters: state.pinnedClusters.filter((c) => c !== context),
        })),

      recentClusters: [],

      addRecentCluster: (context) =>
        set((state) => ({
          recentClusters: [context, ...state.recentClusters.filter((c) => c !== context)].slice(0, MAX_RECENT),
        })),

      previousNamespaces: {},

      // The latest last, so the oldest go first past the limit.
      setPreviousNamespace: (context, namespace) =>
        set((state) => {
          if (state.previousNamespaces[context] === namespace) return state;
          const next: [string, string][] = [...Object.entries(state.previousNamespaces).filter(([c]) => c !== context), [context, namespace]];
          return { previousNamespaces: Object.fromEntries(next.slice(-MAX_PREVIOUS_NAMESPACES)) };
        }),

      listClusters: [],

      setListClusters: (contexts) => set({ listClusters: [...new Set(contexts)].slice(0, MAX_LIST_CLUSTERS) }),

      groupByCluster: false,

      setGroupByCluster: (on) => set({ groupByCluster: on }),

      densityMode: "compact",

      setDensityMode: (mode) => set({ densityMode: mode }),

      tourCompleted: false,

      setTourCompleted: (completed) => set({ tourCompleted: completed }),

      visitCount: 0,

      incrementVisitCount: () =>
        set((state) => ({ visitCount: state.visitCount + 1 })),
    }),
    {
      name: "kubeglass-fleet",
      // Kept apart from the demo's state, see app-storage.
      storage: createJSONStorage(() => appStorage),
      partialize: (state): PersistedFleet => ({
        pinnedClusters: state.pinnedClusters,
        recentClusters: state.recentClusters,
        previousNamespaces: state.previousNamespaces,
        listClusters: state.listClusters,
        groupByCluster: state.groupByCluster,
        densityMode: state.densityMode,
        tourCompleted: state.tourCompleted,
        visitCount: state.visitCount,
      }),
      version: 1,
      merge: (persisted, current) => ({ ...current, ...storedFleet(persisted) }),
    }
  ),
  { name: "FleetStore" },
  )
);
registerPersistedStore(useFleetStore);

// Sync density mode to DOM, starting with the stored (or default) value.
if (typeof document !== 'undefined') {
  document.documentElement.setAttribute("data-density", useFleetStore.getState().densityMode);
  useFleetStore.subscribe((state, prevState) => {
    if (state.densityMode !== prevState?.densityMode) {
      document.documentElement.setAttribute("data-density", state.densityMode);
    }
  });
}
