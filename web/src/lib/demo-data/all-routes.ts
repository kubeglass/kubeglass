// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Barrel - aggregates all domain-specific demo routes for merging into
 * the main EXACT_ROUTES and NAMESPACED_ROUTES maps in demo-data.ts.
 *
 * Routes exported here override any empty-placeholder entries when spread
 * at the end of a Map constructor (last entry wins).
 */

import { routes as alertmanagerRoutes } from "./alertmanager";
import { routes as auditRoutes } from "./audit";
import { routes as certificatesRoutes } from "./certificates";
import { routes as connectRoutes } from "./connect";
import { routes as gitopsRoutes } from "./gitops";
import { routes as healthScanRoutes } from "./health-scan";
import { routes as helmCatalogRoutes } from "./helm-catalog";
import { routes as imagesRoutes } from "./images";
import { routes as metricsExplorerRoutes } from "./metrics-explorer";
import { routes as policyRoutes } from "./policy";
import { routes as rolloutsRoutes } from "./rollouts";
import {
  namespacedRoutes as securityNamespacedRoutes,
  routes as securityRoutes,
} from "./security";
import { routes as topResourcesRoutes } from "./top-resources";
import { routes as upgradeRoutes } from "./upgrade";
import { routes as usageHistoryRoutes } from "./usage-history";
import { routes as vulnerabilitiesRoutes } from "./vulnerabilities";

/** All domain exact-match routes to spread at the end of EXACT_ROUTES. */
export const allDomainRoutes: ReadonlyArray<readonly [string, () => unknown]> = [
  ...securityRoutes,
  ...vulnerabilitiesRoutes,
  ...certificatesRoutes,
  ...policyRoutes,
  ...healthScanRoutes,
  ...gitopsRoutes,
  ...rolloutsRoutes,
  ...auditRoutes,
  ...imagesRoutes,
  ...topResourcesRoutes,
  ...alertmanagerRoutes,
  ...upgradeRoutes,
  ...connectRoutes,
  ...metricsExplorerRoutes,
  ...helmCatalogRoutes,
  ...usageHistoryRoutes,
];

/** Namespace-scoped domain routes to spread at the end of NAMESPACED_ROUTES. */
export const allDomainNamespacedRoutes: ReadonlyArray<
  readonly [string, (ns: string) => unknown]
> = [...securityNamespacedRoutes];
