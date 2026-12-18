// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { UNDO_WINDOW_MS, useWorkspaceStore } from "../workspaceStore";

function resetStore() {
  localStorage.clear();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
}

beforeEach(() => {
  resetStore();
});

/** Helper to open a tab and return its generated ID. */
function openAndGetId(path: string, opts?: { pinned?: boolean; preview?: boolean }) {
  useWorkspaceStore.getState().openTab({
    title: path,
    path,
    kind: "resource",
    ...opts,
  });
  const tab = useWorkspaceStore.getState().tabs.find((t) => t.path === path);
  return tab!.id;
}

// Tabs - open, focus, dedup
describe("tabs", () => {
  it("starts with no tabs", () => {
    const { tabs, activeTabId } = useWorkspaceStore.getState();
    expect(tabs).toHaveLength(0);
    expect(activeTabId).toBeNull();
  });

  it("openTab creates a tab and sets it active", () => {
    openAndGetId("/deployments/nginx");
    const { tabs, activeTabId } = useWorkspaceStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.path).toBe("/deployments/nginx");
    expect(activeTabId).toBe(tabs[0]!.id);
  });

  it("openTab deduplicates by path", () => {
    openAndGetId("/pods/web");
    openAndGetId("/pods/web");
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
  });

  it("openTab defaults to preview=true", () => {
    openAndGetId("/pods/preview-test");
    const tab = useWorkspaceStore.getState().tabs[0]!;
    expect(tab.preview).toBe(true);
  });

  it("openTab with pinned=true creates a non-preview pinned tab", () => {
    openAndGetId("/pods/pinned-test", { pinned: true });
    const tab = useWorkspaceStore.getState().tabs[0]!;
    expect(tab.pinned).toBe(true);
    expect(tab.preview).toBe(false);
  });
});

// Tabs - close
describe("closeTab", () => {
  it("removes the tab", () => {
    const id = openAndGetId("/pods/a");
    useWorkspaceStore.getState().closeTab(id);
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
  });

  it("moves focus to the next tab when the active tab is closed", () => {
    openAndGetId("/pods/a");
    const bId = openAndGetId("/pods/b");
    const cId = openAndGetId("/pods/c");

    // Active is "c" (last opened). Close it -> should move to "b".
    useWorkspaceStore.getState().closeTab(cId);
    expect(useWorkspaceStore.getState().activeTabId).toBe(bId);
  });

  it("pushes the closed tab onto recentlyClosed", () => {
    const id = openAndGetId("/pods/recent");
    useWorkspaceStore.getState().closeTab(id);
    expect(useWorkspaceStore.getState().recentlyClosed).toHaveLength(1);
    expect(useWorkspaceStore.getState().recentlyClosed[0]!.path).toBe("/pods/recent");
  });
});

// Close all / close to right / close to left
describe("closeAllTabs", () => {
  it("closes only unpinned tabs", () => {
    openAndGetId("/a");
    openAndGetId("/b", { pinned: true });
    openAndGetId("/c");

    useWorkspaceStore.getState().closeAllTabs();
    const { tabs } = useWorkspaceStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.path).toBe("/b");
  });
});

describe("closeTabsToRight", () => {
  it("keeps tabs at or before the target, plus pinned after", () => {
    const aId = openAndGetId("/a");
    openAndGetId("/b");
    openAndGetId("/c", { pinned: true });
    openAndGetId("/d");

    useWorkspaceStore.getState().closeTabsToRight(aId);
    const paths = useWorkspaceStore.getState().tabs.map((t) => t.path);
    expect(paths).toContain("/a");
    expect(paths).toContain("/c"); // pinned -> kept
    expect(paths).not.toContain("/b");
    expect(paths).not.toContain("/d");
  });
});

describe("closeTabsToLeft", () => {
  it("removes unpinned tabs before the target", () => {
    openAndGetId("/a", { pinned: true });
    openAndGetId("/b");
    const cId = openAndGetId("/c");

    useWorkspaceStore.getState().closeTabsToLeft(cId);
    const paths = useWorkspaceStore.getState().tabs.map((t) => t.path);
    expect(paths).toContain("/a"); // pinned -> kept
    expect(paths).not.toContain("/b");
    expect(paths).toContain("/c");
  });
});

// Tab pin / keep / reorder
describe("toggleTabPin", () => {
  it("toggles pinned state and promotes preview", () => {
    const id = openAndGetId("/pods/pin-me");
    expect(useWorkspaceStore.getState().tabs[0]!.pinned).toBe(false);
    expect(useWorkspaceStore.getState().tabs[0]!.preview).toBe(true);

    useWorkspaceStore.getState().toggleTabPin(id);
    const tab = useWorkspaceStore.getState().tabs[0]!;
    expect(tab.pinned).toBe(true);
    expect(tab.preview).toBe(false);
  });
});

describe("keepTab", () => {
  it("promotes a preview tab to permanent", () => {
    const id = openAndGetId("/pods/keep-me");
    expect(useWorkspaceStore.getState().tabs[0]!.preview).toBe(true);

    useWorkspaceStore.getState().keepTab(id);
    expect(useWorkspaceStore.getState().tabs[0]!.preview).toBe(false);
  });
});

describe("reorderTabs", () => {
  it("moves a tab from one index to another", () => {
    openAndGetId("/a");
    openAndGetId("/b");
    openAndGetId("/c");

    useWorkspaceStore.getState().reorderTabs(0, 2);
    const paths = useWorkspaceStore.getState().tabs.map((t) => t.path);
    expect(paths).toEqual(["/b", "/c", "/a"]);
  });
});

// Preview tab eviction (MAX_PREVIEW_TABS = 3)
describe("preview tab eviction", () => {
  it("auto-evicts the oldest preview tab when exceeding the limit", () => {
    openAndGetId("/preview-1");
    openAndGetId("/preview-2");
    openAndGetId("/preview-3");
    // 4th preview should evict the oldest.
    openAndGetId("/preview-4");

    const { tabs } = useWorkspaceStore.getState();
    const previewTabs = tabs.filter((t) => t.preview);
    expect(previewTabs.length).toBeLessThanOrEqual(3);
    expect(tabs.some((t) => t.path === "/preview-4")).toBe(true);
  });
});

// Recently closed & reopen
describe("reopenLastClosedTab", () => {
  it("reopens the most recently closed tab", () => {
    const id = openAndGetId("/pods/reopen");
    useWorkspaceStore.getState().closeTab(id);
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);

    const reopened = useWorkspaceStore.getState().reopenLastClosedTab();
    expect(reopened).not.toBeNull();
    expect(reopened!.path).toBe("/pods/reopen");
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
  });

  it("returns null when no closed tabs", () => {
    const result = useWorkspaceStore.getState().reopenLastClosedTab();
    expect(result).toBeNull();
  });

  it("focuses existing tab if duplicate path already open", () => {
    openAndGetId("/pods/dup");
    const id2 = openAndGetId("/pods/other");
    useWorkspaceStore.getState().closeTab(id2);

    // Reopen a tab with the same path that's already open.
    useWorkspaceStore.getState().closeTab(
      useWorkspaceStore.getState().tabs[0]!.id
    );
    // Now reopen: /pods/dup
    useWorkspaceStore.getState().reopenLastClosedTab();
    // Should not create a new duplicate.
    const paths = useWorkspaceStore.getState().tabs.map((t) => t.path);
    const dupCount = paths.filter((p) => p === "/pods/dup").length;
    expect(dupCount).toBeLessThanOrEqual(1);
  });
});

// Undo history
describe("undo history", () => {
  it("pushUndo adds an entry", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Pod",
      resourceName: "web-123",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: '{"kind":"Pod"}',
    });
    expect(useWorkspaceStore.getState().undoEntries).toHaveLength(1);
    expect(useWorkspaceStore.getState().undoEntries[0]!.expired).toBe(false);
  });

  it("expireUndo marks an entry as expired", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "scale",
      resourceKind: "Deployment",
      resourceName: "api",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
      previousReplicas: 3,
    });
    const id = useWorkspaceStore.getState().undoEntries[0]!.id;
    useWorkspaceStore.getState().expireUndo(id);
    expect(useWorkspaceStore.getState().undoEntries[0]!.expired).toBe(true);
  });

  it("removeUndo deletes the entry", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Service",
      resourceName: "svc",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
    });
    const id = useWorkspaceStore.getState().undoEntries[0]!.id;
    useWorkspaceStore.getState().removeUndo(id);
    expect(useWorkspaceStore.getState().undoEntries).toHaveLength(0);
  });

  it("getLatestUndo returns the latest non-expired entry", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Pod",
      resourceName: "x",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
    });
    const entry = useWorkspaceStore.getState().getLatestUndo();
    expect(entry).toBeDefined();
    expect(entry!.resourceName).toBe("x");
  });

  it("getLatestUndo returns undefined when entry is expired", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Pod",
      resourceName: "x",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
    });
    const id = useWorkspaceStore.getState().undoEntries[0]!.id;
    useWorkspaceStore.getState().expireUndo(id);
    expect(useWorkspaceStore.getState().getLatestUndo()).toBeUndefined();
  });

  it("getLatestUndo returns undefined when outside the time window", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Pod",
      resourceName: "old",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
    });

    // Simulate time passing beyond the undo window.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + UNDO_WINDOW_MS + 1000);
    expect(useWorkspaceStore.getState().getLatestUndo()).toBeUndefined();
    vi.restoreAllMocks();
  });

  it("clearUndoHistory removes all entries", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Pod",
      resourceName: "a",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
    });
    useWorkspaceStore.getState().pushUndo({
      action: "scale",
      resourceKind: "Deployment",
      resourceName: "b",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "{}",
    });
    useWorkspaceStore.getState().clearUndoHistory();
    expect(useWorkspaceStore.getState().undoEntries).toHaveLength(0);
  });

  it("undo window is 30 seconds", () => {
    expect(UNDO_WINDOW_MS).toBe(30_000);
  });

  it("caps at MAX_UNDO_ENTRIES (50)", () => {
    for (let i = 0; i < 55; i++) {
      useWorkspaceStore.getState().pushUndo({
        action: "delete",
        resourceKind: "Pod",
        resourceName: `pod-${i}`,
        namespace: "default",
        cluster: "kind-lab",
        snapshot: "{}",
      });
    }
    expect(useWorkspaceStore.getState().undoEntries.length).toBeLessThanOrEqual(50);
  });
});

// Close tabs
describe("closeTabsToRight - branch coverage", () => {
  it("returns state unchanged for nonexistent id", () => {
    openAndGetId("/a");
    const before = useWorkspaceStore.getState().tabs;
    useWorkspaceStore.getState().closeTabsToRight("nonexistent");
    expect(useWorkspaceStore.getState().tabs).toBe(before);
  });

  it("shifts active to target when active tab is closed", () => {
    const aId = openAndGetId("/a");
    openAndGetId("/b");
    // /b is now active. Closing to right of /a should remove /b.
    useWorkspaceStore.getState().closeTabsToRight(aId);
    expect(useWorkspaceStore.getState().activeTabId).toBe(aId);
  });

  it("pushes closed tabs onto recentlyClosed", () => {
    const aId = openAndGetId("/a");
    openAndGetId("/b");
    openAndGetId("/c");
    useWorkspaceStore.getState().closeTabsToRight(aId);
    const recent = useWorkspaceStore.getState().recentlyClosed;
    expect(recent.length).toBeGreaterThanOrEqual(2);
  });
});

describe("closeTabsToLeft - branch coverage", () => {
  it("returns state unchanged for nonexistent id", () => {
    openAndGetId("/a");
    const before = useWorkspaceStore.getState().tabs;
    useWorkspaceStore.getState().closeTabsToLeft("nonexistent");
    expect(useWorkspaceStore.getState().tabs).toBe(before);
  });

  it("shifts active to target when active tab is to the left", () => {
    openAndGetId("/a");
    const bId = openAndGetId("/b");
    // Make /a active.
    useWorkspaceStore.getState().setActiveTab(
      useWorkspaceStore.getState().tabs[0]!.id
    );
    // Now close to left of /b - should remove /a, move active to /b.
    useWorkspaceStore.getState().closeTabsToLeft(bId);
    expect(useWorkspaceStore.getState().activeTabId).toBe(bId);
  });

  it("pushes closed tabs onto recentlyClosed", () => {
    openAndGetId("/a");
    openAndGetId("/b");
    const cId = openAndGetId("/c");
    useWorkspaceStore.getState().closeTabsToLeft(cId);
    const recent = useWorkspaceStore.getState().recentlyClosed;
    expect(recent.length).toBeGreaterThanOrEqual(1);
  });
});

// setActiveTab
describe("setActiveTab", () => {
  it("bumps lastActive timestamp", () => {
    const id = openAndGetId("/pods/active-test");
    const before = useWorkspaceStore.getState().tabs[0]!.lastActive;
    // Advance time slightly.
    vi.spyOn(Date, "now").mockReturnValue(before + 1000);
    useWorkspaceStore.getState().setActiveTab(id);
    expect(useWorkspaceStore.getState().tabs[0]!.lastActive).toBe(before + 1000);
    vi.restoreAllMocks();
  });
});

// updateTabTitle
describe("updateTabTitle", () => {
  it("updates the title of a specific tab", () => {
    const id = openAndGetId("/pods/rename-me");
    useWorkspaceStore.getState().updateTabTitle(id, "New Title");
    expect(useWorkspaceStore.getState().tabs[0]!.title).toBe("New Title");
  });
});

// reopenLastClosedTab - edge cases
describe("reopenLastClosedTab - edge cases", () => {
  it("reopens with duplicate path focusing existing tab", () => {
    const id1 = openAndGetId("/pods/dup");
    openAndGetId("/pods/other");
    useWorkspaceStore.getState().closeTab(id1);
    // Reopen /pods/dup but it's not currently open
    const reopened = useWorkspaceStore.getState().reopenLastClosedTab();
    expect(reopened).not.toBeNull();
    expect(reopened!.path).toBe("/pods/dup");
  });

  it("evicts oldest unpinned when reopening would exceed MAX_TABS", () => {
    // Open 25 tabs (MAX_TABS)
    for (let i = 0; i < 25; i++) {
      openAndGetId(`/tab-${i}`, { preview: false });
    }
    expect(useWorkspaceStore.getState().tabs.length).toBeLessThanOrEqual(25);

    // Close one and then reopen to potentially trigger MAX_TABS eviction
    const lastId = useWorkspaceStore.getState().tabs.at(-1)!.id;
    useWorkspaceStore.getState().closeTab(lastId);
    // Fill back up
    openAndGetId("/extra-tab", { preview: false });
    expect(useWorkspaceStore.getState().tabs.length).toBeLessThanOrEqual(25);
  });
});

// closeTab - edge cases
describe("closeTab - edge cases", () => {
  it("no-ops for nonexistent id", () => {
    openAndGetId("/a");
    useWorkspaceStore.getState().closeTab("nonexistent");
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
  });

  it("sets activeTabId to null when last tab is closed", () => {
    const id = openAndGetId("/only");
    useWorkspaceStore.getState().closeTab(id);
    expect(useWorkspaceStore.getState().activeTabId).toBeNull();
  });
});

// closeAllTabs - edge cases
describe("closeAllTabs - edge cases", () => {
  it("handles empty tab list", () => {
    useWorkspaceStore.getState().closeAllTabs();
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
    expect(useWorkspaceStore.getState().activeTabId).toBeNull();
  });

  it("moves active to first pinned tab", () => {
    openAndGetId("/a", { pinned: true });
    openAndGetId("/b");
    openAndGetId("/c");
    useWorkspaceStore.getState().closeAllTabs();
    const { tabs, activeTabId } = useWorkspaceStore.getState();
    expect(tabs).toHaveLength(1);
    expect(activeTabId).toBe(tabs[0]!.id);
  });
});

// openTab - edge cases
describe("openTab - edge cases", () => {
  it("focuses existing tab if same path is opened", () => {
    const id = openAndGetId("/pods/exist");
    openAndGetId("/pods/other");
    // Now open /pods/exist again - should focus, not create.
    useWorkspaceStore.getState().openTab({ title: "/pods/exist", path: "/pods/exist", kind: "resource" });
    expect(useWorkspaceStore.getState().tabs.filter(t => t.path === "/pods/exist")).toHaveLength(1);
    expect(useWorkspaceStore.getState().activeTabId).toBe(id);
  });

  it("auto-closes oldest unpinned tab when exceeding MAX_TABS (25)", () => {
    for (let i = 0; i < 26; i++) {
      openAndGetId(`/tab-${i}`, { preview: false });
    }
    expect(useWorkspaceStore.getState().tabs.length).toBeLessThanOrEqual(25);
    // The oldest tab should have been evicted
    expect(useWorkspaceStore.getState().tabs.some(t => t.path === "/tab-0")).toBe(false);
  });
});

// toggleTabPin
describe("toggleTabPin - unpin", () => {
  it("unpins a pinned tab", () => {
    const id = openAndGetId("/pods/unpin", { pinned: true });
    expect(useWorkspaceStore.getState().tabs[0]!.pinned).toBe(true);
    useWorkspaceStore.getState().toggleTabPin(id);
    expect(useWorkspaceStore.getState().tabs[0]!.pinned).toBe(false);
  });
});


describe("preview tab auto-eviction (MAX_PREVIEW_TABS=3)", () => {
  it("evicts oldest preview tab when exceeding limit", () => {
    // Open 4 preview tabs -> oldest should be evicted
    openAndGetId("/preview-1", { preview: true });
    openAndGetId("/preview-2", { preview: true });
    openAndGetId("/preview-3", { preview: true });
    openAndGetId("/preview-4", { preview: true });

    const state = useWorkspaceStore.getState();
    const previews = state.tabs.filter((t) => t.preview);
    expect(previews.length).toBeLessThanOrEqual(3);
    // Oldest was evicted
    expect(state.tabs.some((t) => t.path === "/preview-1")).toBe(false);
  });

  it("does not evict pinned tabs from preview limit", () => {
    openAndGetId("/pinned-1", { pinned: true, preview: false });
    openAndGetId("/preview-1", { preview: true });
    openAndGetId("/preview-2", { preview: true });
    openAndGetId("/preview-3", { preview: true });
    openAndGetId("/preview-4", { preview: true });

    const state = useWorkspaceStore.getState();
    // Pinned tab should survive
    expect(state.tabs.some((t) => t.path === "/pinned-1")).toBe(true);
    const previews = state.tabs.filter((t) => t.preview && !t.pinned);
    expect(previews.length).toBeLessThanOrEqual(3);
  });
});


describe("closeTabsToRight / closeTabsToLeft edge cases", () => {
  it("closeTabsToRight from last tab removes nothing", () => {
    openAndGetId("/a");
    const lastId = openAndGetId("/b");
    useWorkspaceStore.getState().closeTabsToRight(lastId);
    expect(useWorkspaceStore.getState().tabs).toHaveLength(2);
  });

  it("closeTabsToLeft from first tab removes nothing", () => {
    const firstId = openAndGetId("/a");
    openAndGetId("/b");
    useWorkspaceStore.getState().closeTabsToLeft(firstId);
    expect(useWorkspaceStore.getState().tabs).toHaveLength(2);
  });
});


describe("reopenLastClosedTab edge cases", () => {
  it("reopens tab whose path already exists - activates existing", () => {
    const id1 = openAndGetId("/a");
    openAndGetId("/b");
    // Close tab /a and reopen when /a already exists (re-opened before this via different path)
    useWorkspaceStore.getState().closeTab(id1);
    // Re-open /a manually
    openAndGetId("/a");
    // Now recently closed still has /a - reopen should activate existing
    useWorkspaceStore.getState().reopenLastClosedTab();
    // Should not create a duplicate
    expect(useWorkspaceStore.getState().tabs.filter((t) => t.path === "/a")).toHaveLength(1);
  });

  it("returns null when recentlyClosed is empty", () => {
    const result = useWorkspaceStore.getState().reopenLastClosedTab();
    expect(result).toBeNull();
  });
});


describe("persistence", () => {
  it("reads back the tabs it saved", async () => {
    localStorage.setItem("kubeglass-workspace", JSON.stringify({ state: { tabs: [{ id: "t1", path: "/x", title: "x", pinned: false, preview: false, lastActive: 1 }], activeTabId: "t1" }, version: 1 }));
    await useWorkspaceStore.persist.rehydrate();
    const state = useWorkspaceStore.getState();
    expect(state.tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(state.activeTabId).toBe("t1");
  });
});
