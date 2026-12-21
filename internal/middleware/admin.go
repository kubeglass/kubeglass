// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
)

// adminRoute is a method and path prefix that only admins may use.
type adminRoute struct {
	methods []string
	prefix  string
}

// adminRoutes change state shared by every user of the server, or show data
// that spans users and clusters. Cluster resources are not listed:
// Kubernetes RBAC governs those.
var adminRoutes = []adminRoute{
	// Adding and removing clusters, including reading kubeconfig files from
	// the server's disk (/connect/directory).
	{[]string{http.MethodPost, http.MethodPut, http.MethodDelete}, "/api/v1/connect/"},
	// Runtime settings, and sending test alerts to the configured webhooks.
	{[]string{http.MethodPut}, "/api/v1/settings"},
	{[]string{http.MethodPost}, "/api/v1/settings/test-webhook"},
	// The extensions file, which every user's UI reads, and k9s's files on
	// the server's disk.
	{[]string{http.MethodPut}, "/api/v1/extensions/file"},
	{anyMethod, "/api/v1/extensions/k9s"},
	// Helm's chart repositories where KubeGlass runs, which every user's
	// catalog and Update available read: adding and removing one, and
	// updating their indexes.
	{[]string{http.MethodPost, http.MethodDelete}, "/api/v1/helm/repos"},
	// Every user's actions, and drift across all clusters, gathered with
	// KubeGlass's own identity.
	{anyMethod, "/api/v1/audit/"},
	{anyMethod, "/api/v1/drift/"},
	// Whether a newer KubeGlass is out and how this server was installed,
	// which only the people who can update it need.
	{anyMethod, "/api/v1/updates"},
}

// anyMethod makes a route admin-only whatever the request's method. A route
// whose GET needs an admin takes it: the router answers HEAD with the GET
// handler, so a list of methods would have to name HEAD too (a HEAD to the
// audit log once ran it for anyone and sent its ETag and length).
var anyMethod []string

// needsAdmin reports whether r targets an admin-only route.
func needsAdmin(r *http.Request) bool {
	for _, route := range adminRoutes {
		if strings.HasPrefix(r.URL.Path, route.prefix) && (route.methods == nil || slices.Contains(route.methods, r.Method)) {
			return true
		}
	}
	return false
}

// RequireAdmin rejects requests to admin-only routes from users isAdmin does
// not accept. It must run after AuthMiddleware so the user is known.
func RequireAdmin(isAdmin func(user string, groups []string) bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if needsAdmin(r) && !isAdmin(GetUserID(r.Context()), GetUserGroups(r.Context())) {
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]string{
					"error":   "admin_required",
					"message": "Only KubeGlass admins can do this. Ask an admin, or see admin_users and admin_groups in the configuration docs.",
				})
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
