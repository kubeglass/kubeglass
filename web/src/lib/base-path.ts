// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The path KubeGlass is served under: "" at the root of a host, "/kubeglass"
 * behind an ingress that serves it at https://tools.example.com/kubeglass/
 * (the server's base_path). The app's own paths ("/resources/pods", what
 * the router and the sign-in pages use) don't include it; addresses the
 * browser loads (the API, WebSockets, links outside the router, full-page
 * navigations) get it in front.
 *
 * The server writes it into index.html as it serves the page
 * (<meta name="kubeglass-base-path">, internal/frontend Index), so one
 * build works under any path. Without the tag (the dev server, the demo
 * build at /demo/) Vite's base says it.
 */

/** The base path from the page's meta tag, else from viteBase ("/", "/demo/"): no trailing slash, "" for the root. */
export function readBasePath(doc: Pick<Document, "querySelector"> | undefined, viteBase: string): string {
  const fromServer = doc?.querySelector('meta[name="kubeglass-base-path"]')?.getAttribute("content");
  const base = (fromServer ?? viteBase).replace(/\/+$/, "");
  return base.startsWith("/") ? base : "";
}

export const BASE_PATH: string = readBasePath(typeof document === "undefined" ? undefined : document, import.meta.env.BASE_URL);

/**
 * key for the KubeGlass under base, for browser storage: "kubeglass@/kubeglass:"
 * in front, nothing at the root. Two KubeGlasses on one host share an origin
 * and so its localStorage and sessionStorage, and a context named prod in
 * both mustn't share marks such as read-only. At the root the keys are what
 * they always were.
 */
export function baseScoped(key: string, base: string = BASE_PATH): string {
  return base ? `kubeglass@${base}:${key}` : key;
}

/**
 * The router's basename: the base path with a trailing slash, "/kubeglass/",
 * so links to the Overview point at /kubeglass/, where the server serves it
 * (it redirects /kubeglass there). "/" at the root.
 */
export function routerBasename(base: string = BASE_PATH): string {
  return `${base}/`;
}

/** The browser's address for an app path ("/resources/pods?x=1"): the base path in front. */
export function withBase(path: string, base: string = BASE_PATH): string {
  return base + path;
}

/** The app path of an address's path (window.location.pathname): without the base path. */
export function withoutBase(pathname: string, base: string = BASE_PATH): string {
  if (!base) return pathname;
  if (pathname === base) return "/";
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
}
