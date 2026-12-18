// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// twoClusters is a router whose default cluster (test-context) and
// other-context each hold a ConfigMap default/web, labeled with the
// cluster's name, behind the session and clients middleware.
func twoClusters(t *testing.T) (http.Handler, *Handler, *fakedynamic.FakeDynamicClient, *session.Registry) {
	t.Helper()
	cm := func(cluster string) *corev1.ConfigMap {
		return &corev1.ConfigMap{
			TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"},
			ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "web", Labels: map[string]string{"cluster": cluster}},
		}
	}
	h := testAPIHandler(t, cm("test-context"))
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	other := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{{Version: "v1", Resource: "configmaps"}: "ConfigMapList"}, cm("other-context"))
	k8s.RegisterTestClusterClient(h.kubeManager, "test-context", fake.NewClientset(cm("test-context")), nil)
	k8s.RegisterTestClusterClient(h.kubeManager, "other-context", fake.NewClientset(cm("other-context")), other)
	reg := session.NewRegistry(h.kubeManager, "test-context")
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	// Records the cluster each request's clients are for, as the audit log does.
	seen := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c := k8s.ClientsFrom(r.Context()); c != nil {
			w.Header().Set("X-Test-Clients-For", c.Context)
		}
		mux.ServeHTTP(w, r)
	})
	return middleware.Chain(seen, session.Middleware(reg), ClientsMiddleware(h.kubeManager, reg)), h, other, reg
}

func namedRequest(method, path, sid, cluster string) *http.Request {
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("X-Session-ID", sid)
	if cluster != "" {
		req.Header.Set(middleware.HeaderCluster, cluster)
	}
	return req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, "local-user"))
}

// A request that names a cluster acts on that cluster, and the session
// stays on its own.
func TestNamedCluster_RequestActsOnTheClusterItNames(t *testing.T) {
	t.Parallel()
	router, _, _, reg := twoClusters(t)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, namedRequest(http.MethodGet, "/api/v1/namespaces/default/pods", "tab-1", "other-context"))
	if got := rec.Header().Get("X-Test-Clients-For"); got != "other-context" {
		t.Errorf("clients for %q, want other-context", got)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, namedRequest(http.MethodGet, "/api/v1/namespaces/default/pods", "tab-1", ""))
	if got := rec.Header().Get("X-Test-Clients-For"); got != "test-context" {
		t.Errorf("without a named cluster: clients for %q, want the session's test-context", got)
	}
	if sc, ok := reg.GetSession("tab-1"); !ok || sc.Context() != "test-context" {
		t.Errorf("the session is on %v, want it to stay on test-context", sc)
	}
}

// A delete from a row of another cluster deletes that cluster's object and
// leaves the same-named one in the session's cluster alone.
func TestNamedCluster_DeleteReachesOnlyThatCluster(t *testing.T) {
	t.Parallel()
	router, h, other, _ := twoClusters(t)
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, namedRequest(http.MethodDelete, "/api/v1/namespaces/default/configmaps/web", "tab-1", "other-context"))
	requireStatus(t, rec, http.StatusOK)

	if _, err := other.Resource(gvr).Namespace("default").Get(context.Background(), "web", metav1.GetOptions{}); err == nil {
		t.Error("other-context still has default/web after deleting it there")
	}
	own := h.kubeManager.Request(context.Background()).Dynamic
	if _, err := own.Resource(gvr).Namespace("default").Get(context.Background(), "web", metav1.GetOptions{}); err != nil {
		t.Errorf("the session's cluster lost default/web: %v", err)
	}
}

// A cluster that isn't in the kubeconfig is an error, never the session's
// cluster instead.
func TestNamedCluster_UnknownClusterIsAnError(t *testing.T) {
	t.Parallel()
	router, h, _, _ := twoClusters(t)
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, namedRequest(http.MethodDelete, "/api/v1/namespaces/default/configmaps/web", "tab-1", "gone-context"))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404: %s", rec.Code, rec.Body.String())
	}
	own := h.kubeManager.Request(context.Background()).Dynamic
	if _, err := own.Resource(gvr).Namespace("default").Get(context.Background(), "web", metav1.GetOptions{}); err != nil {
		t.Errorf("a request for an unknown cluster deleted the session's default/web: %v", err)
	}

	rec = httptest.NewRecorder()
	// A name with a newline in it, which no header carries as it is.
	router.ServeHTTP(rec, namedRequest(http.MethodGet, "/api/v1/namespaces/default/pods", "tab-1", "UTF-8''bad%0Aname"))
	if rec.Code != http.StatusBadRequest {
		t.Errorf("an invalid cluster name: status = %d, want 400", rec.Code)
	}
}

// A request that names its session's cluster, after that cluster left the
// kubeconfig, is an error: it doesn't fall back to the default cluster as a
// request that names none does.
func TestNamedCluster_SessionsOwnClusterGoneIsAnError(t *testing.T) {
	t.Parallel()
	router, h, _, reg := twoClusters(t)
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	router.ServeHTTP(httptest.NewRecorder(), namedRequest(http.MethodGet, "/api/v1/namespaces/default/pods", "tab-gone", ""))
	if _, err := reg.SwitchContext("tab-gone", "other-context"); err != nil {
		t.Fatal(err)
	}
	k8s.UnregisterTestClusterClient(h.kubeManager, "other-context")

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, namedRequest(http.MethodDelete, "/api/v1/namespaces/default/configmaps/web", "tab-gone", "other-context"))
	if rec.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404: %s", rec.Code, rec.Body.String())
	}
	own := h.kubeManager.Request(context.Background()).Dynamic
	if _, err := own.Resource(gvr).Namespace("default").Get(context.Background(), "web", metav1.GetOptions{}); err != nil {
		t.Errorf("the default cluster lost default/web: %v", err)
	}
	if sc, ok := reg.GetSession("tab-gone"); !ok || sc.Context() != "other-context" {
		t.Errorf("the session moved to %v", sc)
	}
}

// A request says which cluster its tab shows. When the tab's session is on
// another (it was replaced, and the new one is on the default cluster), the
// request is refused with 409, as a WebSocket is closed with 4409, rather
// than run on the session's cluster.
func TestSessionContextMismatchIsRefused(t *testing.T) {
	t.Parallel()
	router, h, other, _ := twoClusters(t)
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	send := func(method, path, tab, named string) *httptest.ResponseRecorder {
		req := namedRequest(method, path, "tab-guard", named)
		if tab != "" {
			req.Header.Set("X-KubeGlass-Context", tab)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	rec := send(http.MethodDelete, "/api/v1/namespaces/default/configmaps/web", "other-context", "")
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", rec.Code, rec.Body.String())
	}
	var body struct{ Error, Message, Context string }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Error != "context_mismatch" || body.Context != "test-context" {
		t.Errorf("body = %s, want context_mismatch naming the session's test-context", rec.Body.String())
	}
	own := h.kubeManager.Request(context.Background()).Dynamic
	if _, err := own.Resource(gvr).Namespace("default").Get(context.Background(), "web", metav1.GetOptions{}); err != nil {
		t.Errorf("the refused delete ran on the session's cluster: %v", err)
	}
	// Naming a row's cluster doesn't change what the tab shows.
	if rec := send(http.MethodDelete, "/api/v1/namespaces/default/configmaps/web", "other-context", "other-context"); rec.Code != http.StatusConflict {
		t.Errorf("a named cluster from a tab on another cluster: status = %d, want 409", rec.Code)
	}
	if _, err := other.Resource(gvr).Namespace("default").Get(context.Background(), "web", metav1.GetOptions{}); err != nil {
		t.Errorf("the refused delete ran on the named cluster: %v", err)
	}

	// A tab that shows its session's cluster, or doesn't say, goes ahead.
	for _, tab := range []string{"test-context", ""} {
		if rec := send(http.MethodGet, "/api/v1/objects/_core/v1/configmaps?namespace=default", tab, ""); rec.Code != http.StatusOK {
			t.Errorf("tab on %q: status = %d, want 200", tab, rec.Code)
		}
	}
	// Switching is how a tab moves its session, so it isn't refused.
	if rec := send(http.MethodPut, "/api/v1/contexts/other-context/switch", "other-context", ""); rec.Code == http.StatusConflict {
		t.Errorf("a switch was refused: %s", rec.Body.String())
	}
}

// Signed in with a pasted token, a request naming another cluster gets the
// answer a session switched there gets: the token only goes to its own.
func TestNamedCluster_TokenForOtherCluster(t *testing.T) {
	t.Parallel()
	router, _, _, _ := twoClusters(t)
	req := namedRequest(http.MethodGet, "/api/v1/namespaces/default/pods", "tab-1", "other-context")
	req = req.WithContext(k8s.WithUserToken(req.Context(), "secret", "test-context"))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), ErrCodeTokenOtherCluster) {
		t.Fatalf("status = %d %s, want 403 %s", rec.Code, rec.Body.String(), ErrCodeTokenOtherCluster)
	}
}

// The Overview's other clusters say why a pasted token doesn't show them,
// rather than that their kubeconfig entry is broken.
func TestContextProblems_TokenForOtherCluster(t *testing.T) {
	t.Parallel()
	_, h, _, _ := twoClusters(t)
	ctx := k8s.WithUserToken(context.Background(), "secret", "test-context")
	got := h.contextProblems(ctx, "other-context")
	if got.Reachable || got.Error != k8s.ErrTokenForOtherCluster.Error() {
		t.Fatalf("entry = %+v, want unreachable with %q", got, k8s.ErrTokenForOtherCluster)
	}
	if got := noClientsText(context.Canceled, "no clients for this cluster"); got != "no clients for this cluster" {
		t.Errorf("other errors say %q", got)
	}
}

// A socket refused for a pasted token's cluster says so in its reason, the
// error code first, so the page needn't take every 4403 for missing RBAC.
func TestNamedCluster_SocketRefusalNamesTheCause(t *testing.T) {
	t.Parallel()
	router, _, _, _ := twoClusters(t)
	var code int
	var reason string
	refuser := middleware.WithWSRefuser(func(_ http.ResponseWriter, _ *http.Request, c int, r string) {
		code, reason = c, r
	})(router)
	req := namedRequest(http.MethodGet, "/ws/watch?resource=configmaps&cluster=other-context", "tab-1", "")
	req = req.WithContext(k8s.WithUserToken(req.Context(), "secret", "test-context"))
	refuser.ServeHTTP(httptest.NewRecorder(), req)
	if want := ErrCodeTokenOtherCluster + ": " + k8s.ErrTokenForOtherCluster.Error(); code != 4403 || !strings.HasPrefix(reason, want) {
		t.Errorf("refused with %d %q, want 4403 starting %q", code, reason, want)
	}
}

// Only WebSocket requests read the cluster from the query: an ordinary
// link with ?cluster= doesn't change where a request goes.
func TestRequestedCluster_QueryOnlyOnWebSockets(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		path, header, want string
	}{
		{"/api/v1/pods?cluster=b", "", ""},
		{"/ws/watch?cluster=b", "", "b"},
		{"/ws/watch?cluster=b", "a", "a"},
		{"/api/v1/pods", " a ", "a"},
	} {
		req := httptest.NewRequest(http.MethodGet, tt.path, nil)
		if tt.header != "" {
			req.Header.Set(middleware.HeaderCluster, tt.header)
		}
		if got := middleware.RequestedCluster(req); got != tt.want {
			t.Errorf("%s (header %q): %q, want %q", tt.path, tt.header, got, tt.want)
		}
	}
}

// A socket refused for its cluster is closed with a code the page can
// read, not answered with an HTTP error that shows up only as a failed
// connection.
func TestNamedCluster_SocketRefusalsAreCloseCodes(t *testing.T) {
	t.Parallel()
	router, _, _, _ := twoClusters(t)
	type refusal struct {
		code   int
		reason string
	}
	var got []refusal
	refuser := middleware.WithWSRefuser(func(_ http.ResponseWriter, _ *http.Request, code int, reason string) {
		got = append(got, refusal{code, reason})
	})(router)

	for _, tc := range []struct {
		cluster string
		code    int
	}{
		{"gone-context", 4404},
		{"bad\nname", 4400},
	} {
		got = nil
		req := namedRequest(http.MethodGet, "/ws/watch?resource=configmaps&cluster="+url.QueryEscape(tc.cluster), "tab-1", "")
		rec := httptest.NewRecorder()
		refuser.ServeHTTP(rec, req)
		if len(got) != 1 || got[0].code != tc.code || got[0].reason == "" {
			t.Errorf("%s: refusals %+v (HTTP %d), want one with code %d and a reason", tc.cluster, got, rec.Code, tc.code)
		}
	}
}

// Act As is the session's cluster's: a request that names another
// cluster reads and changes it as the user, one that names the session's
// own as the Act As identity.
func TestNamedCluster_ActAsCoversTheSessionsClusterOnly(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-named-other", &rest.Config{Host: "https://test-named-other.example.com"}); err != nil {
		t.Fatal(err)
	}
	reg := session.NewRegistry(h.kubeManager, "test-context")
	asWho := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c := k8s.ClientsFrom(r.Context()); c != nil {
			w.Header().Set("X-Test-As", c.Context+" as "+c.User)
		}
	})
	router := middleware.Chain(asWho, middleware.ImpersonationMiddleware, session.Middleware(reg), ClientsMiddleware(h.kubeManager, reg))
	for cluster, want := range map[string]string{
		"test-named-other": "test-named-other as ",
		"test-context":     "test-context as system:serviceaccount:shop:viewer",
	} {
		req := namedRequest(http.MethodGet, "/api/v1/namespaces/default/pods", "tab-act-as", cluster)
		req.Header.Set("X-Impersonate-User", "system:serviceaccount:shop:viewer")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if got := rec.Header().Get("X-Test-As"); got != want {
			t.Errorf("naming %s: clients for %q, want %q (%d %s)", cluster, got, want, rec.Code, rec.Body)
		}
	}
}

// A page about every cluster checks the session's cluster as the Act As
// identity and the others as the user, also when the request names one
// of the others, and keeps what it found per session's cluster: two
// sessions acting as one identity on different clusters see each other's
// clusters differently.
func TestEveryClusterClients_ActAsFollowsTheSessionsCluster(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	k8s.RegisterTestClusterClient(h.kubeManager, "test-context", fake.NewClientset(), nil)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-every-other", &rest.Config{Host: "https://test-every-other.example.com"}); err != nil {
		t.Fatal(err)
	}
	reg := session.NewRegistry(h.kubeManager, "test-context")
	asWho := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, name := range []string{"test-context", "test-every-other"} {
			c, err := everyClusterClients(r.Context(), h.kubeManager, name)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			w.Header().Add("X-Test-As", c.Context+" as "+c.User)
		}
		w.Header().Set("X-Test-Key", everyClusterIdentity(r.Context(), h.kubeManager))
	})
	router := middleware.Chain(asWho, middleware.ImpersonationMiddleware, session.Middleware(reg), ClientsMiddleware(h.kubeManager, reg))
	send := func(sid, named string) http.Header {
		req := namedRequest(http.MethodGet, "/api/v1/fleet/health", sid, named)
		req.Header.Set("X-Impersonate-User", "system:serviceaccount:shop:viewer")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Header()
	}

	named := send("tab-every-a", "test-every-other")
	if got, want := strings.Join(named.Values("X-Test-As"), ", "), "test-context as system:serviceaccount:shop:viewer, test-every-other as "; got != want {
		t.Errorf("naming another cluster: %q, want %q", got, want)
	}
	onA := send("tab-every-a", "").Get("X-Test-Key")
	send("tab-every-b", "")
	if _, err := reg.SwitchContext("tab-every-b", "test-every-other"); err != nil {
		t.Fatal(err)
	}
	onB := send("tab-every-b", "")
	if got, want := strings.Join(onB.Values("X-Test-As"), ", "), "test-context as , test-every-other as system:serviceaccount:shop:viewer"; got != want {
		t.Errorf("a session on test-every-other: %q, want %q", got, want)
	}
	if onA == onB.Get("X-Test-Key") {
		t.Error("sessions on different clusters, acting as one identity, share what they find")
	}
}
