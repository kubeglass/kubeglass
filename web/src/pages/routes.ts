// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The code of each page. AppRoutes.tsx routes to these pages, and preloadRoute
 * starts downloading a page's code before React asks for it: while the app
 * starts, and when the pointer rests on a link.
 *
 * This module and hubs/panels load no page code up front, so main.tsx can
 * run them before the rest of the app has loaded.
 */
import { type LazyPage, lazyPage } from "@/lib/lazy-page";

import { HUB_PANELS, type HubId } from "./hubs/panels";

export const overviewPage = lazyPage(() => import("./OverviewPage"));
export const resourcesRoute = lazyPage(() => import("./ResourcesRoute"));
export const resourceListPage = lazyPage(() => import("./ResourceListPage"));
export const resourceDetailPage = lazyPage(() => import("./ResourceDetailPage"));
export const kindsIndexPage = lazyPage(() => import("./KindsIndexPage"));
export const applicationPage = lazyPage(() => import("./ApplicationPage"));
export const projectsPage = lazyPage(() => import("./ProjectsPage"));
export const projectPage = lazyPage(() => import("./ProjectPage"));
export const comparePage = lazyPage(() => import("./ComparePage"));
export const settingsPage = lazyPage(() => import("./SettingsPage"));
export const notFoundPage = lazyPage(() => import("./NotFoundPage"));

const hubPage = (name: "AppsHub" | "TimelineHub" | "MonitoringHub" | "SecurityHub" | "ClustersHub") =>
  lazyPage<object>(() => import("./hubs").then((m) => ({ default: m[name] })));

export const HUB_PAGES: Record<HubId, LazyPage> = {
  apps: hubPage("AppsHub"),
  timeline: hubPage("TimelineHub"),
  monitoring: hubPage("MonitoringHub"),
  security: hubPage("SecurityHub"),
  clusters: hubPage("ClustersHub"),
};

const isHub = (id: string): id is HubId => Object.hasOwn(HUB_PANELS, id);

/** The loaders for the page at pathname (without the app's base path). */
function loadersFor(pathname: string, search: string): (() => Promise<unknown>)[] {
  const parts = pathname.split("/").filter(Boolean);
  const [section] = parts;
  if (!section) return [overviewPage.load];
  if (section === "resources") {
    if (parts.length === 1) return [kindsIndexPage.load];
    return [resourcesRoute.load, parts.length === 2 ? resourceListPage.load : resourceDetailPage.load];
  }
  if (section === "apps" && parts.length === 3) return [applicationPage.load];
  if (section === "projects") return [parts.length === 1 ? projectsPage.load : projectPage.load];
  if (parts.length === 1 && isHub(section)) {
    const tabs = HUB_PANELS[section];
    const tab = new URLSearchParams(search).get("tab") ?? "";
    const panel = (Object.hasOwn(tabs, tab) ? tabs[tab] : undefined) ?? Object.values(tabs)[0];
    return panel ? [HUB_PAGES[section].load, panel.load] : [HUB_PAGES[section].load];
  }
  if (section === "settings" && parts.length === 1) return [settingsPage.load];
  if (section === "compare" && parts.length === 1) return [comparePage.load];
  return [];
}

/**
 * Starts loading the code for the page at path ("/resources/pods",
 * "/security?tab=checks"). Loading twice costs nothing: each page's code
 * loads once. Rejects when a chunk fails to load; React reports that when
 * the page renders.
 */
export async function preloadRoute(path: string): Promise<void> {
  const [pathname = "", search = ""] = path.split("?");
  await Promise.all(loadersFor(pathname, search).map((load) => load()));
}
