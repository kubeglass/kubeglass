// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The routes the server lets run longer than its usual 30 seconds, and how
 * long, in seconds (api.RouteTimeouts). None runs past 55, so a proxy's
 * 60-second default doesn't cut it off. The page waits a few seconds more,
 * so the server's own answer arrives first.
 * internal/api/testdata/route-timeouts.json holds the same numbers, and a
 * test on each side checks them.
 */
export const ROUTE_TIMEOUTS = {
  "POST /api/v1/helm/releases": 55,
  "PUT /api/v1/helm/releases/{namespace}/{name}": 55,
  "GET /api/v1/helm/charts/versions": 55,
  "GET /api/v1/helm/charts/values": 55,
  "GET /api/v1/helm/charts/readme": 55,
  "POST /api/v1/helm/repos": 55,
  "POST /api/v1/helm/repos/update": 55,
  "GET /api/v1/helm/charts/latest": 45,
  "GET /api/v1/helm/repos/{name}/charts": 45,
  "POST /api/v1/connect/bulk": 55,
  "POST /api/v1/connect/bootstrap": 55,
  "POST /api/v1/connect/kubeconfig": 55,
  "POST /api/v1/connect/multi-kubeconfig": 55,
  "POST /api/v1/connect/directory": 55,
  "POST /api/v1/connect/sso/callback": 55,
  "POST /api/v1/apply": 55,
  "POST /api/v1/drift/scan": 55,
  "POST /api/v1/drift/policies/{id}/run": 55,
} as const;

export type LongRoute = keyof typeof ROUTE_TIMEOUTS;

/** How long to wait for an answer from route, in milliseconds (apiClient's timeoutMs). */
export function routeTimeoutMs(route: LongRoute): number {
  return (ROUTE_TIMEOUTS[route] + 5) * 1000;
}
