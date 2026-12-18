// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// The UI shows whole tables and counts, so a list request without a limit must
// ask the API server for everything. With limit=100, the UI would show
// "100 ConfigMaps" on a cluster with 145.
func TestListWithoutLimitAsksForEverything(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	k8s.DisableListCacheForTest(h.kubeManager) // this is about the API server path
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	var limits []int64
	cs.PrependReactor("list", "statefulsets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		limits = append(limits, a.(k8stesting.ListActionImpl).ListOptions.Limit)
		return false, nil, nil
	})

	for _, path := range []string{
		"/api/v1/statefulsets",
		"/api/v1/namespaces/default/statefulsets",
		"/api/v1/statefulsets?limit=20",
	} {
		requireStatus(t, apiGet(t, router, path), http.StatusOK)
	}
	if want := []int64{0, 0, 20}; !slices.Equal(limits, want) {
		t.Errorf("limits sent to the API server = %v, want %v", limits, want)
	}
}

// The Events tab asks for one resource's events. The handler used to ignore
// the namespace and the involved object, so the tab listed every event in the
// cluster.
func TestListEvents_SelectsOneResource(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	k8s.DisableListCacheForTest(h.kubeManager) // this is about the API server path
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	type call struct{ namespace, selector string }
	var calls []call
	cs.PrependReactor("list", "events", func(a k8stesting.Action) (bool, runtime.Object, error) {
		calls = append(calls, call{a.GetNamespace(), a.(k8stesting.ListActionImpl).ListOptions.FieldSelector})
		return false, nil, nil
	})

	requireStatus(t, apiGet(t, router, "/api/v1/events?namespace=shop&involvedKind=Pod&involvedName=web-1&type=Warning"), http.StatusOK)
	requireStatus(t, apiGet(t, router, "/api/v1/events"), http.StatusOK)
	// A name is escaped in the selector, so it can't add terms to it.
	requireStatus(t, apiGet(t, router, "/api/v1/events?namespace=shop&involvedName=a,b=c"), http.StatusOK)
	want := []call{
		{"shop", "type=Warning,involvedObject.name=web-1,involvedObject.kind=Pod"},
		{"", ""},
		{"shop", `involvedObject.name=a\,b\=c`},
	}
	if !slices.Equal(calls, want) {
		t.Errorf("event lists = %+v, want %+v", calls, want)
	}

	for _, bad := range []string{"involvedName=a/b", "involvedKind=Pod,x", "namespace=Bad_NS"} {
		requireStatus(t, apiGet(t, router, "/api/v1/events?"+bad), http.StatusBadRequest)
	}
}

// KUBEGLASS_ENABLE_NODE_SHELL is documented as the switch for node shells,
// but the handler never read it.
func TestNodeShell_OffUnlessEnabled(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	h.config.EnableNodeShell = false
	rec := apiPost(t, router, "/api/v1/nodes/worker-1/shell", "")
	requireStatus(t, rec, http.StatusForbidden)
	if !strings.Contains(rec.Body.String(), "KUBEGLASS_ENABLE_NODE_SHELL") {
		t.Errorf("body = %s, want it to say how to turn node shells on", rec.Body.String())
	}
}

// The custom resources page sends the selected namespace with every list.
// For a cluster-scoped type that asked the API server for a namespaced list,
// which found nothing.
func TestObjectsList_IgnoresNamespaceForClusterScoped(t *testing.T) {
	t.Parallel()
	role := &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "viewer"}}
	_, router := testAPIRouter(t, role)
	rec := apiGet(t, router, "/api/v1/objects/rbac.authorization.k8s.io/v1/clusterroles?namespace=default")
	requireStatus(t, rec, http.StatusOK)
	if !strings.Contains(rec.Body.String(), `"viewer"`) {
		t.Errorf("body = %s, want the cluster role", rec.Body.String())
	}
}

// Lists of built-in types come from one informer: repeated requests don't
// list from the API server again, and changes show up without polling it.
func TestList_ServedFromCache(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1"}})
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	var lists atomic.Int32
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		lists.Add(1)
		return false, nil, nil
	})
	for range 3 {
		requireStatus(t, apiGet(t, router, "/api/v1/namespaces/shop/pods"), http.StatusOK)
	}
	if n := lists.Load(); n != 1 {
		t.Errorf("API server lists = %d, want 1 (the informer's)", n)
	}

	_, _ = cs.CoreV1().Pods("shop").Create(context.Background(), &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-2"}}, metav1.CreateOptions{})
	deadline := time.Now().Add(5 * time.Second)
	for {
		body := apiGet(t, router, "/api/v1/pods").Body.String()
		if strings.Contains(body, `"web-2"`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("new pod never appeared: %s", body)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
