// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Two open tabs share localStorage, and each saves its whole store on every
// change: what one tab changes must reach the other before it saves.
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Another tab: the stores loaded again over the same localStorage. */
async function openTab() {
  vi.resetModules();
  const [{ useAppStore }, { useTerminalStore }] = await Promise.all([import("@/stores/appStore"), import("@/stores/terminalStore")]);
  return { app: useAppStore, terminal: useTerminalStore };
}

/**
 * A tab whose storage events come only when the test says, as a browser
 * delivers them: to the other tabs, some time after the save.
 */
async function openTabApart() {
  vi.resetModules();
  const listeners: ((e: StorageEvent) => void)[] = [];
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === "storage") listeners.push(listener as (e: StorageEvent) => void);
    else add(type, listener, options);
  });
  const { useAppStore } = await import("@/stores/appStore");
  spy.mockRestore();
  const hear = (key: string, newValue: string | null) => {
    const e = new StorageEvent("storage", { key, newValue, storageArea: localStorage });
    for (const l of listeners) l(e);
  };
  return { app: useAppStore, hear };
}

/** What the browser tells the other tabs after one saves key. */
function savedElsewhere(key: string, newValue = localStorage.getItem(key)) {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea: localStorage }));
}

const saved = (key: string) => (JSON.parse(localStorage.getItem(key) ?? "{}") as { state: Record<string, unknown> }).state;

describe("stores across tabs", () => {
  beforeEach(() => localStorage.clear());

  it("takes another tab's settings and keeps them in its own next save", async () => {
    const a = await openTab();
    const b = await openTab();
    b.app.getState().setCurrentContext("staging");
    savedElsewhere("kubeglass-store");
    a.app.getState().setCurrentContext("prod");
    savedElsewhere("kubeglass-store");

    a.app.getState().setClusterMark("prod", { readOnly: true, production: true });
    a.app.getState().setTheme("dark");
    savedElsewhere("kubeglass-store");

    expect(b.app.getState().clusterMarks.prod).toEqual({ readOnly: true, production: true });
    expect(b.app.getState().theme).toBe("dark");
    // The cluster and namespace are each tab's own.
    expect(b.app.getState().currentContext).toBe("staging");
    // Taking them isn't a change of this tab's to save over the other's.
    expect(saved("kubeglass-store").currentContext).toBe("prod");

    b.app.getState().setCurrentNamespace("shop");
    expect(saved("kubeglass-store")).toMatchObject({ clusterMarks: { prod: { readOnly: true } }, theme: "dark", currentNamespace: "shop" });
  });

  // Each took the other's save, which the other had already replaced:
  // the tabs then disagreed, and the next save from either lost a change.
  it("ends on the last save when two saves cross", async () => {
    const a = await openTabApart();
    const b = await openTabApart();
    a.app.getState().setClusterMark("prod", { readOnly: true });
    const fromA = localStorage.getItem("kubeglass-store");
    b.app.getState().setTheme("dark");
    const fromB = localStorage.getItem("kubeglass-store");
    // Each tab hears the other's save late.
    b.hear("kubeglass-store", fromA);
    a.hear("kubeglass-store", fromB);
    const shown = (t: typeof a) => ({ marks: t.app.getState().clusterMarks, theme: t.app.getState().theme });
    expect(shown(a)).toEqual(shown(b));
    expect(shown(a)).toEqual({ marks: saved("kubeglass-store").clusterMarks, theme: saved("kubeglass-store").theme });
  });

  it("leaves a save from another version of the app alone", async () => {
    const a = await openTab();
    const b = await openTab();
    a.app.getState().setTheme("dark");
    const value = JSON.parse(localStorage.getItem("kubeglass-store")!) as { version: number };
    localStorage.setItem("kubeglass-store", JSON.stringify({ ...value, version: value.version + 1 }));
    savedElsewhere("kubeglass-store");
    expect(b.app.getState().theme).toBe("system");
  });

  it("keeps what another tab knows of its port forwards", async () => {
    vi.resetModules();
    const a = await import("@/hooks/operations/usePortForwards");
    vi.resetModules();
    const b = await import("@/hooks/operations/usePortForwards");
    a.dismissEndedForward("fwd-1");
    savedElsewhere("kubeglass-port-forwards");
    b.noteForwards([{ id: "fwd-2", namespace: "shop", pod: "web-0", localPort: 8080, remotePort: 80, createdAt: "", expiresAt: "" }]);
    expect(saved("kubeglass-port-forwards").dismissed).toEqual(["fwd-1"]);
  });

  it("keeps the dock's tabs of each tab", async () => {
    const a = await openTab();
    const b = await openTab();
    b.terminal.getState().addSession({ id: "shell-b", label: "web", clusterContext: "prod" });
    b.terminal.getState().updateSession("shell-b", { connected: true });

    a.terminal.getState().setGlobalFontSize(16);
    savedElsewhere("kubeglass-terminal-store");

    expect(b.terminal.getState().globalFontSize).toBe(16);
    const sessions = b.terminal.getState().sessions;
    expect(sessions.map((s) => s.id)).toEqual(["shell-b"]);
    expect(sessions[0]).toMatchObject({ connected: true });
    expect(b.terminal.getState().activeSessionId).toBe("shell-b");
  });
});
