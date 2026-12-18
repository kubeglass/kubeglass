// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/client-go/rest"
)

// fakeAuthorizer is an API server that answers SelfSubjectAccessReviews.
// allow decides each review from the impersonating user and the attributes.
type fakeAuthorizer struct {
	mu      sync.Mutex
	reviews []string
	allow   func(user string, attrs *authorizationv1.ResourceAttributes) bool
}

func (f *fakeAuthorizer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var review authorizationv1.SelfSubjectAccessReview
	if err := json.NewDecoder(r.Body).Decode(&review); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	user := r.Header.Get("Impersonate-User")
	attrs := review.Spec.ResourceAttributes
	f.mu.Lock()
	f.reviews = append(f.reviews, user+" "+attrs.Verb+" "+attrs.Resource+"/"+attrs.Name)
	f.mu.Unlock()
	review.Status.Allowed = f.allow(user, attrs)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(&review)
}

func actAsManager(t *testing.T, allow func(string, *authorizationv1.ResourceAttributes) bool) (*KubeManager, *fakeAuthorizer) {
	t.Helper()
	f := &fakeAuthorizer{allow: allow}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	km := testManager()
	// client-go may send protobuf; this fake only decodes JSON.
	km.restConfig = &rest.Config{Host: srv.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}
	return km, f
}

func TestClientsActingAs_NoActAs(t *testing.T) {
	km, f := actAsManager(t, func(string, *authorizationv1.ResourceAttributes) bool { return false })
	c, err := km.ClientsActingAs(context.Background(), "", "alice", []string{"devs"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Config.Impersonate.UserName != "alice" || c.ActAs {
		t.Errorf("impersonating %q (Act As %v), want alice herself", c.Config.Impersonate.UserName, c.ActAs)
	}
	if len(f.reviews) != 0 {
		t.Errorf("no review expected without Act As, got %v", f.reviews)
	}
}

func TestClientsActingAs_Allowed(t *testing.T) {
	km, f := actAsManager(t, func(user string, _ *authorizationv1.ResourceAttributes) bool { return user == "admin-allowed" })
	c, err := km.ClientsActingAs(context.Background(), "", "admin-allowed", nil, "bob", []string{"viewers"})
	if err != nil {
		t.Fatal(err)
	}
	if c.Config.Impersonate.UserName != "bob" || len(c.Config.Impersonate.Groups) != 1 || !c.ActAs {
		t.Errorf("impersonation = %+v (Act As %v), want bob in viewers by Act As", c.Config.Impersonate, c.ActAs)
	}
	// bob's own clients, which share the cache, aren't marked.
	if own, err := km.ClientsFor("", "bob", []string{"viewers"}); err != nil || own.ActAs {
		t.Errorf("bob's own clients: %+v, %v", own, err)
	}
	want := []string{"admin-allowed impersonate users/bob", "admin-allowed impersonate groups/viewers"}
	if len(f.reviews) != 2 || f.reviews[0] != want[0] || f.reviews[1] != want[1] {
		t.Errorf("reviews = %v, want %v", f.reviews, want)
	}

	// The result is cached.
	if _, err := km.ClientsActingAs(context.Background(), "", "admin-allowed", nil, "bob", []string{"viewers"}); err != nil {
		t.Fatal(err)
	}
	if len(f.reviews) != 2 {
		t.Errorf("expected the cached result to be reused, got %d reviews", len(f.reviews))
	}
}

func TestClientsActingAs_DeniedGroup(t *testing.T) {
	km, _ := actAsManager(t, func(_ string, attrs *authorizationv1.ResourceAttributes) bool {
		return attrs.Resource != "groups" || attrs.Name != "system:masters"
	})
	_, err := km.ClientsActingAs(context.Background(), "", "mallory", nil, "mallory", []string{"system:masters"})
	if !errors.Is(err, ErrActAsForbidden) {
		t.Fatalf("err = %v, want ErrActAsForbidden", err)
	}
}

func TestClientsActingAs_ServiceAccount(t *testing.T) {
	var got *authorizationv1.ResourceAttributes
	km, _ := actAsManager(t, func(_ string, attrs *authorizationv1.ResourceAttributes) bool {
		got = attrs
		return true
	})
	if _, err := km.ClientsActingAs(context.Background(), "", "carol", nil, "system:serviceaccount:apps:deployer", nil); err != nil {
		t.Fatal(err)
	}
	if got.Resource != "serviceaccounts" || got.Namespace != "apps" || got.Name != "deployer" {
		t.Errorf("checked %+v, want serviceaccounts apps/deployer", got)
	}
}

func TestClientsActingAs_LocalModeLeavesCheckToAPIServer(t *testing.T) {
	km, f := actAsManager(t, func(string, *authorizationv1.ResourceAttributes) bool { return false })
	c, err := km.ClientsActingAs(context.Background(), "", "local-user", nil, "bob", nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Config.Impersonate.UserName != "bob" {
		t.Errorf("impersonating %q, want bob", c.Config.Impersonate.UserName)
	}
	if len(f.reviews) != 0 {
		t.Errorf("local mode should not review, got %v", f.reviews)
	}
}

func TestClientsActingAs_RejectsLocalUserTarget(t *testing.T) {
	km, _ := actAsManager(t, func(string, *authorizationv1.ResourceAttributes) bool { return true })
	if _, err := km.ClientsActingAs(context.Background(), "", "alice", nil, "local-user", nil); !errors.Is(err, ErrActAsForbidden) {
		t.Fatalf("err = %v, want ErrActAsForbidden", err)
	}
}

// An Act As check that passed was kept for a minute by the context's name:
// with the context pointed at another cluster meanwhile, it was taken as
// passed there too. It is kept for the clients it was made with.
func TestClientsActingAs_AskedAgainForNewClients(t *testing.T) {
	km, f := actAsManager(t, func(string, *authorizationv1.ResourceAttributes) bool { return true })
	cfg := km.restConfig
	ask := func() {
		t.Helper()
		if _, err := km.ClientsActingAs(context.Background(), "", "alice-new-clients", nil, "bob", nil); err != nil {
			t.Fatal(err)
		}
	}
	ask()
	ask()
	if len(f.reviews) != 1 {
		t.Fatalf("reviews %v, want one, kept for the second", f.reviews)
	}
	SetTestRESTConfig(km, rest.CopyConfig(cfg)) // the context's clients built again
	ask()
	if len(f.reviews) != 2 {
		t.Errorf("reviews %v, want the check made again for the new clients", f.reviews)
	}
}
