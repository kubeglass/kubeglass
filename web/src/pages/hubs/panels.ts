// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The code of each hub tab, in the order lib/navigation lists the tabs, so
 * the first one is the tab a hub opens on. Kept apart from the hub pages so
 * the app can start loading a tab's code before it has loaded the hubs.
 */
import { type LazyPage, lazyPage } from "@/lib/lazy-page";

export type HubId = "apps" | "timeline" | "monitoring" | "security" | "clusters";

export const HUB_PANELS: Record<HubId, Record<string, LazyPage>> = {
  apps: {
    applications: lazyPage(() => import("../ApplicationsPage")),
    map: lazyPage(() => import("../MapPage")),
    helm: lazyPage(() => import("../extend/HelmPage")),
    catalog: lazyPage(() => import("../HelmCatalogPage")),
    gitops: lazyPage(() => import("../extend/GitOpsPage")),
    rollouts: lazyPage(() => import("../extend/RolloutsPage")),
  },
  timeline: {
    timeline: lazyPage(() => import("../observe/TimelinePage")),
    audit: lazyPage(() => import("../govern/AuditLogPage")),
  },
  monitoring: {
    restarts: lazyPage(() => import("../FlakyPage")),
    alerts: lazyPage(() => import("../AlertManagerPage")),
    rightsizing: lazyPage(() => import("../RightsizingPage")),
    query: lazyPage(() => import("../MetricsExplorerPage")),
  },
  security: {
    checks: lazyPage(() => import("../observe/HealthScanPage")),
    access: lazyPage(() => import("../security/AccessPage")),
    certificates: lazyPage(() => import("../CertificateDashboardPage")),
    vulnerabilities: lazyPage(() => import("../VulnerabilityDashboardPage")),
    images: lazyPage(() => import("../ImagesPage")),
    policies: lazyPage(() => import("../govern/PolicyDashboardPage")),
  },
  clusters: {
    fleet: lazyPage(() => import("../extend/FleetPage")),
    compare: lazyPage(() => import("../CrossClusterPage")),
    drift: lazyPage(() => import("../govern/DriftPage")),
    upgrade: lazyPage(() => import("../ClusterUpgradePage")),
    forwards: lazyPage(() => import("../PortForwardsPage")),
    add: lazyPage(() => import("../ConnectPage")),
  },
};
