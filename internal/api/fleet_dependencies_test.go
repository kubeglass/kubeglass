// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/session"
)

// The dependency graph reads as the signed-in user, with the request's
// clients, not with the clients KubeGlass keeps for the session's cluster.
func TestResourceDependencies_ReadsAsTheUser(t *testing.T) {
	t.Parallel()
	own := fake.NewClientset(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web"}})
	km := k8s.NewTestKubeManager(own, nil)
	k8s.RegisterTestClusterClient(km, "test-context", own, nil)
	reg := session.NewRegistry(km, "test-context")
	sc, err := reg.GetOrCreateSession("tab-deps", "alice", nil)
	if err != nil {
		t.Fatal(err)
	}
	h := NewFleetHandler(km, nil, reg)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	// Alice may not read pods in shop.
	user := fake.NewClientset()
	user.PrependReactor("get", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "web", nil)
	})
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/resources/pod/web/dependencies", nil)
	ctx := context.WithValue(req.Context(), session.ContextKeySession, sc)
	ctx = k8s.WithClients(ctx, &k8s.Clients{Context: "test-context", User: "alice", Clientset: user})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req.WithContext(ctx))

	if rec.Code == http.StatusOK {
		t.Errorf("alice got the graph of a pod she may not read: %s", rec.Body.String())
	}
	if len(user.Actions()) == 0 {
		t.Error("the request's clients were not used")
	}
	for _, a := range own.Actions() {
		t.Errorf("KubeGlass's own clients were used: %s %s", a.GetVerb(), a.GetResource().Resource)
	}
}
