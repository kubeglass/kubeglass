// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { baseScoped } from "@/lib/base-path";

describe("baseScoped", () => {
  it("keeps the keys as they are at the root, and apart for each base path", () => {
    expect(baseScoped("kubeglass-store", "")).toBe("kubeglass-store");
    expect(baseScoped("kubeglass-store", "/kubeglass")).toBe("kubeglass@/kubeglass:kubeglass-store");
    expect(baseScoped("kubeglass-store", "/kubeglass-staging")).not.toBe(baseScoped("kubeglass-store", "/kubeglass"));
  });
});

// Two KubeGlasses on one host share the origin's storage: each keeps its
// own state, a cluster's marks (read-only, production) among it.
describe("appStorage under a base path", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    document.head.insertAdjacentHTML("beforeend", '<meta name="kubeglass-base-path" content="/kubeglass">');
  });
  afterEach(() => {
    document.head.querySelector('meta[name="kubeglass-base-path"]')?.remove();
    localStorage.clear();
  });

  it("keeps its keys under the base path, the demo's too", async () => {
    localStorage.setItem("kubeglass-store", '{"state":{"clusterMarks":{"prod":{"readOnly":true}}}}');
    const { appStorage, clearDemoStorage } = await import("@/lib/app-storage");
    const { setDemoMode } = await import("@/lib/demoMode");
    expect(appStorage.getItem("kubeglass-store")).toBeNull();
    appStorage.setItem("kubeglass-store", '{"state":{"clusterMarks":{}}}');
    expect(localStorage.getItem("kubeglass@/kubeglass:kubeglass-store")).toBe('{"state":{"clusterMarks":{}}}');
    expect(localStorage.getItem("kubeglass-store")).toContain('"readOnly":true');

    localStorage.setItem("kubeglass-demo:kg.list.pods", "the root's demo");
    setDemoMode(true);
    appStorage.setItem("kg.list.pods", "demo");
    expect(localStorage.getItem("kubeglass@/kubeglass:kubeglass-demo:kg.list.pods")).toBe("demo");
    clearDemoStorage();
    setDemoMode(false);
    expect(localStorage.getItem("kubeglass@/kubeglass:kubeglass-demo:kg.list.pods")).toBeNull();
    expect(localStorage.getItem("kubeglass-demo:kg.list.pods")).toBe("the root's demo");
  });

  it("keeps the tab's state under the base path too: its session, the demo, signing out and the last list", async () => {
    sessionStorage.clear();
    sessionStorage.setItem("kubeglass-demo", "1"); // the root's KubeGlass, in the demo
    const { isDemoMode } = await import("@/lib/demoMode");
    expect(isDemoMode()).toBe(false);
    const { getSessionId } = await import("@/lib/sessionInterceptor");
    const id = getSessionId();
    expect(sessionStorage.getItem("kubeglass@/kubeglass:kubeglass-session-id")).toBe(id);
    expect(sessionStorage.getItem("kubeglass-session-id")).toBeNull();
    const { rememberListKind, rememberListSearch } = await import("@/components/resource-list/lastListKind");
    rememberListKind("deployments");
    rememberListSearch("pods", { q: "web" });
    expect(sessionStorage.getItem("kubeglass@/kubeglass:kg.lastListKind")).toBe("deployments");
    expect(sessionStorage.getItem("kubeglass@/kubeglass:kg.listSearch.pods")).toBe("q=web");
    const { signOut } = await import("@/lib/auth");
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    signOut();
    expect(submit).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem("kubeglass@/kubeglass:kubeglass-signed-out")).toMatch(/^here:\d+$/);
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem("kubeglass@/kubeglass:kubeglass-session-id")).toBeNull();
    document.querySelector("form[method=post]")?.remove();
    sessionStorage.clear();
    submit.mockRestore();
  });
});
