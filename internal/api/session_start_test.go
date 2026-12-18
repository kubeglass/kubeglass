// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// restartedServer is twoClusters as a server that just started: no
// sessions, and the start check the server sets. A tab's request names its
// session (sid) and the cluster it shows (tab).
func restartedServer(t *testing.T) (send func(sid, tab string, ctx func(context.Context) context.Context) *httptest.ResponseRecorder, h *Handler, reg *session.Registry) {
	t.Helper()
	router, h, _, reg := twoClusters(t)
	reg.SetStartCheck(SessionStartCheck(h.kubeManager))
	send = func(sid, tab string, ctx func(context.Context) context.Context) *httptest.ResponseRecorder {
		req := namedRequest(http.MethodGet, "/api/v1/objects/_core/v1/configmaps?namespace=default", sid, "")
		if tab != "" {
			req.Header.Set(middleware.HeaderContext, tab)
		}
		if ctx != nil {
			req = req.WithContext(ctx(req.Context()))
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	return send, h, reg
}

// After a restart (or a dropped session), a tab that names its cluster
// comes back on it, not on the default one. Local mode: any context in the
// kubeconfig.
func TestSessionStart_TabComesBackOnItsCluster(t *testing.T) {
	t.Parallel()
	send, _, reg := restartedServer(t)

	rec := send("tab-prod", "other-context", nil)
	requireStatus(t, rec, http.StatusOK)
	if got := rec.Header().Get("X-Test-Clients-For"); got != "other-context" {
		t.Errorf("clients for %q, want other-context", got)
	}
	if sc, ok := reg.GetSession("tab-prod"); !ok || sc.Context() != "other-context" {
		t.Errorf("the session is on %v, want other-context", sc)
	}
	// A tab on the default cluster, and one that names none, start there.
	for _, tab := range []string{"test-context", ""} {
		requireStatus(t, send("tab-"+tab, tab, nil), http.StatusOK)
		if sc, _ := reg.GetSession("tab-" + tab); sc == nil || sc.Context() != "test-context" {
			t.Errorf("tab %q: session on %v, want test-context", tab, sc)
		}
	}
}

// A session that exists and is on another cluster is left there: the
// request is refused (409) and the tab moves to the session's cluster.
func TestSessionStart_ExistingSessionElsewhereStillConflicts(t *testing.T) {
	t.Parallel()
	send, _, reg := restartedServer(t)
	requireStatus(t, send("tab-1", "", nil), http.StatusOK)
	requireStatus(t, send("tab-1", "other-context", nil), http.StatusConflict)
	if sc, _ := reg.GetSession("tab-1"); sc == nil || sc.Context() != "test-context" {
		t.Errorf("the session moved to %v", sc)
	}
}

// Otherwise a new session starts on the default cluster as before, and the
// tab is told to follow it (409): a cluster that isn't in the kubeconfig,
// a name that isn't a context's, a pasted token's other cluster, and in a
// cluster (KubeGlass's own is the only one), any other.
func TestSessionStart_ClusterTheTabMayNotUse(t *testing.T) {
	t.Parallel()
	token := func(ctx context.Context) context.Context { return k8s.WithUserToken(ctx, "secret", "test-context") }
	for _, tc := range []struct {
		name, tab string
		ctx       func(context.Context) context.Context
		inCluster bool
	}{
		{name: "not in the kubeconfig", tab: "gone-context"},
		{name: "not a context name", tab: strings.Repeat("a", 254)},
		{name: "a token for another cluster", tab: "other-context", ctx: token},
		{name: "in a cluster", tab: "other-context", inCluster: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			send, h, reg := restartedServer(t)
			k8s.SetInClusterForTest(h.kubeManager, tc.inCluster)
			requireStatus(t, send("tab-x", tc.tab, tc.ctx), http.StatusConflict)
			if sc, _ := reg.GetSession("tab-x"); sc == nil || sc.Context() != "test-context" {
				t.Errorf("session on %v, want the default test-context", sc)
			}
		})
	}
}

// A socket names its tab's cluster in ctx=, and starts its session there
// the same way.
func TestSessionStart_SocketComesBackOnItsCluster(t *testing.T) {
	t.Parallel()
	_, h, _, reg := twoClusters(t)
	reg.SetStartCheck(SessionStartCheck(h.kubeManager))
	var clientsFor string
	chain := middleware.Chain(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c := k8s.ClientsFrom(r.Context()); c != nil {
			clientsFor = c.Context
		}
	}), session.WebSocketMiddleware(reg), ClientsMiddleware(h.kubeManager, reg))
	req := httptest.NewRequest(http.MethodGet, "/ws/watch?resource=configmaps&sid=tab-ws&ctx=other-context", nil)
	req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, "local-user"))
	chain.ServeHTTP(httptest.NewRecorder(), req)
	if clientsFor != "other-context" {
		t.Errorf("the socket's clients are for %q, want other-context", clientsFor)
	}
	if sc, _ := reg.GetSession("tab-ws"); sc == nil || sc.Context() != "other-context" {
		t.Errorf("session on %v, want other-context", sc)
	}
}
