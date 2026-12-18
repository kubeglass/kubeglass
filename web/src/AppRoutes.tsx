// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The app's routes, for the router main.tsx makes. Root decides what the
 * window shows (the sign-in page, the first-run screen or the app), and App
 * draws the page that matches in its Outlet. Every page is its own chunk
 * (see pages/routes).
 */
import { createRoutesFromElements, Route } from "react-router";

import { ErrorBoundary, RouteErrorBoundary } from "./components/shared/ErrorBoundary";
import type { RouteHandle } from "./lib/navigation";
import {
  applicationPage,
  comparePage,
  HUB_PAGES,
  kindsIndexPage,
  notFoundPage,
  overviewPage,
  projectPage,
  projectsPage,
  resourcesRoute,
  settingsPage,
} from "./pages/routes";
import { Root } from "./Root";

const OverviewPage = overviewPage.Page;
const ResourcesRoute = resourcesRoute.Page;
const KindsIndexPage = kindsIndexPage.Page;
const NotFoundPage = notFoundPage.Page;
const AppsHub = HUB_PAGES.apps.Page;
const TimelineHub = HUB_PAGES.timeline.Page;
const MonitoringHub = HUB_PAGES.monitoring.Page;
const SecurityHub = HUB_PAGES.security.Page;
const ClustersHub = HUB_PAGES.clusters.Page;
const ApplicationPage = applicationPage.Page;
const ComparePage = comparePage.Page;
const SettingsPage = settingsPage.Page;
const ProjectsPage = projectsPage.Page;
const ProjectPage = projectPage.Page;

export const appRoutes = createRoutesFromElements(
  // What fails outside the app's shell shows the app's own error page, not the router's.
  <Route element={<ErrorBoundary><Root /></ErrorBoundary>}>
    <Route path="/" element={<RouteErrorBoundary><OverviewPage /></RouteErrorBoundary>} />
    <Route path="/resources" element={<RouteErrorBoundary><KindsIndexPage /></RouteErrorBoundary>} />
    {/* One route per depth, so an address deeper than /resources/:kind/:namespace/:name is not found. */}
    <Route path="/resources/:kind" element={<RouteErrorBoundary><ResourcesRoute /></RouteErrorBoundary>} />
    <Route path="/resources/:kind/:a" element={<RouteErrorBoundary><ResourcesRoute /></RouteErrorBoundary>} />
    <Route path="/resources/:kind/:a/:b" element={<RouteErrorBoundary><ResourcesRoute /></RouteErrorBoundary>} />
    <Route path="/apps" element={<RouteErrorBoundary><AppsHub /></RouteErrorBoundary>} />
    <Route path="/apps/:namespace/:name" element={<RouteErrorBoundary><ApplicationPage /></RouteErrorBoundary>} />
    <Route path="/projects" element={<RouteErrorBoundary><ProjectsPage /></RouteErrorBoundary>} />
    <Route path="/projects/:name" element={<RouteErrorBoundary><ProjectPage /></RouteErrorBoundary>} />
    <Route path="/timeline" element={<RouteErrorBoundary><TimelineHub /></RouteErrorBoundary>} />
    <Route path="/monitoring" element={<RouteErrorBoundary><MonitoringHub /></RouteErrorBoundary>} />
    <Route path="/security" element={<RouteErrorBoundary><SecurityHub /></RouteErrorBoundary>} />
    <Route path="/clusters" element={<RouteErrorBoundary><ClustersHub /></RouteErrorBoundary>} />
    <Route path="/compare" element={<RouteErrorBoundary><ComparePage /></RouteErrorBoundary>} />
    <Route path="/settings" element={<RouteErrorBoundary><SettingsPage /></RouteErrorBoundary>} />

    <Route path="*" handle={{ notFound: true } satisfies RouteHandle} element={<RouteErrorBoundary><NotFoundPage /></RouteErrorBoundary>} />
  </Route>,
);
