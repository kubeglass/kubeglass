// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync/atomic"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Go gives a freed clientset's address to the next one. The search caches
// were keyed by that address, so new clients there, for the same context
// and identity, got the old ones' refusals and found nothing for a minute.
// Here the new clients have the old clientset itself, as a reused address
// would look, and lists their own dynamic client may run.
func TestSearchCachesAreNotSharedByNewClientsAtAnOldAddress(t *testing.T) {
	t.Parallel()
	old, oldRouter := testAPIRouter(t, searchFixtures()...)
	k8s.DisableListCacheForTest(old.kubeManager)
	old.kubeManager.DynamicClient().(*fakedynamic.FakeDynamicClient).PrependReactor("list", "*", func(a ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("RBAC"))
	})
	if got := search(t, oldRouter, `{"query":"web"}`); len(got) != 0 {
		t.Fatalf("the refused clients found %v", names(got))
	}

	h := testAPIHandler(t, searchFixtures()...)
	h.kubeManager = k8s.NewTestKubeManager(old.kubeManager.Clientset(), h.kubeManager.DynamicClient())
	k8s.DisableListCacheForTest(h.kubeManager)
	router := http.NewServeMux()
	h.RegisterRoutes(router)
	if got := names(search(t, router, `{"query":"web"}`)); !slices.Contains(got, "Deployment/web") {
		t.Errorf("new clients found %v, want Deployment/web: they got the old clients' refusals", got)
	}
}

// A 401 is the credentials, which a credential plugin renews on the next
// request, not RBAC: search kept it for a minute like a 403, and the kind
// stayed unsearched (and a cluster refused in cross-cluster search).
func TestSearchListKeepsOnlyA403(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	clients := h.kubeManager.Request(context.Background())
	dyn := h.kubeManager.DynamicClient().(*fakedynamic.FakeDynamicClient)
	var deployments, secrets atomic.Int32
	dyn.PrependReactor("list", "deployments", func(ktesting.Action) (bool, runtime.Object, error) {
		if deployments.Add(1) == 1 {
			return true, nil, apierrors.NewUnauthorized("the token has expired")
		}
		return false, nil, nil
	})
	dyn.PrependReactor("list", "secrets", func(a ktesting.Action) (bool, runtime.Object, error) {
		secrets.Add(1)
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("RBAC"))
	})
	ctx := context.Background()
	deploy := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	secret := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	for range 2 {
		_, _ = searchList(ctx, clients, deploy, "")
		_, _ = searchList(ctx, clients, secret, "")
	}
	if n := deployments.Load(); n != 2 {
		t.Errorf("deployments listed %d times, want 2: a 401 isn't kept", n)
	}
	if n := secrets.Load(); n != 1 {
		t.Errorf("secrets listed %d times, want 1: a 403 is kept", n)
	}
}

// An informer's 401 (credentials a plugin renews on the next request) left
// the kind refused for 2 minutes, so a namespaced kind wasn't searched
// across the cluster and was said to be unsearched. It is listed from the
// API server instead.
func TestSearchListsAKindTheCacheGotA401For(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, searchFixtures()...)
	h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("list", "deployments", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewUnauthorized("the token has expired")
	})
	got := searchUntil(t, router, `{"query":"web"}`, func(a searchAnswer) bool {
		return slices.Contains(names(a.Data), "Deployment/web") || slices.Contains(a.Meta.Unsearched, "Deployment")
	})
	if !slices.Contains(names(got.Data), "Deployment/web") || slices.Contains(got.Meta.Unsearched, "Deployment") {
		t.Errorf("found %v, unsearched %v; want Deployment/web listed from the API server", names(got.Data), got.Meta.Unsearched)
	}
}
