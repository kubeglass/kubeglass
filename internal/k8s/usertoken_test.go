// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// tokenAPIServer is an API server that knows one token and answers
// SelfSubjectReviews for it. It records the credentials each request used.
type tokenAPIServer struct {
	token       string
	user        string
	noReview    bool // like an API server older than 1.28
	mu          sync.Mutex
	authHeaders []string
	impersonate []string
}

func (f *tokenAPIServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.authHeaders = append(f.authHeaders, r.Header.Get("Authorization"))
	f.impersonate = append(f.impersonate, r.Header.Get("Impersonate-User"))
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.Header.Get("Authorization") != "Bearer "+f.token {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Failure", Reason: metav1.StatusReasonUnauthorized, Code: http.StatusUnauthorized})
		return
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/selfsubjectreviews"):
		if f.noReview {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Failure", Reason: metav1.StatusReasonNotFound, Code: http.StatusNotFound})
			return
		}
		review := authenticationv1.SelfSubjectReview{
			TypeMeta: metav1.TypeMeta{Kind: "SelfSubjectReview", APIVersion: "authentication.k8s.io/v1"},
			Status:   authenticationv1.SelfSubjectReviewStatus{UserInfo: authenticationv1.UserInfo{Username: f.user, Groups: []string{"system:authenticated", "devs"}}},
		}
		_ = json.NewEncoder(w).Encode(review)
	default:
		_, _ = w.Write([]byte(`{"kind":"SelfSubjectAccessReview","apiVersion":"authorization.k8s.io/v1","status":{"allowed":true}}`))
	}
}

func tokenManager(t *testing.T, f *tokenAPIServer) *KubeManager {
	t.Helper()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	km := testManager()
	// KubeGlass's own credentials, which must never go out with a token request.
	km.restConfig = &rest.Config{
		Host:          srv.URL,
		BearerToken:   "kubeglass-own-token",
		ContentConfig: rest.ContentConfig{ContentType: "application/json"},
	}
	return km
}

func TestReviewToken(t *testing.T) {
	f := &tokenAPIServer{token: "pasted-token", user: "system:serviceaccount:team-a:viewer"}
	km := tokenManager(t, f)

	id, err := km.ReviewToken(context.Background(), "pasted-token")
	if err != nil {
		t.Fatal(err)
	}
	if id.User != f.user || id.Cluster != "test-context" || len(id.Groups) != 2 {
		t.Errorf("identity = %+v", id)
	}

	_, err = km.ReviewToken(context.Background(), "wrong-token")
	if !apierrors.IsUnauthorized(err) {
		t.Errorf("a token the API server refuses: err = %v, want Unauthorized", err)
	}
	for _, h := range f.authHeaders {
		if strings.Contains(h, "kubeglass-own-token") {
			t.Fatalf("KubeGlass's own token was sent: %q", h)
		}
	}
}

func TestReviewToken_OldAPIServer(t *testing.T) {
	f := &tokenAPIServer{token: "pasted-token", noReview: true}
	km := tokenManager(t, f)
	id, err := km.ReviewToken(context.Background(), "pasted-token")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(id.User, "token:") || strings.Contains(id.User, "pasted") {
		t.Errorf("user = %q, want a name made from the token's hash", id.User)
	}
}

func TestClientsActingAs_UserTokenIsPassedThrough(t *testing.T) {
	f := &tokenAPIServer{token: "pasted-token", user: "jane"}
	km := tokenManager(t, f)
	ctx := WithUserToken(context.Background(), "pasted-token", "test-context")

	c, err := km.ClientsActingAs(ctx, "", "jane", []string{"devs"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Config.BearerToken != "pasted-token" || c.Config.Impersonate.UserName != "" {
		t.Errorf("config = token %q, impersonating %q; want the pasted token and no impersonation", c.Config.BearerToken, c.Config.Impersonate.UserName)
	}
	if c.Identity() == "" {
		t.Error("token clients must not look like KubeGlass's own")
	}
	if _, err := c.Clientset.AuthenticationV1().SelfSubjectReviews().Create(ctx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	last := f.authHeaders[len(f.authHeaders)-1]
	f.mu.Unlock()
	if last != "Bearer pasted-token" {
		t.Errorf("Authorization = %q, want the pasted token", last)
	}

	// Act As sends the token and the impersonation headers, so the API
	// server judges whether jane may impersonate.
	as, err := km.ClientsActingAs(ctx, "", "jane", nil, "bob", []string{"viewers"})
	if err != nil {
		t.Fatal(err)
	}
	if as.Config.BearerToken != "pasted-token" || as.Config.Impersonate.UserName != "bob" || as.User != "bob" {
		t.Errorf("Act As config = %+v", as.Config.Impersonate)
	}
	if _, err := km.ClientsActingAs(ctx, "", "jane", nil, "local-user", nil); !errors.Is(err, ErrActAsForbidden) {
		t.Errorf("acting as local-user: err = %v", err)
	}
}

func TestClientsActingAs_UserTokenMarksActAs(t *testing.T) {
	f := &tokenAPIServer{token: "pasted-token", user: "jane"}
	km := tokenManager(t, f)
	ctx := WithUserToken(context.Background(), "pasted-token", "test-context")

	own, err := km.ClientsActingAs(ctx, "", "jane", []string{"devs"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if own.ActAs {
		t.Error("the token's own clients are marked as Act As")
	}
	as, err := km.ClientsActingAs(ctx, "", "jane", []string{"devs"}, "bob", []string{"viewers"})
	if err != nil {
		t.Fatal(err)
	}
	if as.User != "bob" || !as.ActAs {
		t.Errorf("acting as %q (Act As %v), want bob by Act As", as.User, as.ActAs)
	}
	// The marked clients are a copy: the cached ones stay unmarked.
	cached, err := km.clientsWithToken("", userToken{token: "pasted-token", cluster: "test-context"}, "jane", []string{"devs"}, "bob", []string{"viewers"})
	if err != nil {
		t.Fatal(err)
	}
	if cached.ActAs {
		t.Error("the cached clients acting as bob are marked as Act As")
	}
	if own, err = km.ClientsActingAs(ctx, "", "jane", []string{"devs"}, "", nil); err != nil {
		t.Fatal(err)
	}
	if own.ActAs {
		t.Error("the token's own clients are marked as Act As after an Act As request")
	}
}

func TestClientsActingAs_UserTokenStaysOnItsCluster(t *testing.T) {
	f := &tokenAPIServer{token: "pasted-token", user: "jane"}
	km := tokenManager(t, f)
	ctx := WithUserToken(context.Background(), "pasted-token", "test-context")
	if _, err := km.ClientsActingAs(ctx, "other-cluster", "jane", nil, "", nil); !errors.Is(err, ErrTokenForOtherCluster) {
		t.Fatalf("err = %v, want ErrTokenForOtherCluster", err)
	}
}

// twoTokenAPIServer knows several tokens. It answers SelfSubjectAccessReviews
// for impersonation from mayImpersonate and refuses everything else, so a
// list served to an Act As client can only come from KubeGlass's cache.
type twoTokenAPIServer struct {
	users          map[string]string // token -> user
	mayImpersonate map[string]bool   // user -> may impersonate anyone
	mu             sync.Mutex
	reviews        []string
}

func (f *twoTokenAPIServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	user, ok := f.users[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
	if !ok {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Failure", Reason: metav1.StatusReasonUnauthorized, Code: http.StatusUnauthorized})
		return
	}
	if strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") {
		var review authorizationv1.SelfSubjectAccessReview
		_ = json.NewDecoder(r.Body).Decode(&review)
		attrs := review.Spec.ResourceAttributes
		f.mu.Lock()
		f.reviews = append(f.reviews, user+" "+r.Header.Get("Impersonate-User")+" "+attrs.Verb+" "+attrs.Resource+"/"+attrs.Name)
		f.mu.Unlock()
		review.Status.Allowed = attrs.Verb != "impersonate" || f.mayImpersonate[user]
		_ = json.NewEncoder(w).Encode(&review)
		return
	}
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(metav1.Status{TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}, Status: "Failure", Reason: metav1.StatusReasonForbidden, Code: http.StatusForbidden})
}

func TestClientsActingAs_TokenUserMayNotReadAnotherTokensCache(t *testing.T) {
	f := &twoTokenAPIServer{
		users:          map[string]string{"alice-token-h1": "alice", "bob-token-h1": "bob", "carol-token-h1": "carol"},
		mayImpersonate: map[string]bool{"carol": true},
	}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	km := testManager()
	km.restConfig = &rest.Config{Host: srv.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}
	groups := []string{"devs", "system:authenticated"}

	// Alice lists pods with her own token; the cache now holds her list.
	alice, err := km.ClientsActingAs(WithUserToken(context.Background(), "alice-token-h1", "test-context"), "", "alice", groups, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	seed := *alice
	seed.Clientset = fake.NewClientset(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "team-a", Name: "alice-secret-pod"}})
	lc := NewListCache()
	if objs, ok := lc.List(context.Background(), &seed, podsGVR, "", nil, nil); !ok || len(objs) != 1 {
		t.Fatalf("seeding alice's cache: ok=%v objs=%d", ok, len(objs))
	}

	// Bob may not impersonate: acting as Alice is refused before any clients exist.
	_, err = km.ClientsActingAs(WithUserToken(context.Background(), "bob-token-h1", "test-context"), "", "bob", groups, "alice", groups)
	if !errors.Is(err, ErrActAsForbidden) {
		t.Fatalf("bob acting as alice: err = %v, want ErrActAsForbidden", err)
	}
	f.mu.Lock()
	reviews := slices.Clone(f.reviews)
	f.mu.Unlock()
	if len(reviews) == 0 || reviews[0] != "bob  impersonate users/alice" {
		t.Errorf("reviews = %q, want bob's own token asking whether it may impersonate alice", reviews)
	}

	// Carol may impersonate, but her clients acting as Alice still have
	// their own cache entries: what Alice's token listed isn't Carol's.
	carol, err := km.ClientsActingAs(WithUserToken(context.Background(), "carol-token-h1", "test-context"), "", "carol", groups, "alice", groups)
	if err != nil {
		t.Fatal(err)
	}
	if carol.Identity() == alice.Identity() {
		t.Fatal("two tokens acting as one identity share cache keys")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if objs, ok := lc.List(ctx, carol, podsGVR, "", nil, nil); ok {
		t.Errorf("carol acting as alice got alice's cached list: %v", names(objs))
	}
}

func TestClientsWithToken_NeverSharesKubeGlassCache(t *testing.T) {
	// API servers older than 1.28 name the user after the token and give no
	// groups. Those clients must not look like KubeGlass's own, nor like
	// the ones ReviewToken made with no user.
	f := &tokenAPIServer{token: "old-server-token-h1", noReview: true}
	km := tokenManager(t, f)
	id, err := km.ReviewToken(context.Background(), "old-server-token-h1")
	if err != nil {
		t.Fatal(err)
	}
	c, err := km.ClientsActingAs(WithUserToken(context.Background(), "old-server-token-h1", id.Cluster), "", id.User, id.Groups, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.User != id.User || c.Identity() == "" {
		t.Errorf("clients user %q identity %q; want %q and a non-empty identity", c.User, c.Identity(), id.User)
	}
}
