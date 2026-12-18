// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"time"
)

// LongestRouteTimeout is the most any API request may take. A proxy in
// front of KubeGlass waits 60 seconds by default (ingress-nginx's
// proxy-read-timeout, an AWS load balancer's idle timeout), so the server
// answers first; work that takes longer runs in the background and is
// followed with short requests, as Helm installs are.
const LongestRouteTimeout = 55 * time.Second

// RouteTimeouts are the routes that may take longer than the API's usual
// 30 seconds, and how long each may run. Downloads from chart
// repositories and checks of many clusters end with their request, so
// these routes answer in time. The web app waits as long for each, plus a
// few seconds (web/src/lib/route-timeouts.ts); testdata/route-timeouts.json
// holds the numbers for both sides' tests.
var RouteTimeouts = map[string]time.Duration{
	// Dry runs get the chart and render it; the real install or upgrade
	// answers at once with its operation.
	"POST /api/v1/helm/releases":                   LongestRouteTimeout,
	"PUT /api/v1/helm/releases/{namespace}/{name}": LongestRouteTimeout,
	// A repository's index, and for values and the README the chart too.
	"GET /api/v1/helm/charts/versions": LongestRouteTimeout,
	"GET /api/v1/helm/charts/values":   LongestRouteTimeout,
	"GET /api/v1/helm/charts/readme":   LongestRouteTimeout,
	"POST /api/v1/helm/repos":          LongestRouteTimeout,
	"POST /api/v1/helm/repos/update":   LongestRouteTimeout,
	// Cached indexes, which can each be 64 MiB of YAML to parse.
	"GET /api/v1/helm/charts/latest":       45 * time.Second,
	"GET /api/v1/helm/repos/{name}/charts": 45 * time.Second,
	// Many clusters at once: what doesn't fit is reported, not cut off.
	"POST /api/v1/connect/bulk":             LongestRouteTimeout,
	"POST /api/v1/connect/bootstrap":        LongestRouteTimeout,
	"POST /api/v1/connect/kubeconfig":       LongestRouteTimeout,
	"POST /api/v1/connect/multi-kubeconfig": LongestRouteTimeout,
	"POST /api/v1/connect/directory":        LongestRouteTimeout,
	"POST /api/v1/connect/sso/callback":     LongestRouteTimeout,
	// A manifest of up to 500 objects, a GET and an apply each; what there
	// is no time for is answered as not applied.
	applyPattern: LongestRouteTimeout,
	// Drift scans: each cluster's inventory, the targets five at a time.
	// Targets not scanned in time are named in the result.
	"POST /api/v1/drift/scan":              LongestRouteTimeout,
	"POST /api/v1/drift/policies/{id}/run": LongestRouteTimeout,
}

// answerMargin is how long before its deadline a long route stops its
// work, to answer with what it has.
const answerMargin = 3 * time.Second

// answerBy is the request's context, ended answerMargin before the
// request's deadline, for work whose result the handler must still send.
// Without a deadline it is the request's context.
func answerBy(r *http.Request) (context.Context, context.CancelFunc) {
	if dl, ok := r.Context().Deadline(); ok {
		return context.WithDeadline(r.Context(), dl.Add(-answerMargin))
	}
	return context.WithCancel(r.Context())
}

// startBy is the latest time a request may start a piece of work that can
// take up to d and still answer before its deadline: zero, for no limit,
// without a deadline.
func startBy(r *http.Request, d time.Duration) time.Time {
	dl, ok := r.Context().Deadline()
	if !ok {
		return time.Time{}
	}
	return dl.Add(-answerMargin - d)
}

// tooLate reports whether it is past by, a time from startBy.
func tooLate(by time.Time) bool {
	return !by.IsZero() && time.Now().After(by)
}
