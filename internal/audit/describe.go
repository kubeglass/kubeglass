// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"net/http"
	"net/url"
	"strings"
)

// verbs maps the last segment of an action endpoint (…/{name}/scale) to
// the action it records.
var verbs = map[string]Action{
	"scale":     ActionScale,
	"restart":   ActionRestart,
	"rollback":  ActionRollback,
	"cordon":    ActionCordon,
	"uncordon":  ActionUncordon,
	"drain":     ActionDrain,
	"shell":     ActionExec,
	"eviction":  "evict",
	"debug":     "debug",
	"suspend":   "suspend",
	"resume":    "resume",
	"trigger":   "trigger",
	"taint":     "taint",
	"abort":     "abort",
	"promote":   "promote",
	"retry":     "retry",
	"sync":      "sync",
	"refresh":   "refresh",
	"terminate": "terminate",
	"revert":    "revert",
	"upload":    ActionUpload,
	"mkdir":     "mkdir",
}

// route is a mutating API route by its method and its pattern after
// /api/v1/, as the API registers it; a {wildcard} is one path segment.
type route struct{ method, pattern string }

// ownRoutes are the routes about KubeGlass itself rather than a cluster's
// objects: its settings, the clusters it connects to, the cluster a session
// shows, the extensions file, the Helm repositories it knows and the drift
// policies, whose scans compare clusters. Their events are on no cluster,
// whichever cluster the session was on, so the audit log shows them with
// every cluster's. They are matched whole: a cluster-wide object may share
// a name with them, such as Rancher's settings.management.cattle.io, whose
// labels are PATCH settings/{name}/metadata. (Signing in and out is outside
// the API, and not audited here.)
var ownRoutes = []route{
	{http.MethodPut, "settings"},
	{http.MethodPost, "settings/test-webhook"},
	{http.MethodPost, "connect/bootstrap"},
	{http.MethodPost, "connect/bulk"},
	{http.MethodPost, "connect/directory"},
	{http.MethodPost, "connect/kubeconfig"},
	{http.MethodPost, "connect/multi-kubeconfig"},
	{http.MethodPost, "connect/serviceaccount"},
	{http.MethodPost, "connect/sso"},
	{http.MethodPost, "connect/sso/callback"},
	{http.MethodPost, "connect/token"},
	{http.MethodDelete, "connect/clusters/{name}"},
	{http.MethodPut, "contexts/{name}/switch"},
	{http.MethodPut, "extensions/file"},
	{http.MethodPost, "helm/repos"},
	{http.MethodDelete, "helm/repos/{name}"},
	{http.MethodPost, "helm/repos/update"},
	{http.MethodPost, "drift/policies"},
	{http.MethodDelete, "drift/policies/{id}"},
	{http.MethodPost, "drift/policies/{id}/run"},
	{http.MethodPost, "drift/scan"},
}

// clusterRoutes are the routes that hold one cluster's settings, the
// cluster (a kubeconfig context name, path-escaped) in {cluster}: its
// server settings and a user's own for it. Their events are on that
// cluster, whichever cluster the session was on.
var clusterRoutes = []route{
	{http.MethodPut, "settings/clusters/{cluster}"},
	{http.MethodPut, "me/clusters/{cluster}"},
	{http.MethodPut, "me/clusters/{cluster}/namespaces"},
}

// match reports whether a request's method and escaped path after
// /api/v1/ are the route's, and the unescaped {cluster} segment.
func (rt route) match(method, rest string) (cluster string, ok bool) {
	if method != rt.method {
		return "", false
	}
	want, got := strings.Split(rt.pattern, "/"), strings.Split(rest, "/")
	if len(want) != len(got) {
		return "", false
	}
	for i, w := range want {
		if !strings.HasPrefix(w, "{") {
			if got[i] != w {
				return "", false
			}
			continue
		}
		v, err := url.PathUnescape(got[i])
		if err != nil || v == "" {
			return "", false
		}
		if w == "{cluster}" {
			cluster = v
		}
	}
	return cluster, true
}

// clusterOfRoute is the cluster a request to one of KubeGlass's own routes
// is about: "" for ownRoutes, the one it names for clusterRoutes. ok is
// false for any other route, whose event is on the session's cluster.
func clusterOfRoute(method, escapedPath string) (cluster string, ok bool) {
	rest := strings.TrimPrefix(escapedPath, "/api/v1/")
	for _, rt := range clusterRoutes {
		if cluster, ok := rt.match(method, rest); ok {
			return cluster, true
		}
	}
	for _, rt := range ownRoutes {
		if _, ok := rt.match(method, rest); ok {
			return "", true
		}
	}
	return "", false
}

// describe works out what a mutating API request changes from its method,
// path and query: the action, and the object's API group, resource,
// namespace and name where the route names them. Routes it doesn't know
// keep the method's action, with the path after /api/v1/ as the resource.
func describe(method, path string, query url.Values) Event {
	rest := strings.TrimPrefix(path, "/api/v1/")
	e := Event{Action: mapHTTPMethodToAction(method), Resource: rest}
	s := strings.Split(rest, "/")
	// sub is what follows the object's name: a verb, yaml or metadata.
	var sub []string
	switch {
	case s[0] == "apply":
		e.Action = ActionApplyYAML
		return e
	case s[0] == "namespaces" && len(s) == 3 && s[2] == "portforward":
		e.Action, e.Namespace, e.Resource = ActionPortForward, s[1], "pods"
		return e
	case s[0] == "namespaces" && len(s) >= 4:
		e.Namespace, e.Resource, e.Name, sub = s[1], s[2], s[3], s[4:]
	case s[0] == "cluster" && len(s) >= 3:
		e.Resource, e.Name, sub = s[1], s[2], s[3:]
	case s[0] == "nodes" && len(s) >= 3:
		e.Resource, e.Name, sub = "nodes", s[1], s[2:3]
	case s[0] == "rollouts" && len(s) >= 4:
		e.APIGroup, e.Resource, e.Namespace, e.Name, sub = "argoproj.io", "rollouts", s[1], s[2], s[3:]
	case s[0] == "helm" && len(s) >= 4 && s[1] == "releases":
		e.Resource, e.Namespace, e.Name, sub = "helm/releases", s[2], s[3], s[4:]
	case s[0] == "gitops" && len(s) >= 5 && s[1] == "providers" && s[2] == "apps":
		e.Resource, e.Namespace, e.Name, sub = "gitops/apps", s[3], s[4], s[5:]
	case len(s) == 3 && s[2] == "metadata":
		// A cluster-scoped object's labels and annotations.
		e.Resource, e.Name = s[0], s[1]
	default:
		return e
	}
	// The generic routes take a kind's API group in the query; "_core" is the core group's.
	if g := query.Get("group"); e.APIGroup == "" && g != "" && g != "_core" {
		e.APIGroup = g
	}
	if len(sub) == 0 {
		return e
	}
	verb := sub[len(sub)-1]
	switch {
	case verb == "drain" && method == http.MethodDelete:
		e.Action = "cancel_drain"
	case sub[0] == "taint" && method == http.MethodDelete:
		e.Action = "untaint"
	case verb == "upload" && query.Get("check") == "true":
		// Whether a file could be uploaded, with no file.
		e.Action = "upload_check"
	default:
		if a, ok := verbs[verb]; ok {
			e.Action = a
		}
	}
	return e
}
