// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it } from "vitest";

import { type FavoriteResource, type RecentResource, resolveTheme, selectResolvedTheme, sidebarExpanded, sidebarToggle, useAppStore } from "../appStore";

/**
 * Reset the Zustand store to its initial state before each test.
 *
 * Because Zustand stores are singletons, state leaks between tests if
 * not explicitly reset.  The `persist` middleware restores from
 * localStorage, but our test-setup.ts clears localStorage before each
 * test.  We also call `setState` to obliterate any in-memory leftovers.
 */
function resetStore() {
  // Destroy persisted state
  localStorage.clear();
  // Reset in-memory state by triggering a fresh init
  useAppStore.setState(useAppStore.getInitialState(), true);
}

beforeEach(() => {
  resetStore();
});

// Theme
describe("theme", () => {
  it("defaults to 'system'", () => {
    expect(useAppStore.getState().theme).toBe("system");
  });

  it("can be set to 'dark'", () => {
    useAppStore.getState().setTheme("dark");
    expect(useAppStore.getState().theme).toBe("dark");
  });

  it("can be toggled back to 'light'", () => {
    useAppStore.getState().setTheme("dark");
    useAppStore.getState().setTheme("light");
    expect(useAppStore.getState().theme).toBe("light");
  });

  it("can be set to 'system'", () => {
    useAppStore.getState().setTheme("system");
    expect(useAppStore.getState().theme).toBe("system");
  });

  it("adds 'dark' class to document.documentElement when set to dark", () => {
    useAppStore.getState().setTheme("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("removes 'dark' class when set to light", () => {
    useAppStore.getState().setTheme("dark");
    useAppStore.getState().setTheme("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});

// Sidebar
describe("sidebar", () => {
  it("has no choice by default, so the width decides", () => {
    expect(useAppStore.getState().sidebarChoice).toBeNull();
    expect(sidebarExpanded(null, "wide")).toBe(true);
    expect(sidebarExpanded(null, "narrow")).toBe(false);
    expect(sidebarExpanded(null, "phone")).toBe(false);
  });

  it("lets the user's choice win at every width but a phone's", () => {
    expect(sidebarExpanded("rail", "wide")).toBe(false);
    expect(sidebarExpanded("expanded", "narrow")).toBe(true);
    expect(sidebarExpanded("expanded", "phone")).toBe(false);
  });

  it("toggles the drawer on a phone, without choosing anything", () => {
    expect(sidebarToggle({ sidebarChoice: null, sidebarOpen: false }, "phone")).toEqual({ sidebarOpen: true });
  });

  it("remembers collapsing and expanding on a wide screen", () => {
    expect(sidebarToggle({ sidebarChoice: null, sidebarOpen: false }, "wide")).toEqual({ sidebarChoice: "rail", sidebarOpen: false });
    expect(sidebarToggle({ sidebarChoice: "rail", sidebarOpen: false }, "wide")).toEqual({ sidebarChoice: "expanded", sidebarOpen: false });
  });

  it("opens the full sidebar over the page from a rail below 1280 px, and collapses a chosen full one", () => {
    expect(sidebarToggle({ sidebarChoice: null, sidebarOpen: false }, "narrow")).toEqual({ sidebarOpen: true });
    expect(sidebarToggle({ sidebarChoice: null, sidebarOpen: true }, "narrow")).toEqual({ sidebarOpen: false });
    expect(sidebarToggle({ sidebarChoice: "expanded", sidebarOpen: false }, "narrow")).toEqual({ sidebarChoice: "rail", sidebarOpen: false });
  });

  it("setSidebarOpen sets directly", () => {
    useAppStore.getState().setSidebarOpen(true);
    expect(useAppStore.getState().sidebarOpen).toBe(true);
  });
});

// Favorites
describe("favorites", () => {
  const fav: FavoriteResource = {
    id: "Pod/default/nginx",
    kind: "Pod",
    namespace: "default",
    name: "nginx",
    addedAt: Date.now(),
  };

  it("starts with empty favorites", () => {
    expect(useAppStore.getState().favorites).toHaveLength(0);
  });

  it("addFavorite adds a resource", () => {
    useAppStore.getState().addFavorite(fav);
    expect(useAppStore.getState().favorites).toHaveLength(1);
    expect(useAppStore.getState().favorites[0]!.id).toBe("Pod/default/nginx");
  });

  it("addFavorite is idempotent (no duplicates)", () => {
    useAppStore.getState().addFavorite(fav);
    useAppStore.getState().addFavorite(fav);
    expect(useAppStore.getState().favorites).toHaveLength(1);
  });

  it("removeFavorite removes by id", () => {
    useAppStore.getState().addFavorite(fav);
    useAppStore.getState().removeFavorite("Pod/default/nginx");
    expect(useAppStore.getState().favorites).toHaveLength(0);
  });

  it("removeFavorite is a no-op for unknown id", () => {
    useAppStore.getState().addFavorite(fav);
    useAppStore.getState().removeFavorite("Pod/default/nonexistent");
    expect(useAppStore.getState().favorites).toHaveLength(1);
  });

  it("isFavorite returns true for a favorited resource", () => {
    useAppStore.getState().addFavorite(fav);
    expect(useAppStore.getState().isFavorite("Pod", "default", "nginx")).toBe(true);
  });

  it("isFavorite returns false for unknown resources", () => {
    expect(useAppStore.getState().isFavorite("Pod", "default", "nginx")).toBe(false);
  });

  it("supports multiple favorites", () => {
    const fav2: FavoriteResource = {
      id: "Deployment/kube-system/coredns",
      kind: "Deployment",
      namespace: "kube-system",
      name: "coredns",
      addedAt: Date.now(),
    };
    useAppStore.getState().addFavorite(fav);
    useAppStore.getState().addFavorite(fav2);
    expect(useAppStore.getState().favorites).toHaveLength(2);
    expect(useAppStore.getState().isFavorite("Deployment", "kube-system", "coredns")).toBe(true);
  });

  it("caps favorites at 500 to prevent unbounded growth", () => {
    // Add 510 unique favorites.
    for (let i = 0; i < 510; i++) {
      useAppStore.getState().addFavorite({
        id: `Pod/default/pod-${i}`,
        kind: "Pod",
        namespace: "default",
        name: `pod-${i}`,
        addedAt: Date.now() + i,
      });
    }
    const { favorites } = useAppStore.getState();
    expect(favorites.length).toBeLessThanOrEqual(500);
    // The most recently added items should be retained (tail of the list).
    expect(favorites[favorites.length - 1]!.name).toBe("pod-509");
  });
});

// Namespace
describe("namespace", () => {
  it("defaults to 'all'", () => {
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });

  it("setCurrentNamespace updates the namespace", () => {
    useAppStore.getState().setCurrentNamespace("kube-system");
    expect(useAppStore.getState().currentNamespace).toBe("kube-system");
  });

  it("can be set back to 'all'", () => {
    useAppStore.getState().setCurrentNamespace("kube-system");
    useAppStore.getState().setCurrentNamespace("all");
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });

  // The number keys pick the favorites in this order: a namespace keeps its number once it has one.
  it("numbers the namespaces picked in the order first used, and a new one past nine takes the least recently used one's number", () => {
    useAppStore.setState({ currentContext: "dev" });
    const pick = (ns: string) => useAppStore.getState().setCurrentNamespace(ns);
    const recent = () => useAppStore.getState().recentNamespaces.dev;
    for (const ns of ["a", "b", "c"]) pick(ns);
    expect(recent()).toEqual(["a", "b", "c"]);
    pick("b");
    pick("a");
    pick("all");
    expect(recent()).toEqual(["a", "b", "c"]);
    for (const ns of ["d", "e", "f", "g", "h", "i"]) pick(ns);
    expect(recent()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    // c was used least lately: the new one takes its number, the others keep theirs.
    pick("j");
    expect(recent()).toEqual(["a", "b", "j", "d", "e", "f", "g", "h", "i"]);
    // Then b, picked again before a was.
    pick("k");
    expect(recent()).toEqual(["a", "k", "j", "d", "e", "f", "g", "h", "i"]);
    // Each cluster has its own.
    useAppStore.setState({ currentContext: "prod" });
    pick("shop");
    expect(useAppStore.getState().recentNamespaces.prod).toEqual(["shop"]);
  });

  // A ":po /web" or a link's ?ns=app=web made every page fail until another namespace was picked.
  it.each(["/web", "app=web", "@lab-down", "kg-apps web", ""])("keeps the namespace when asked for %j, which isn't a namespace name", (bad) => {
    useAppStore.setState({ currentContext: "dev" });
    useAppStore.getState().setCurrentNamespace("shop");
    useAppStore.getState().setCurrentNamespace(bad);
    const s = useAppStore.getState();
    expect(s.currentNamespace).toBe("shop");
    expect(s.namespaceByContext.dev).toBe("shop");
    expect(s.recentNamespaces.dev).toEqual(["shop"]);
  });
});

// Current context
describe("currentContext", () => {
  it("is empty until the server says which cluster this is", () => {
    expect(useAppStore.getState().currentContext).toBe("");
  });

  it("setCurrentContext updates the context", () => {
    useAppStore.getState().setCurrentContext("production");
    expect(useAppStore.getState().currentContext).toBe("production");
  });

  it("opens a cluster in its default namespace, else the last one used there", () => {
    const store = useAppStore.getState();
    store.setCurrentContext("dev");
    store.setCurrentNamespace("payments");
    store.setCurrentContext("prod");
    store.setClusterMark("dev", { defaultNamespace: "shop" });
    store.setCurrentContext("dev");
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    store.setClusterMark("dev", { defaultNamespace: undefined });
    store.setCurrentNamespace("payments");
    store.setCurrentContext("prod");
    store.setCurrentContext("dev");
    expect(useAppStore.getState().currentNamespace).toBe("payments");
  });

  // kubectl and k9s start in the context's kubeconfig namespace (kubens,
  // kubectl config set-context --namespace); KubeGlass opened All
  // namespaces, unless listing namespaces was refused.
  it("opens a cluster first in its kubeconfig namespace; a mark or a choice made there wins", () => {
    const store = useAppStore.getState();
    store.setKubeconfigNamespaces({ "b-only": "kube-system", dev: "shop", prod: "payments" });
    store.setCurrentContext("b-only");
    expect(useAppStore.getState().currentNamespace).toBe("kube-system");

    // A choice made there, All namespaces included, is remembered.
    store.setCurrentNamespace("all");
    store.setCurrentContext("dev");
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    store.setCurrentContext("b-only");
    expect(useAppStore.getState().currentNamespace).toBe("all");

    store.setClusterMark("prod", { defaultNamespace: "web" });
    store.setCurrentContext("prod");
    expect(useAppStore.getState().currentNamespace).toBe("web");
  });

  it("starts in the kubeconfig namespace when the contexts list comes after the context, as on the first load", () => {
    const store = useAppStore.getState();
    store.setCurrentContext("b-only");
    expect(useAppStore.getState().currentNamespace).toBe("all");
    store.setKubeconfigNamespaces({ "b-only": "kube-system" });
    expect(useAppStore.getState().currentNamespace).toBe("kube-system");
    // A refetch of the list doesn't undo a choice made since.
    store.setCurrentNamespace("all");
    store.setKubeconfigNamespaces({ "b-only": "kube-system" });
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });

  it("drops a mark's empty name", () => {
    useAppStore.getState().setClusterMark("dev", { displayName: "Dev", color: "red" });
    useAppStore.getState().setClusterMark("dev", { displayName: "" });
    expect(useAppStore.getState().clusterMarks.dev).toEqual({ color: "red" });
  });
});

// Recent resources
describe("recentResources", () => {
  const recent: RecentResource = {
    cluster: "prod",
    kind: "Pod",
    namespace: "default",
    name: "nginx-abc123",
    visitedAt: Date.now(),
    path: "/resources/pods/default/nginx-abc123",
  };

  it("starts empty", () => {
    expect(useAppStore.getState().recentResources).toHaveLength(0);
  });

  it("addRecentResource adds a resource", () => {
    useAppStore.getState().addRecentResource(recent);
    expect(useAppStore.getState().recentResources).toHaveLength(1);
  });

  it("puts the most recent resource first", () => {
    const recent2: RecentResource = {
      cluster: "prod",
      kind: "Deployment",
      namespace: "default",
      name: "web-app",
      visitedAt: Date.now() + 1000,
      path: "/resources/deployments/default/web-app",
    };
    useAppStore.getState().addRecentResource(recent);
    useAppStore.getState().addRecentResource(recent2);

    const list = useAppStore.getState().recentResources;
    expect(list[0]!.name).toBe("web-app");
    expect(list[1]!.name).toBe("nginx-abc123");
  });

  it("de-duplicates by kind/namespace/name, keeping the newer entry first", () => {
    useAppStore.getState().addRecentResource(recent);
    const updatedRecent: RecentResource = {
      ...recent,
      visitedAt: Date.now() + 5000,
    };
    useAppStore.getState().addRecentResource(updatedRecent);

    const list = useAppStore.getState().recentResources;
    expect(list).toHaveLength(1);
    expect(list[0]!.visitedAt).toBe(updatedRecent.visitedAt);
  });

  it("keeps one entry for a custom resource saved by its kind's id and visited again by its kind", () => {
    const path = "/resources/addons.k3s.cattle.io/kube-system/metrics";
    useAppStore.setState({ recentResources: [{ cluster: "prod", kind: "addons.k3s.cattle.io", namespace: "kube-system", name: "metrics", visitedAt: 1, path, visitCount: 3 }] });
    useAppStore.getState().addRecentResource({ cluster: "prod", kind: "Addon", namespace: "kube-system", name: "metrics", visitedAt: 2, path });

    const list = useAppStore.getState().recentResources;
    expect(list).toEqual([expect.objectContaining({ kind: "Addon", visitedAt: 2, visitCount: 4 })]);
  });

  it("increments visitCount when revisiting the same resource", () => {
    useAppStore.getState().addRecentResource(recent);
    useAppStore.getState().addRecentResource({
      ...recent,
      visitedAt: recent.visitedAt + 2000,
    });

    const list = useAppStore.getState().recentResources;
    expect(list).toHaveLength(1);
    expect(list[0]!.visitCount).toBe(2);
    expect(list[0]!.visitedAt).toBe(recent.visitedAt + 2000);
  });

  it("caps at 20 items", () => {
    for (let i = 0; i < 25; i++) {
      useAppStore.getState().addRecentResource({
        cluster: "prod",
        kind: "Pod",
        namespace: "default",
        name: `pod-${i}`,
        visitedAt: Date.now() + i,
        path: `/resources/pods/default/pod-${i}`,
      });
    }
    expect(useAppStore.getState().recentResources).toHaveLength(20);
  });

  it("clearRecentResources empties the list", () => {
    useAppStore.getState().addRecentResource(recent);
    useAppStore.getState().clearRecentResources();
    expect(useAppStore.getState().recentResources).toHaveLength(0);
  });

  it("removeRecentResource removes a single item by id", () => {
    const secondRecent: RecentResource = {
      cluster: "prod",
      kind: "Deployment",
      namespace: "default",
      name: "web-app",
      visitedAt: Date.now() + 1000,
      path: "/resources/deployments/default/web-app",
    };

    useAppStore.getState().addRecentResource(recent);
    useAppStore.getState().addRecentResource(secondRecent);
    useAppStore.getState().removeRecentResource("prod/Pod/default/nginx-abc123");

    const list = useAppStore.getState().recentResources;
    expect(list).toHaveLength(1);
    expect(list[0]!.name).toBe("web-app");
  });

  it("ignores malformed resources when adding history", () => {
    useAppStore.getState().addRecentResource({
      cluster: "prod",
      kind: "",
      namespace: "default",
      name: "broken",
      path: "/resources/pods/default/broken",
      visitedAt: Date.now(),
    });
    useAppStore.getState().addRecentResource({ ...recent, cluster: "" });

    expect(useAppStore.getState().recentResources).toEqual([]);
  });

  it("keeps one object per cluster: shop/web in prod and in staging are two entries", () => {
    useAppStore.getState().addRecentResource(recent);
    useAppStore.getState().addRecentResource({ ...recent, cluster: "staging", visitedAt: recent.visitedAt + 1 });
    useAppStore.getState().addRecentResource({ ...recent, visitedAt: recent.visitedAt + 2 });

    const list = useAppStore.getState().recentResources;
    expect(list.map((r) => [r.cluster, r.visitCount])).toEqual([["prod", 2], ["staging", 1]]);
  });
});

// Notifications (read UIDs, sound, panel)
describe("notifications", () => {
  it("notificationsPanelOpen defaults to false", () => {
    expect(useAppStore.getState().notificationsPanelOpen).toBe(false);
  });

  it("setNotificationsPanelOpen toggles panel", () => {
    useAppStore.getState().setNotificationsPanelOpen(true);
    expect(useAppStore.getState().notificationsPanelOpen).toBe(true);
  });

  it("soundEnabled defaults to false (opt-in)", () => {
    expect(useAppStore.getState().soundEnabled).toBe(false);
  });

  it("setSoundEnabled toggles sound", () => {
    useAppStore.getState().setSoundEnabled(true);
    expect(useAppStore.getState().soundEnabled).toBe(true);
  });

  it("toastsEnabled defaults to true", () => {
    expect(useAppStore.getState().toastsEnabled).toBe(true);
  });

  it("setToastsEnabled disables toasts", () => {
    useAppStore.getState().setToastsEnabled(false);
    expect(useAppStore.getState().toastsEnabled).toBe(false);
  });

  it("toastPosition defaults to bottom-right", () => {
    expect(useAppStore.getState().toastPosition).toBe("bottom-right");
  });

  it("setToastPosition changes position", () => {
    useAppStore.getState().setToastPosition("top-right");
    expect(useAppStore.getState().toastPosition).toBe("top-right");
  });

  it("toastDuration defaults to normal", () => {
    expect(useAppStore.getState().toastDuration).toBe("normal");
  });

  it("setToastDuration changes duration", () => {
    useAppStore.getState().setToastDuration("long");
    expect(useAppStore.getState().toastDuration).toBe("long");
  });

  it("quietHoursEnabled defaults to false", () => {
    expect(useAppStore.getState().quietHoursEnabled).toBe(false);
  });

  it("setQuietHoursEnabled enables quiet hours", () => {
    useAppStore.getState().setQuietHoursEnabled(true);
    expect(useAppStore.getState().quietHoursEnabled).toBe(true);
  });

  it("quietHoursStart defaults to 22:00", () => {
    expect(useAppStore.getState().quietHoursStart).toBe("22:00");
  });

  it("setQuietHoursStart changes start time", () => {
    useAppStore.getState().setQuietHoursStart("23:30");
    expect(useAppStore.getState().quietHoursStart).toBe("23:30");
  });

  it("quietHoursEnd defaults to 08:00", () => {
    expect(useAppStore.getState().quietHoursEnd).toBe("08:00");
  });

  it("setQuietHoursEnd changes end time", () => {
    useAppStore.getState().setQuietHoursEnd("07:00");
    expect(useAppStore.getState().quietHoursEnd).toBe("07:00");
  });

  it("markProblemsSeen keeps the seen problems per cluster", () => {
    useAppStore.getState().markProblemsSeen("prod", ["Deployment/shop/api/CrashLoop"]);
    useAppStore.getState().markProblemsSeen("dev", ["Pod/dev/web/ImagePull"]);
    expect(useAppStore.getState().seenProblems).toEqual({ prod: ["Deployment/shop/api/CrashLoop"], dev: ["Pod/dev/web/ImagePull"] });
    // What is gone isn't kept: the list is replaced.
    useAppStore.getState().markProblemsSeen("prod", []);
    expect(useAppStore.getState().seenProblems.prod).toEqual([]);
  });

  it("markProblemsSeen keeps all of a big cluster's problems, and the newest past the limit", () => {
    const keys = Array.from({ length: 250 }, (_, i) => `Pod/shop/web-${i}/CrashLoopBackOff`);
    useAppStore.getState().markProblemsSeen("prod", keys);
    expect(useAppStore.getState().seenProblems.prod).toHaveLength(250);
    const many = Array.from({ length: 2100 }, (_, i) => `Pod/shop/web-${i}/CrashLoopBackOff`);
    useAppStore.getState().markProblemsSeen("prod", many);
    expect(useAppStore.getState().seenProblems.prod).toHaveLength(2000);
    expect(useAppStore.getState().seenProblems.prod).toContain("Pod/shop/web-2099/CrashLoopBackOff");
  });

  // The mark that alerts were known once fell out once 2000 newer keys were current, and the alerts were seeded again.
  it("markProblemsSeen keeps a mark without a slash past the limit", () => {
    const many = Array.from({ length: 2100 }, (_, i) => `Pod/shop/web-${i}/CrashLoopBackOff`);
    useAppStore.getState().markProblemsSeen("prod", ["Alert:known", ...many]);
    const seen = useAppStore.getState().seenProblems.prod;
    expect(seen).toHaveLength(2000);
    expect(seen).toContain("Alert:known");
    expect(seen).toContain("Pod/shop/web-2099/CrashLoopBackOff");
  });

  it("notifyDesktop defaults to off", () => {
    expect(useAppStore.getState().notifyDesktop).toBe(false);
  });
});

// Command palette
describe("commandPalette", () => {
  it("defaults to closed", () => {
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  it("setCommandPaletteOpen opens it", () => {
    useAppStore.getState().setCommandPaletteOpen(true);
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("opening command palette closes other modal surfaces", () => {
    useAppStore.getState().setShortcutsModalOpen(true);

    useAppStore.getState().setCommandPaletteOpen(true, ">run ");

    const state = useAppStore.getState();
    expect(state.commandPaletteOpen).toBe(true);
    expect(state.commandPaletteInitialSearch).toBe(">run ");
    expect(state.shortcutsModalOpen).toBe(false);
  });
});

// WebSocket watch connections (transient)
describe("watchConnectedCount", () => {
  it("defaults to 0", () => {
    expect(useAppStore.getState().watchConnectedCount).toBe(0);
  });

  it("incrementWatchConnected increases the count", () => {
    useAppStore.getState().incrementWatchConnected();
    useAppStore.getState().incrementWatchConnected();
    expect(useAppStore.getState().watchConnectedCount).toBe(2);
  });

  it("decrementWatchConnected decreases the count but not below 0", () => {
    useAppStore.getState().incrementWatchConnected();
    useAppStore.getState().decrementWatchConnected();
    useAppStore.getState().decrementWatchConnected(); // would go to -1
    expect(useAppStore.getState().watchConnectedCount).toBe(0);
  });
});

// Active watch resources
describe("activeWatchResources", () => {
  it("starts with an empty set", () => {
    expect(useAppStore.getState().activeWatchResources.size).toBe(0);
  });

  it("registerWatchResource adds a key", () => {
    useAppStore.getState().registerWatchResource("pods/default");
    expect(useAppStore.getState().activeWatchResources.has("pods/default")).toBe(true);
  });

  it("unregisterWatchResource removes a key", () => {
    useAppStore.getState().registerWatchResource("pods/default");
    useAppStore.getState().unregisterWatchResource("pods/default");
    expect(useAppStore.getState().activeWatchResources.has("pods/default")).toBe(false);
  });

  it("activeWatchResources matches exact namespace via inline selector", () => {
    useAppStore.getState().registerWatchResource("pods/default");
    const watches = useAppStore.getState().activeWatchResources;
    expect(watches.has("pods/default") || watches.has("pods/")).toBe(true);
    expect(watches.has("pods/kube-system") || watches.has("pods/")).toBe(false);
  });

  it("activeWatchResources matches cluster-wide watch via inline selector", () => {
    useAppStore.getState().registerWatchResource("pods/");
    const watches = useAppStore.getState().activeWatchResources;
    expect(watches.has("pods/default") || watches.has("pods/")).toBe(true);
    expect(watches.has("pods/kube-system") || watches.has("pods/")).toBe(true);
  });
});

// Prometheus availability (transient)
describe("prometheusUnavailable", () => {
  it("defaults to false", () => {
    expect(useAppStore.getState().prometheusUnavailable).toBe(false);
  });

  it("setPrometheusUnavailable updates the flag", () => {
    useAppStore.getState().setPrometheusUnavailable(true);
    expect(useAppStore.getState().prometheusUnavailable).toBe(true);
  });
});

// Simple setter actions (untested)

describe("accessibility and UI setters", () => {
  it("setShortcutsModalOpen", () => {
    useAppStore.getState().setShortcutsModalOpen(true);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(true);
  });

  it("setShortcutsModalOpen closes the command palette", () => {
    useAppStore.getState().setCommandPaletteOpen(true, ">");

    useAppStore.getState().setShortcutsModalOpen(true);

    const state = useAppStore.getState();
    expect(state.shortcutsModalOpen).toBe(true);
    expect(state.commandPaletteOpen).toBe(false);
    expect(state.commandPaletteInitialSearch).toBe("");
  });

  it("setLocale", () => {
    useAppStore.getState().setLocale("de-DE");
    expect(useAppStore.getState().locale).toBe("de-DE");
  });

  it("setTimeFormat and toggleTimeFormat", () => {
    useAppStore.getState().setTimeFormat("12h");
    expect(useAppStore.getState().timeFormat).toBe("12h");
    useAppStore.getState().toggleTimeFormat();
    expect(useAppStore.getState().timeFormat).toBe("24h");
    useAppStore.getState().toggleTimeFormat();
    expect(useAppStore.getState().timeFormat).toBe("12h");
  });

  it("setEnhancedContrast", () => {
    useAppStore.getState().setEnhancedContrast(true);
    expect(useAppStore.getState().enhancedContrast).toBe(true);
  });

  it("setEnhancedText", () => {
    useAppStore.getState().setEnhancedText(true);
    expect(useAppStore.getState().enhancedText).toBe(true);
  });

  it("setReducedMotionOverride", () => {
    useAppStore.getState().setReducedMotionOverride(true);
    expect(useAppStore.getState().reducedMotionOverride).toBe(true);
  });


  it("setCmdkHighlightMatches", () => {
    useAppStore.getState().setCmdkHighlightMatches(false);
    expect(useAppStore.getState().cmdkHighlightMatches).toBe(false);
  });

  it("setCmdkKindBadges", () => {
    useAppStore.getState().setCmdkKindBadges(false);
    expect(useAppStore.getState().cmdkKindBadges).toBe(false);
  });

  it("setDiffEnhancedIndicators", () => {
    useAppStore.getState().setDiffEnhancedIndicators(false);
    expect(useAppStore.getState().diffEnhancedIndicators).toBe(false);
  });

  it("setLogDebugStyling", () => {
    useAppStore.getState().setLogDebugStyling(true);
    expect(useAppStore.getState().logDebugStyling).toBe(true);
  });

  it("setLogEnhancedColors", () => {
    useAppStore.getState().setLogEnhancedColors(false);
    expect(useAppStore.getState().logEnhancedColors).toBe(false);
  });

  it("setTerminalShellColorize", () => {
    useAppStore.getState().setTerminalShellColorize(false);
    expect(useAppStore.getState().terminalShellColorize).toBe(false);
  });

  it("setLocalShellStartDir", () => {
    useAppStore.getState().setLocalShellStartDir("/usr/bin");
    expect(useAppStore.getState().localShellStartDir).toBe("/usr/bin");
  });

  it("setEventEnhancedColors", () => {
    useAppStore.getState().setEventEnhancedColors(false);
    expect(useAppStore.getState().eventEnhancedColors).toBe(false);
  });
});

// Backend health & impersonation

describe("backendHealthy and impersonation", () => {
  it("setBackendHealthy", () => {
    useAppStore.getState().setBackendHealthy(true);
    expect(useAppStore.getState().backendHealthy).toBe(true);
    useAppStore.getState().setBackendHealthy(false);
    expect(useAppStore.getState().backendHealthy).toBe(false);
  });

  it("startImpersonating and stopImpersonating", () => {
    useAppStore.getState().startImpersonating("admin", ["admins", "dev"]);
    expect(useAppStore.getState().impersonation).toEqual({ user: "admin", groups: ["admins", "dev"] });
    useAppStore.getState().stopImpersonating();
    expect(useAppStore.getState().impersonation).toBeNull();
  });
});

// resetTransientState

describe("resetTransientState", () => {
  it("clears all transient fields to defaults", () => {
    // Set some transient state
    useAppStore.getState().setCommandPaletteOpen(true);
    useAppStore.getState().setShortcutsModalOpen(true);
    useAppStore.getState().setNotificationsPanelOpen(true);
    useAppStore.getState().incrementWatchConnected();
    useAppStore.getState().setBackendHealthy(true);
    useAppStore.getState().setPrometheusUnavailable(true);
    useAppStore.getState().startImpersonating("user", ["group"]);

    useAppStore.getState().resetTransientState();

    const s = useAppStore.getState();
    expect(s.commandPaletteOpen).toBe(false);
    expect(s.shortcutsModalOpen).toBe(false);
    expect(s.notificationsPanelOpen).toBe(false);
    expect(s.watchConnectedCount).toBe(0);
    expect(s.backendHealthy).toBe(false);
    expect(s.prometheusUnavailable).toBe(false);
    expect(s.impersonation).toBeNull();
  });
});

// resolveTheme & selectResolvedTheme

describe("resolveTheme", () => {
  it("returns dark when dark", () => {
    expect(resolveTheme("dark")).toBe("dark");
  });

  it("returns light when light", () => {
    expect(resolveTheme("light")).toBe("light");
  });

  it("resolves system to light (matchMedia stub returns false)", () => {
    // test-setup.ts stubs matchMedia with matches: false
    expect(resolveTheme("system")).toBe("light");
  });

  it("selectResolvedTheme returns resolved theme from state", () => {
    useAppStore.getState().setTheme("dark");
    expect(selectResolvedTheme(useAppStore.getState())).toBe("dark");
  });
});

// persistence

describe("persistence", () => {
  it("reads back what it saved", async () => {
    localStorage.setItem("kubeglass-store", JSON.stringify({ state: { theme: "dark", timeFormat: "12h" }, version: 1 }));
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState()).toMatchObject({ theme: "dark", timeFormat: "12h" });
  });

  it("saves the shell start directory and event colors", () => {
    const st = useAppStore.getState();
    st.setLocalShellStartDir("/srv");
    st.setEventEnhancedColors(false);

    const saved = JSON.parse(localStorage.getItem("kubeglass-store") ?? "{}").state;
    expect(saved).toMatchObject({ localShellStartDir: "/srv", eventEnhancedColors: false });
    expect(saved).not.toHaveProperty("quickSetupDismissed");
  });

  it("saves the agent Ask your agent starts, Claude Code at first", () => {
    expect(useAppStore.getState().askAgent).toBe("claude");
    useAppStore.getState().setAskAgent("gemini");
    const saved = JSON.parse(localStorage.getItem("kubeglass-store") ?? "{}").state;
    expect(saved).toMatchObject({ askAgent: "gemini" });
  });

  // They went back to on, on and off each time logs opened.
  it("keeps the log viewers' Wrap, Time and JSON, which start on, on and off", () => {
    const st = useAppStore.getState();
    expect(st).toMatchObject({ logWrap: true, logTimes: true, logJson: false });
    st.setLogWrap(false);
    st.setLogTimes(false);
    st.setLogJson(true);

    const saved = JSON.parse(localStorage.getItem("kubeglass-store") ?? "{}").state;
    expect(saved).toMatchObject({ logWrap: false, logTimes: false, logJson: true });
  });
});

// resetTransientState - demo mode exit and expired sessions

describe("resetTransientState", () => {
  beforeEach(resetStore);

  it("clears transient UI flags", () => {
    useAppStore.setState({
      commandPaletteOpen: true,
      shortcutsModalOpen: true,
      notificationsPanelOpen: true,
      demoActive: true,
      backendHealthy: true,
      prometheusUnavailable: true,
      isRefreshPaused: true,
      isSwitchingContext: true,
      switchingContextName: "demo-ctx",
    });

    useAppStore.getState().resetTransientState();
    const s = useAppStore.getState();

    expect(s.commandPaletteOpen).toBe(false);
    expect(s.shortcutsModalOpen).toBe(false);
    expect(s.notificationsPanelOpen).toBe(false);
    expect(s.demoActive).toBe(false);
    expect(s.backendHealthy).toBe(false);
    expect(s.prometheusUnavailable).toBe(false);
    expect(s.isRefreshPaused).toBe(false);
    expect(s.isSwitchingContext).toBe(false);
    expect(s.switchingContextName).toBe("");
  });

  it("keeps the user's persisted state: context, namespaces, marks, favorites, recent resources", () => {
    const fav: FavoriteResource = {
      id: "Pod/default/web",
      kind: "Pod",
      namespace: "default",
      name: "web",
      addedAt: Date.now(),
    };
    const recent: RecentResource = {
      cluster: "prod",
      kind: "Pod",
      namespace: "default",
      name: "web",
      visitedAt: Date.now(),
      path: "/pods/default/web",
    };
    const persisted = {
      currentContext: "prod",
      currentNamespace: "shop",
      namespaceByContext: { prod: "shop" },
      allowedNamespacesByContext: { prod: ["shop"] },
      clusterMarks: { prod: { production: true } },
      pinnedNamespaces: ["shop"],
      favorites: [fav],
      recentResources: [recent],
    };
    useAppStore.setState(persisted);
    // A session that expires (401) resets the runtime state; the demo keeps
    // its own copy of these, so leaving it doesn't need a wipe either.
    useAppStore.getState().resetTransientState();
    expect(useAppStore.getState()).toMatchObject(persisted);
  });

  it("resets watchConnectedCount shown in status bar", () => {
    useAppStore.setState({ watchConnectedCount: 5 });
    useAppStore.getState().resetTransientState();
    expect(useAppStore.getState().watchConnectedCount).toBe(0);
  });

  it("clears impersonation", () => {
    useAppStore.setState({ impersonation: { user: "admin", groups: [] } });
    useAppStore.getState().resetTransientState();
    expect(useAppStore.getState().impersonation).toBeNull();
  });

  it("preserves user preferences (theme, sidebar, locale)", () => {
    useAppStore.setState({
      theme: "dark",
      sidebarChoice: "rail",
      locale: "en",
      demoActive: true,
      currentContext: "demo-ctx",
    });
    useAppStore.getState().resetTransientState();
    const s = useAppStore.getState();
    expect(s.theme).toBe("dark");
    expect(s.sidebarChoice).toBe("rail");
  });
});

describe("resetForContextSwitch", () => {
  it("clears the cluster's panels and Act As but keeps the user's favorites, pins, recents and demo mode", () => {
    useAppStore.setState({
      commandPaletteOpen: true,
      impersonation: { user: "alice", groups: [] },
      demoActive: true,
      favorites: [{ kind: "Pod", name: "web", namespace: "shop" }] as never,
      pinnedNamespaces: ["shop"],
      recentResources: [{ kind: "Pod", name: "web", namespace: "shop", path: "/resources/pods/shop/web" }] as never,
    });
    useAppStore.getState().resetForContextSwitch();
    const s = useAppStore.getState();
    expect(s.commandPaletteOpen).toBe(false);
    expect(s.impersonation).toBeNull();
    expect(s.demoActive).toBe(true);
    expect(s.favorites).toHaveLength(1);
    expect(s.pinnedNamespaces).toEqual(["shop"]);
    expect(s.recentResources).toHaveLength(1);
  });
});
