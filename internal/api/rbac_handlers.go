// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// HTTP handlers for the RBAC questions in internal/rbac: what a subject may
// do (the access matrix), who may do something, and the cluster's roles and
// bindings. Each reads RBAC objects with the request's clients and keeps
// its answer for a short time.

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/kubeglass/kubeglass/internal/rbac"
	"github.com/kubeglass/kubeglass/internal/util"
)

// rbacCacheEntry holds a cached RBAC result with an expiration timestamp.
//
// Cache eviction strategy:
//   - TTL-based: Each entry expires after rbacCacheTTL (30 seconds). Expired
//     entries are lazily evicted on read (getRBACCache) and periodically by
//     the background cleanup goroutine (StartRBACCacheCleanup, every 1 minute).
//   - Size-based: When rbacCacheMaxEntries (500) is reached, all expired entries
//     are purged first. If still over capacity, the oldest 25% of entries by
//     expiresAt are evicted (LRU-like quartile eviction) to avoid a
//     thundering-herd caused by clearing the entire cache at once.
//   - Type-safety: rbacCacheGet uses Go generics to detect and evict type-
//     mismatched entries (e.g., corrupted by a bug) with a logged warning.
type rbacCacheEntry struct {
	data      any
	expiresAt time.Time
}

// rbacCacheGet retrieves a typed value from the RBAC cache. If the cached
// value exists but has the wrong type, it is evicted and a warning is logged.
// This gives type-safe cache access using Go generics, replacing bare
// type assertions that silently ignored mismatches.
func rbacCacheGet[T any](h *Handler, key string) (T, bool) {
	var zero T
	raw, ok := h.getRBACCache(key)
	if !ok {
		return zero, false
	}
	typed, ok := raw.(T)
	if !ok {
		// Type mismatch - cache entry is corrupt; evict and warn.
		h.rbacCacheMu.Lock()
		delete(h.rbacCacheEntries, key)
		h.rbacCacheMu.Unlock()
		h.logger.Warn().
			Str("cache_key", key).
			Msg("RBAC cache type mismatch - evicted corrupt entry")
		return zero, false
	}
	return typed, true
}

// rbacCacheMaxEntries is the maximum number of entries allowed in the RBAC
// cache. When this limit is exceeded, all expired entries are purged and if
// the cache is still full the entire cache is cleared to bound memory.
const rbacCacheMaxEntries = 500

// rbacCacheTTL is how long an RBAC answer is reused. It is short so a
// binding made on the Access page shows in the matrix at its next refresh.
const rbacCacheTTL = 30 * time.Second

// StartRBACCacheCleanup starts the periodic cleanup goroutine for the RBAC
// cache, which exits when stopCh is closed, so the caller controls its
// lifecycle. NewHandler sets stopCh already; passing it here makes the
// dependency explicit at the call site.
func (h *Handler) StartRBACCacheCleanup(stopCh <-chan struct{}) {
	if stopCh != nil {
		h.stopCh = stopCh
	}
	util.SafeGoNamed("rbac-cache-cleanup", func() {
		ticker := time.NewTicker(1 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				h.evictExpiredRBACCache()
			}
		}
	})
}

// getRBACCache checks the RBAC cache for a valid (non-expired) entry.
func (h *Handler) getRBACCache(key string) (any, bool) {
	h.rbacCacheMu.Lock()
	defer h.rbacCacheMu.Unlock()

	entry, ok := h.rbacCacheEntries[key]
	if !ok {
		return nil, false
	}
	if time.Now().After(entry.expiresAt) {
		delete(h.rbacCacheEntries, key)
		return nil, false
	}
	return entry.data, true
}

// setRBACCache stores a value in the RBAC cache with the default TTL.
// It enforces the maximum cache size by evicting expired entries and, if
// still over capacity, evicting the oldest 25% of entries by expiresAt.
func (h *Handler) setRBACCache(key string, data any) {
	h.rbacCacheMu.Lock()
	defer h.rbacCacheMu.Unlock()

	// Check if we're over the limit - if so, evict expired entries.
	if len(h.rbacCacheEntries) >= rbacCacheMaxEntries {
		now := time.Now()
		for k, v := range h.rbacCacheEntries {
			if now.After(v.expiresAt) {
				delete(h.rbacCacheEntries, k)
			}
		}
	}
	// If still over the limit after expired-entry eviction, evict the
	// oldest 25% of entries by expiresAt to avoid a thundering-herd
	// caused by clearing the entire cache at once.
	if len(h.rbacCacheEntries) >= rbacCacheMaxEntries {
		n := len(h.rbacCacheEntries)
		toEvict := n / 4
		if toEvict == 0 {
			toEvict = 1
		}
		// Collect all keys with their expiration times.
		type kv struct {
			key       string
			expiresAt time.Time
		}
		entries := make([]kv, 0, n)
		for k, v := range h.rbacCacheEntries {
			entries = append(entries, kv{key: k, expiresAt: v.expiresAt})
		}
		// Sort by expiresAt ascending (oldest first).
		sort.Slice(entries, func(i, j int) bool {
			return entries[i].expiresAt.Before(entries[j].expiresAt)
		})
		for i := 0; i < toEvict && i < len(entries); i++ {
			delete(h.rbacCacheEntries, entries[i].key)
		}
	}
	h.rbacCacheEntries[key] = &rbacCacheEntry{data: data, expiresAt: time.Now().Add(rbacCacheTTL)}
}

// evictExpiredRBACCache removes all expired entries from the RBAC cache.
func (h *Handler) evictExpiredRBACCache() {
	h.rbacCacheMu.Lock()
	defer h.rbacCacheMu.Unlock()
	now := time.Now()
	for k, v := range h.rbacCacheEntries {
		if now.After(v.expiresAt) {
			delete(h.rbacCacheEntries, k)
		}
	}
}

// handleGetAccessMatrix returns what a subject may do, worked out from the
// roles and bindings of the request's cluster, read as the signed-in user.
//
// GET /api/v1/rbac/matrix/{subject}?kind=User|Group|ServiceAccount&group=&namespace=
//
// A service account is named system:serviceaccount:<namespace>:<name>.
// Bindings to the groups every authenticated subject is in count, and so
// do those to each group given. With a namespace, the rules are what the
// subject may do there.
//
// The API server applies the user's RBAC to each list it reads, so a user
// who may read some of them, such as the RoleBindings of their namespace,
// gets the answer they allow, which says which lists were refused. One who
// may read neither list of bindings gets a 403 with the API server's
// reasons.
func (h *Handler) handleGetAccessMatrix(w http.ResponseWriter, r *http.Request) {
	subject, err := rbac.ParseSubject(r.URL.Query().Get("kind"), r.PathValue("subject"))
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, err.Error())
		return
	}
	namespace := r.URL.Query().Get("namespace")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	groups := mergeUnique(rbac.ImpliedGroups(subject), r.URL.Query()["group"])

	cacheKey := rbacKey(h, r, append([]string{"access-matrix", subject.Kind, subject.Namespace, subject.Name, namespace}, groups...)...)
	if cached, ok := rbacCacheGet[*rbac.AccessMatrix](h, cacheKey); ok {
		writeJSON(w, http.StatusOK, Response{Data: cached})
		return
	}
	matrix, err := h.rbacFor(r).AccessMatrix(r.Context(), subject, groups, namespace)
	if err != nil {
		writeRBACReadError(w, r, err, "the bindings that say who has access here",
			fmt.Sprintf("failed to compute access matrix for %q", subject.Name))
		return
	}
	h.setRBACCache(cacheKey, matrix)
	writeJSON(w, http.StatusOK, Response{Data: matrix})
}

// rbacFor reads RBAC objects with the request's clients: the session's
// cluster, as the signed-in user.
func (h *Handler) rbacFor(r *http.Request) *rbac.Analyzer {
	return rbac.NewAnalyzer(h.kubeManager.Request(r.Context()).Clientset)
}

// rbacKey keys a cached RBAC answer by the cluster and identity it was read
// with, as well as the question.
func rbacKey(h *Handler, r *http.Request, parts ...string) string {
	c := h.kubeManager.Request(r.Context())
	return strings.Join(append([]string{c.Context, c.Identity()}, parts...), "\x00")
}

// mergeUnique appends the strings of b that a lacks.
func mergeUnique(a, b []string) []string {
	for _, s := range b {
		if !slices.Contains(a, s) {
			a = append(a, s)
		}
	}
	return a
}

// handleListRoles returns all Roles and ClusterRoles in the cluster.
//
// GET /api/v1/rbac/roles?kind=ClusterRole&search=admin
//
// Response: list of roles with their rules, labels, and aggregation information.
//
// The response includes the full policy rules for each role, which the frontend
// can use to render a detailed role inspector view.
func (h *Handler) handleListRoles(w http.ResponseWriter, r *http.Request) {
	if !requireRBACRead(w, r) {
		return
	}
	userID, _ := getUserFromContext(r)
	kindFilter := queryParam(r, "kind", "")
	searchFilter := queryParam(r, "search", "")

	h.logger.Debug().
		Str("user", userID).
		Str("kind_filter", kindFilter).
		Str("search_filter", searchFilter).
		Msg("Listing RBAC roles")

	// Check cache for the full roles list (filtering is applied after).
	rolesCacheKey := rbacKey(h, r, "roles")
	var roles []rbac.RoleInfo
	if cached, ok := rbacCacheGet[[]rbac.RoleInfo](h, rolesCacheKey); ok {
		roles = cached
		h.logger.Debug().Msg("RBAC roles served from cache")
	} else {
		var err error
		roles, err = h.rbacFor(r).ListRoles(r.Context())
		if err != nil {
			writeRBACReadError(w, r, err, "roles", "failed to list RBAC roles")
			return
		}
		h.setRBACCache(rolesCacheKey, roles)
	}

	// Apply kind and search filters.
	finalRoles := make([]rbac.RoleInfo, 0)
	for _, role := range roles {
		if kindFilter != "" && !util.ContainsIgnoreCase(role.Kind, kindFilter) {
			continue
		}
		if searchFilter != "" && !util.ContainsIgnoreCase(role.Name, searchFilter) {
			continue
		}
		finalRoles = append(finalRoles, role)
	}

	writeJSON(w, http.StatusOK, Response{
		Data: finalRoles,
		Meta: &ResponseMeta{Total: len(finalRoles)},
	})
}

// handleListBindings returns all RoleBindings and ClusterRoleBindings.
//
// GET /api/v1/rbac/bindings?kind=ClusterRoleBinding&namespace=default&search=admin
//
// Response: list of bindings with their subjects and role references.
func (h *Handler) handleListBindings(w http.ResponseWriter, r *http.Request) {
	if !requireRBACRead(w, r) {
		return
	}
	userID, _ := getUserFromContext(r)
	kindFilter := queryParam(r, "kind", "")
	nsFilter := queryParam(r, "namespace", "")
	searchFilter := queryParam(r, "search", "")

	h.logger.Debug().
		Str("user", userID).
		Str("kind_filter", kindFilter).
		Str("namespace_filter", nsFilter).
		Str("search_filter", searchFilter).
		Msg("Listing RBAC bindings")

	// Check cache for the full bindings list (filtering is applied after).
	bindingsCacheKey := rbacKey(h, r, "bindings")
	var bindings []rbac.RoleBindingInfo
	if cached, ok := rbacCacheGet[[]rbac.RoleBindingInfo](h, bindingsCacheKey); ok {
		bindings = cached
		h.logger.Debug().Msg("RBAC bindings served from cache")
	} else {
		var err error
		bindings, err = h.rbacFor(r).ListBindings(r.Context())
		if err != nil {
			writeRBACReadError(w, r, err, "bindings", "failed to list RBAC bindings")
			return
		}
		h.setRBACCache(bindingsCacheKey, bindings)
	}

	// Apply filters.
	finalBindings := make([]rbac.RoleBindingInfo, 0)
	for _, binding := range bindings {
		// Apply kind filter.
		if kindFilter != "" && !util.ContainsIgnoreCase(binding.Kind, kindFilter) {
			continue
		}
		// Apply namespace filter (only for RoleBindings).
		if nsFilter != "" && binding.Namespace != "" && !util.ContainsIgnoreCase(binding.Namespace, nsFilter) {
			continue
		}
		// Apply search filter.
		if searchFilter != "" && !util.ContainsIgnoreCase(binding.Name, searchFilter) {
			continue
		}
		finalBindings = append(finalBindings, binding)
	}

	writeJSON(w, http.StatusOK, Response{
		Data: finalBindings,
		Meta: &ResponseMeta{Total: len(finalBindings)},
	})
}

// writeRBACReadError answers a request whose roles or bindings couldn't be
// read. When the API server refused them, as it does for users who may
// not read RBAC objects (the view role among them), it is a 403 that says
// what they may not list and gives the API server's reasons. Another
// answer from the API server, such as a timeout, is the one
// formatResourceError gives for the list that failed; a cluster that
// didn't answer is a 502, and anything else a 500 saying failed.
func writeRBACReadError(w http.ResponseWriter, r *http.Request, err error, what, failed string) {
	if apierrors.IsForbidden(err) {
		writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"your Kubernetes permissions do not allow listing "+what, err.Error())
		return
	}
	var status apierrors.APIStatus
	if errors.As(err, &status) {
		resource := "rbac"
		if le := (*rbac.ListError)(nil); errors.As(err, &le) {
			resource = strings.ToLower(le.Kind)
		}
		formatResourceError(w, r, err, resource, "")
		return
	}
	if _, ok := credentialsFailed(err); ok || isNetworkError(err) {
		writeNoAnswer(w, r, err)
		return
	}
	writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, failed, err.Error())
}

// requireRBACRead answers 403 unless the user may list every role and
// binding in the cluster, which each of these answers reads.
func requireRBACRead(w http.ResponseWriter, r *http.Request) bool {
	for _, res := range []string{"clusterroles", "clusterrolebindings", "roles", "rolebindings"} {
		if !requireAccess(w, r, "list", "rbac.authorization.k8s.io", res, "") {
			return false
		}
	}
	return true
}
