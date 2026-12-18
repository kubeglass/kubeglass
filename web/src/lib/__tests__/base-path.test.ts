// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readBasePath, routerBasename, withBase, withoutBase } from "../base-path";

function page(meta?: string): Pick<Document, "querySelector"> {
  const doc = document.implementation.createHTMLDocument();
  if (meta !== undefined) doc.head.innerHTML = `<meta name="kubeglass-base-path" content="${meta}">`;
  return doc;
}

describe("readBasePath", () => {
  it.each([
    ["the server's base path", page("/kubeglass"), "/", "/kubeglass"],
    ["the root, from the server", page(""), "/demo/", ""],
    ["the dev server", page(), "/", ""],
    ["the demo build", page(), "/demo/", "/demo"],
    ["a relative Vite base", page(), "./", ""],
    ["no document", undefined, "/", ""],
  ])("%s", (_name, doc, viteBase, want) => {
    expect(readBasePath(doc, viteBase)).toBe(want);
  });
});

describe("routerBasename", () => {
  it("ends in a slash, so the Overview's links are where the server serves it", () => {
    expect(routerBasename("/kubeglass")).toBe("/kubeglass/");
    expect(routerBasename("")).toBe("/");
  });
});

describe("withBase and withoutBase", () => {
  it("put the base path in front of app paths and take it off addresses", () => {
    expect(withBase("/resources/pods?x=1", "/kubeglass")).toBe("/kubeglass/resources/pods?x=1");
    expect(withBase("/", "/kubeglass")).toBe("/kubeglass/");
    expect(withBase("/resources/pods", "")).toBe("/resources/pods");
    expect(withoutBase("/kubeglass/resources/pods", "/kubeglass")).toBe("/resources/pods");
    expect(withoutBase("/kubeglass", "/kubeglass")).toBe("/");
    expect(withoutBase("/kubeglass/", "/kubeglass")).toBe("/");
    expect(withoutBase("/kubeglassy/pods", "/kubeglass")).toBe("/kubeglassy/pods");
    expect(withoutBase("/resources/pods", "")).toBe("/resources/pods");
  });
});

// The server says the base path in index.html; the modules that build
// addresses read it when they load.
describe("under the server's base path", () => {
  beforeEach(() => {
    vi.resetModules();
    document.head.insertAdjacentHTML("beforeend", '<meta name="kubeglass-base-path" content="/kubeglass">');
    window.history.replaceState(null, "", "/kubeglass/resources/pods/shop?view=table#top");
  });
  afterEach(() => {
    document.head.querySelector('meta[name="kubeglass-base-path"]')?.remove();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks the API under it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { apiClient, BASE_URL } = await import("../api");
    expect(BASE_URL).toBe("/kubeglass");
    await apiClient.get("/api/v1/namespaces");
    expect(fetchMock.mock.calls[0]![0]).toBe("/kubeglass/api/v1/namespaces");
  });

  it("opens WebSockets under it", async () => {
    const { wsUrl } = await import("../ws-url");
    expect(wsUrl("/ws/logs").startsWith(`ws://${window.location.host}/kubeglass/ws/logs?`)).toBe(true);
  });

  it("signs in and out under it, returning to the app path", async () => {
    const auth = await import("../auth");
    expect(auth.currentPath()).toBe("/resources/pods/shop?view=table#top");
    expect(auth.loginHref("/apps")).toBe("/kubeglass/auth/login?next=%2Fapps");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ mode: "token", signedIn: false }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await auth.initAuth();
    expect(fetchMock.mock.calls[0]![0]).toBe("/kubeglass/auth/session");
    // The sign-in page is an app path; main.tsx goes there under the base path.
    expect(auth.bootRedirect("/resources/pods", "")).toBe("/sign-in?next=%2Fresources%2Fpods%23top");
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    auth.signOut();
    expect(submit).toHaveBeenCalledOnce();
    expect(document.querySelector<HTMLFormElement>("form[method=post]")?.getAttribute("action")).toBe("/kubeglass/auth/logout");
    document.querySelector("form[method=post]")?.remove();
  });
});
