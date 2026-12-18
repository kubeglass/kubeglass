// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it } from "vitest";

import { previousCluster, storedFleet, useFleetStore } from "../fleetStore";

function resetStore() {
  localStorage.clear();
  useFleetStore.setState(useFleetStore.getInitialState(), true);
}

beforeEach(() => {
  resetStore();
});

describe("pinned clusters", () => {
  it("starts empty", () => {
    expect(useFleetStore.getState().pinnedClusters).toHaveLength(0);
  });

  it("pinCluster pins a context once", () => {
    useFleetStore.getState().pinCluster("prod-us");
    useFleetStore.getState().pinCluster("prod-us");
    expect(useFleetStore.getState().pinnedClusters).toEqual(["prod-us"]);
  });

  it("unpinCluster removes the pin", () => {
    useFleetStore.getState().pinCluster("prod-us");
    useFleetStore.getState().unpinCluster("prod-us");
    expect(useFleetStore.getState().pinnedClusters).toEqual([]);
  });
});

describe("recent clusters", () => {
  it("puts the latest first, without repeats, and keeps five", () => {
    const { addRecentCluster } = useFleetStore.getState();
    for (const name of ["a", "b", "c", "a", "d", "e", "f"]) addRecentCluster(name);
    expect(useFleetStore.getState().recentClusters).toEqual(["f", "e", "d", "a", "c"]);
  });
});

// kubectx - and kubens - go back to the one before.
describe("going back", () => {
  it("is to the latest recent cluster that isn't current and is still a context", () => {
    expect(previousCluster(["prod", "gone", "staging"], "prod", ["prod", "staging"])).toBe("staging");
    expect(previousCluster(["prod", "gone"], "prod")).toBe("gone");
    expect(previousCluster(["prod"], "prod")).toBeUndefined();
  });

  it("keeps each cluster's previous namespace, the latest fifty", () => {
    const { setPreviousNamespace } = useFleetStore.getState();
    setPreviousNamespace("prod", "shop");
    setPreviousNamespace("lab", "all");
    setPreviousNamespace("prod", "web");
    expect(useFleetStore.getState().previousNamespaces).toEqual({ lab: "all", prod: "web" });
    for (let i = 0; i < 60; i++) setPreviousNamespace(`c${i}`, "ns");
    const kept = Object.keys(useFleetStore.getState().previousNamespaces);
    expect(kept).toHaveLength(50);
    expect(kept[0]).toBe("c10");
    expect(kept.at(-1)).toBe("c59");
  });

  it("reads back only string namespaces from a stored state", () => {
    expect(storedFleet({ previousNamespaces: { prod: "shop", lab: 3, x: null } }).previousNamespaces).toEqual({ prod: "shop" });
    expect(storedFleet({ previousNamespaces: ["shop"] }).previousNamespaces).toEqual({});
  });
});

describe("density mode", () => {
  it("defaults to compact", () => {
    expect(useFleetStore.getState().densityMode).toBe("compact");
  });

  it("takes a stored level it doesn't know for compact", () => {
    expect(storedFleet({ densityMode: "dense" }).densityMode).toBe("compact");
    expect(storedFleet({ densityMode: "comfortable" }).densityMode).toBe("comfortable");
  });

  it("setDensityMode changes the preference", () => {
    useFleetStore.getState().setDensityMode("comfortable");
    expect(useFleetStore.getState().densityMode).toBe("comfortable");
  });
});

describe("clusters lists show", () => {
  it("are off until picked, keep each cluster once and stop at ten", () => {
    expect(useFleetStore.getState().listClusters).toEqual([]);
    useFleetStore.getState().setListClusters(["a", "b", "a"]);
    expect(useFleetStore.getState().listClusters).toEqual(["a", "b"]);
    useFleetStore.getState().setListClusters(Array.from({ length: 12 }, (_, i) => `c${i}`));
    expect(useFleetStore.getState().listClusters).toHaveLength(10);
  });

  it("are read back, and grouping, from a stored state", () => {
    const kept = storedFleet({ listClusters: ["a", 3, "b"], groupByCluster: true });
    expect(kept.listClusters).toEqual(["a", "b"]);
    expect(kept.groupByCluster).toBe(true);
  });
});

describe("tour state", () => {
  it("starts as not completed", () => {
    expect(useFleetStore.getState().tourCompleted).toBe(false);
  });

  it("setTourCompleted marks as complete", () => {
    useFleetStore.getState().setTourCompleted(true);
    expect(useFleetStore.getState().tourCompleted).toBe(true);
  });

  it("incrementVisitCount increments", () => {
    useFleetStore.getState().incrementVisitCount();
    useFleetStore.getState().incrementVisitCount();
    expect(useFleetStore.getState().visitCount).toBe(2);
  });
});

describe("stored state", () => {
  // Storage another version or a hand edit left: wrong types and keys the store doesn't have.
  const odd = {
    clusterGroups: [{ id: "g1", name: "Prod", contexts: ["a"] }],
    pinnedClusters: ["a", 7, "b"],
    recentClusters: "a",
    densityMode: "compact",
    tourCompleted: "yes",
    visitCount: 3,
  };

  it("takes what fits and the defaults for the rest", () => {
    expect(storedFleet(odd)).toEqual({
      pinnedClusters: ["a", "b"],
      recentClusters: [],
      previousNamespaces: {},
      listClusters: [],
      groupByCluster: false,
      densityMode: "compact",
      tourCompleted: false,
      visitCount: 3,
    });
    expect(storedFleet(undefined)).toEqual({ pinnedClusters: [], recentClusters: [], previousNamespaces: {}, listClusters: [], groupByCluster: false, densityMode: "compact", tourCompleted: false, visitCount: 0 });
  });

  it("loads such a store without errors and saves only its own keys", async () => {
    localStorage.setItem("kubeglass-fleet", JSON.stringify({ state: odd, version: 1 }));
    await useFleetStore.persist.rehydrate();
    const state = useFleetStore.getState() as unknown as Record<string, unknown>;
    expect(state.pinnedClusters).toEqual(["a", "b"]);
    expect(state.recentClusters).toEqual([]);
    expect(state.clusterGroups).toBeUndefined();
    useFleetStore.getState().incrementVisitCount();
    const stored = JSON.parse(localStorage.getItem("kubeglass-fleet")!);
    expect(stored.version).toBe(1);
    expect(Object.keys(stored.state).sort()).toEqual(["densityMode", "groupByCluster", "listClusters", "pinnedClusters", "previousNamespaces", "recentClusters", "tourCompleted", "visitCount"]);
  });
});
