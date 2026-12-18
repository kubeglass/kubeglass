// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// Requests must reach the API server as the signed-in user, so the user's
// own RBAC applies: reads, changes and commands in pods alike.
func TestRequestsImpersonateTheUser(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	seen := map[string]string{} // "METHOD path" -> Impersonate-User
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen[r.Method+" "+r.URL.Path] = r.Header.Get("Impersonate-User")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`))
	}))
	defer apiServer.Close()

	h := testAPIHandler(t, seededObjects()...)
	k8s.SetTestRESTConfig(h.kubeManager, &rest.Config{Host: apiServer.URL})
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	router := ClientsMiddleware(h.kubeManager, nil)(mux)

	tests := []struct {
		method, path, body, wantAPIPath string
	}{
		{"GET", "/api/v1/namespaces/default/pods", "", "/api/v1/namespaces/default/pods"},
		{"GET", "/api/v1/namespaces/default/deployments/web", "", "/apis/apps/v1/namespaces/default/deployments/web"},
		{"GET", "/api/v1/events", "", "/api/v1/events"},
		{"POST", "/api/v1/namespaces/default/cronjobs/nightly/trigger", "", "/apis/batch/v1/namespaces/default/cronjobs/nightly"},
		{"PATCH", "/api/v1/namespaces/default/pods/nginx/metadata", `{"labels":{"a":"b"}}`, "/api/v1/namespaces/default/pods/nginx"},
		{"POST", "/api/v1/namespaces/default/pods/nginx/debug", `{"image":"busybox"}`, "/api/v1/namespaces/default/pods/nginx"},
		{"GET", "/api/v1/namespaces/default/pods/nginx/files/download?container=nginx&path=/etc/hosts", "", "/api/v1/namespaces/default/pods/nginx/exec"},
		{"GET", "/api/v1/namespaces/default/pods/nginx/files?container=nginx&path=/", "", "/api/v1/namespaces/default/pods/nginx/exec"},
	}
	for _, tt := range tests {
		var body *strings.Reader
		if tt.body != "" {
			body = strings.NewReader(tt.body)
		} else {
			body = strings.NewReader("")
		}
		req := httptest.NewRequest(tt.method, tt.path, body)
		req.Header.Set("Content-Type", "application/json")
		ctx := context.WithValue(req.Context(), middleware.ContextKeyUserID, "alice")
		ctx = context.WithValue(ctx, middleware.ContextKeyUserGroups, []string{"devs"})
		router.ServeHTTP(httptest.NewRecorder(), req.WithContext(ctx))

		mu.Lock()
		var got string
		var reached bool
		for k, v := range seen {
			if strings.HasSuffix(k, " "+tt.wantAPIPath) {
				got, reached = v, true
			}
		}
		mu.Unlock()
		if !reached {
			t.Errorf("%s %s: never reached %s on the API server (saw %v)", tt.method, tt.path, tt.wantAPIPath, seen)
			continue
		}
		if got != "alice" {
			t.Errorf("%s %s: Impersonate-User = %q, want alice", tt.method, tt.path, got)
		}
	}
}

// Search reads as whoever the request acts as: the signed-in user, or their
// Act As identity. alice may list pods everywhere and impersonate bob; bob
// may list pods in team-b only.
func TestSearchFollowsActAs(t *testing.T) {
	t.Parallel()

	podList := func(items ...string) string {
		var pods []string
		for _, ns := range items {
			pods = append(pods, fmt.Sprintf(`{"metadata":{"name":"web-%s","namespace":"team-%s","uid":"uid-%s","resourceVersion":"1"}}`, ns, ns, ns))
		}
		return `{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[` + strings.Join(pods, ",") + `]}`
	}
	forbidden := `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"forbidden"}`

	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user := r.Header.Get("Impersonate-User")
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews"):
			body, _ := io.ReadAll(r.Body)
			obj, _, err := clientgoscheme.Codecs.UniversalDeserializer().Decode(body, nil, nil)
			review, ok := obj.(*authorizationv1.SelfSubjectAccessReview)
			if err != nil || !ok {
				http.Error(w, fmt.Sprint("decoding review: ", err), http.StatusBadRequest)
				return
			}
			review.APIVersion, review.Kind = "authorization.k8s.io/v1", "SelfSubjectAccessReview"
			attrs := review.Spec.ResourceAttributes
			review.Status.Allowed = user == "alice" && attrs.Verb == "impersonate" && attrs.Name == "bob"
			_ = json.NewEncoder(w).Encode(review)
		case r.URL.Query().Get("watch") == "true":
			// An empty watch: the informer has its list and watches again later.
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/api/v1/pods" && user == "alice":
			_, _ = io.WriteString(w, podList("a", "b"))
		case r.URL.Path == "/api/v1/namespaces/team-b/pods" && user == "bob":
			_, _ = io.WriteString(w, podList("b"))
		case strings.Contains(r.URL.Path, "/pods"):
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, forbidden)
		default:
			http.NotFound(w, r)
		}
	}))
	defer func() {
		// The informers keep connections open; drop them so Close returns.
		apiServer.CloseClientConnections()
		apiServer.Close()
	}()

	h := testAPIHandler(t)
	k8s.SetTestRESTConfig(h.kubeManager, &rest.Config{Host: apiServer.URL})
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	router := middleware.ImpersonationMiddleware(ClientsMiddleware(h.kubeManager, nil)(mux))

	search := func(actAs, namespace string) []string {
		t.Helper()
		body := fmt.Sprintf(`{"query":"web","namespace":%q}`, namespace)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/search", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if actAs != "" {
			req.Header.Set("X-Impersonate-User", actAs)
		}
		req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, "alice"))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		requireStatus(t, rec, http.StatusOK)
		var results []SearchResult
		decodeAPIResponse(t, rec, &results)
		names := []string{}
		for _, res := range results {
			if res.Resource != nil && res.Resource.Kind == "Pod" {
				names = append(names, res.Resource.Name)
			}
		}
		slices.Sort(names)
		return names
	}

	// A search leaves out a kind whose informer hasn't listed within
	// searchSyncWait, which a busy test run can take: ask until it has.
	until := func(actAs, namespace string, want []string) []string {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(50 * time.Millisecond) {
			if got := search(actAs, namespace); slices.Equal(got, want) || time.Now().After(deadline) {
				return got
			}
		}
	}
	if got := until("", "", []string{"web-a", "web-b"}); !slices.Equal(got, []string{"web-a", "web-b"}) {
		t.Errorf("as alice: got %v, want [web-a web-b]", got)
	}
	if got := search("bob", ""); len(got) != 0 {
		t.Errorf("acting as bob, every namespace: got %v, want nothing (bob can't list them all)", got)
	}
	if got := until("bob", "team-b", []string{"web-b"}); !slices.Equal(got, []string{"web-b"}) {
		t.Errorf("acting as bob in team-b: got %v, want [web-b]", got)
	}
}

// A change's records name the Act As identity where the request's clients
// act as it, the session's cluster, and only the user on another cluster.
func TestActorName_NamesActAsOnlyWhereTheClientsUseIt(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		user, clientsUser string
		actAs             bool
		want              string
	}{
		{"alice", "bob", true, "alice as bob"},
		{"alice", "alice", false, "alice"},
		{"local-user", "bob", true, "kubeglass as bob"},
		// Local mode on another cluster: KubeGlass's own credentials.
		{"local-user", "", false, "kubeglass"},
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/alertmanager/silences", nil)
		req.Header.Set("X-Impersonate-User", "bob")
		var got string
		ctx := k8s.WithClients(context.WithValue(req.Context(), middleware.ContextKeyUserID, tt.user), &k8s.Clients{Context: "other", User: tt.clientsUser, ActAs: tt.actAs})
		middleware.ImpersonationMiddleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			got = actorName(r)
		})).ServeHTTP(httptest.NewRecorder(), req.WithContext(ctx))
		if got != tt.want {
			t.Errorf("%s with clients as %q: %q, want %q", tt.user, tt.clientsUser, got, tt.want)
		}
	}
}

// Act As may name the signed-in user themselves with other groups. On a
// cluster the request names, other than the session's, the clients act as
// the user with their own groups, and the change records and permission
// checks are theirs; on the session's cluster they are the Act As
// identity's.
func TestActingAsYourselfAppliesOnTheSessionsClusterOnly(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var reviewedAs []string
	reviewing := func() *rest.Config {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var review authorizationv1.SelfSubjectAccessReview
			_ = json.NewDecoder(r.Body).Decode(&review)
			if review.Spec.ResourceAttributes != nil && review.Spec.ResourceAttributes.Verb == "get" {
				mu.Lock()
				reviewedAs = append(reviewedAs, r.Header.Get("Impersonate-User")+" "+strings.Join(r.Header.Values("Impersonate-Group"), ","))
				mu.Unlock()
			}
			review.APIVersion, review.Kind = "authorization.k8s.io/v1", "SelfSubjectAccessReview"
			review.Status.Allowed = true
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(review)
		}))
		t.Cleanup(srv.Close)
		return &rest.Config{Host: srv.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}
	}
	h := testAPIHandler(t)
	for _, name := range []string{"test-self-session", "test-self-other"} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, reviewing()); err != nil {
			t.Fatal(err)
		}
	}
	reg := session.NewRegistry(h.kubeManager, "test-self-session")
	type seen struct {
		actor, user, groups, canI, reviewedAs string
	}
	var got seen
	probe := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var groups []string
		got.actor = actorName(r)
		got.user, groups = requestUser(r)
		got.groups = strings.Join(groups, ",")
		h.handleCanI(w, r)
	})
	router := middleware.Chain(probe, middleware.ImpersonationMiddleware, session.Middleware(reg), ClientsMiddleware(h.kubeManager, reg))
	ask := func(cluster string) seen {
		t.Helper()
		got, reviewedAs = seen{}, nil
		// A namespace of its own, so no answer comes from the cache.
		req := httptest.NewRequest(http.MethodPost, "/api/v1/authz/can-i", strings.NewReader(`{"checks":[{"verb":"get","resource":"pods","namespace":"`+cluster+`"}]}`))
		req.Header.Set("X-Session-ID", "tab-self")
		req.Header.Set("X-Impersonate-User", "alice")
		req.Header.Set("X-Impersonate-Group", "g1")
		if cluster != "" {
			req.Header.Set(middleware.HeaderCluster, cluster)
		}
		ctx := context.WithValue(req.Context(), middleware.ContextKeyUserID, "alice")
		ctx = context.WithValue(ctx, middleware.ContextKeyUserGroups, []string{"devs"})
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req.WithContext(ctx))
		requireStatus(t, rec, http.StatusOK)
		var resp authzBatchResponse
		decodeAPIResponse(t, rec, &resp)
		got.canI = resp.User
		got.reviewedAs = strings.Join(reviewedAs, "; ")
		return got
	}

	if s, want := ask("test-self-other"), (seen{"alice", "alice", "devs", "alice", "alice devs"}); s != want {
		t.Errorf("naming another cluster: %+v, want %+v", s, want)
	}
	for _, cluster := range []string{"", "test-self-session"} {
		if s, want := ask(cluster), (seen{"alice as alice", "alice", "g1", "alice", "alice g1"}); s != want {
			t.Errorf("on the session's cluster (named %q): %+v, want %+v", cluster, s, want)
		}
	}
}
