// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Trying the demo and leaving it must leave the user's own state as it was:
 * the demo saves to its own keys (lib/app-storage.ts) and exiting loads the
 * user's state back.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockClearDemoCache } = vi.hoisted(() => ({ mockClearDemoCache: vi.fn() }));

vi.mock("@/components/notifications/Toast", () => ({
  kubeToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/lib/demo-data", () => ({
  getDemoResponse: vi.fn(() => ({ demo: true })),
  clearDemoCache: (...args: unknown[]) => mockClearDemoCache(...args),
}));

import { appStorage, reloadPersistedStores } from "@/lib/app-storage";
import { setDemoMode } from "@/lib/demoMode";
import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

import { activateDemoMode, deactivateDemoMode, DEMO_RESET_EVENT, isDemoMode } from "../api";

const REAL_KEYS = ["kubeglass-store", "kubeglass-fleet", "kubeglass-terminal-store", "kubeglass-workspace"];

function resetStores() {
  for (const store of [useAppStore, useFleetStore, useTerminalStore, useWorkspaceStore]) {
    (store.setState as (s: unknown, replace: true) => void)(store.getInitialState(), true);
  }
}

/** What the user had before trying the demo. */
function seedUserState() {
  const fleet = useFleetStore.getState();
  fleet.pinCluster("prod");
  fleet.addRecentCluster("staging");
  fleet.addRecentCluster("prod");
  fleet.setDensityMode("comfortable");
  useTerminalStore.getState().setGlobalFontSize(18);
  useWorkspaceStore.getState().openTab({ title: "web", path: "/resources/pods/shop/web", kind: "resource" });
  const app = useAppStore.getState();
  app.setTheme("dark");
  app.setCurrentContext("prod");
  app.addFavorite({ id: "pod/shop/web", kind: "pod", namespace: "shop", name: "web", addedAt: 1 });
  app.setClusterMark("prod", { production: true });
  app.setAllowedNamespaces("prod", ["shop"]);
}

function storedKeys(): Record<string, string | null> {
  return Object.fromEntries(REAL_KEYS.map((k) => [k, localStorage.getItem(k)]));
}

function demoKeys(): string[] {
  return Object.keys(localStorage).filter((k) => k.startsWith("kubeglass-demo:"));
}

describe("demo mode keeps the user's state apart", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    resetStores();
    seedUserState();
  });

  afterEach(() => {
    if (isDemoMode()) deactivateDemoMode();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("starts the demo from the user's settings without writing over them", () => {
    const before = storedKeys();
    activateDemoMode();

    expect(isDemoMode()).toBe(true);
    expect(useFleetStore.getState().densityMode).toBe("comfortable");
    expect(useAppStore.getState().theme).toBe("dark");

    // What the demo changes goes to its own keys.
    useFleetStore.getState().pinCluster("shopkube-prod-us-east-1");
    useFleetStore.getState().setDensityMode("compact");
    useTerminalStore.getState().setGlobalFontSize(11);
    useWorkspaceStore.getState().closeAllTabs();
    useAppStore.getState().setCurrentContext("shopkube-prod-us-east-1");
    useAppStore.getState().removeFavorite("pod/shop/web");

    expect(storedKeys()).toEqual(before);
    expect(demoKeys()).toEqual(expect.arrayContaining(["kubeglass-demo:kubeglass-fleet", "kubeglass-demo:kubeglass-store"]));
    expect(appStorage.getItem("kubeglass-fleet")).toContain("shopkube-prod-us-east-1");
  });

  it("restores the user's own state on exit", () => {
    const before = storedKeys();
    activateDemoMode();
    useFleetStore.getState().pinCluster("shopkube-prod-us-east-1");
    useFleetStore.getState().setDensityMode("compact");
    useTerminalStore.getState().setGlobalFontSize(11);
    useTerminalStore.getState().clearAllSessions();
    useAppStore.getState().setTheme("light");
    useAppStore.getState().removeFavorite("pod/shop/web");
    useAppStore.getState().setClusterMark("prod", { production: false });

    deactivateDemoMode();

    expect(isDemoMode()).toBe(false);
    expect(sessionStorage.getItem("kubeglass-demo")).toBeNull();
    expect(storedKeys()).toEqual(before);
    expect(demoKeys()).toEqual([]);
    expect(localStorage.getItem("kubeglass-demo-exited")).toBeNull();

    const fleet = useFleetStore.getState();
    expect(fleet.pinnedClusters).toEqual(["prod"]);
    expect(fleet.recentClusters).toEqual(["prod", "staging"]);
    expect(fleet.densityMode).toBe("comfortable");
    expect(useTerminalStore.getState().globalFontSize).toBe(18);
    expect(useWorkspaceStore.getState().tabs.map((t) => t.path)).toEqual(["/resources/pods/shop/web"]);
    const app = useAppStore.getState();
    expect(app.theme).toBe("dark");
    expect(app.currentContext).toBe("prod");
    expect(app.favorites.map((f) => f.id)).toEqual(["pod/shop/web"]);
    expect(app.clusterMarks).toEqual({ prod: { production: true } });
    expect(app.allowedNamespacesByContext).toEqual({ prod: ["shop"] });
    expect(app.demoActive).toBe(false);
  });

  it("puts stores the user never saved back to their defaults", () => {
    resetStores();
    localStorage.removeItem("kubeglass-fleet");
    activateDemoMode();
    useFleetStore.getState().pinCluster("shopkube-prod-us-east-1");

    deactivateDemoMode();

    expect(useFleetStore.getState().pinnedClusters).toEqual([]);
  });

  it("picks up the demo's own state when demo mode comes back on", () => {
    activateDemoMode();
    useFleetStore.getState().setDensityMode("compact");
    // The demo tab is closed without exiting; the next page load is the user's.
    setDemoMode(false);
    reloadPersistedStores("reset");
    expect(useFleetStore.getState().densityMode).toBe("comfortable");

    activateDemoMode();
    expect(useFleetStore.getState().densityMode).toBe("compact");
    expect(useFleetStore.getState().pinnedClusters).toEqual(["prod"]);
  });

  it("clears the demo data cache and tells the shell", async () => {
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    activateDemoMode();
    deactivateDemoMode();
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: DEMO_RESET_EVENT }));
    await vi.waitFor(() => expect(mockClearDemoCache).toHaveBeenCalled(), { timeout: 1000 });
  });

  it("is safe to call twice", () => {
    activateDemoMode();
    deactivateDemoMode();
    deactivateDemoMode();
    expect(isDemoMode()).toBe(false);
    expect(useFleetStore.getState().pinnedClusters).toEqual(["prod"]);
  });
});
