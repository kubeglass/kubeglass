// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// An access review's answer was kept for 30 seconds by the context's name:
// with the context pointed at another cluster meanwhile, the old cluster's
// answer was used there. It is kept for the clients it was asked with.
func TestCanI_AsksAgainForNewClients(t *testing.T) {
	t.Parallel()
	var reviews atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var review authorizationv1.SelfSubjectAccessReview
		_ = json.NewDecoder(r.Body).Decode(&review)
		reviews.Add(1)
		review.Status.Allowed = true
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(&review)
	}))
	defer srv.Close()
	km := k8s.NewTestKubeManager(fake.NewClientset(), nil)
	cfg := &rest.Config{Host: srv.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}
	ask := func() {
		t.Helper()
		c, err := km.ClientsFor("", "alice-can-i-new-clients", nil)
		if err != nil {
			t.Fatal(err)
		}
		if !canI(k8s.WithClients(context.Background(), c), "list", "", "secrets", "shop") {
			t.Fatal("canI = false, want the review's yes")
		}
	}
	k8s.SetTestRESTConfig(km, cfg)
	ask()
	ask()
	if n := reviews.Load(); n != 1 {
		t.Fatalf("%d reviews, want one, kept for the second", n)
	}
	k8s.SetTestRESTConfig(km, rest.CopyConfig(cfg)) // the context's clients built again
	ask()
	if n := reviews.Load(); n != 2 {
		t.Errorf("%d reviews, want the review asked again for the new clients", n)
	}
}
