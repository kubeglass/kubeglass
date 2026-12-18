// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

func drainFixture(t *testing.T) (*Handler, *http.ServeMux, *fake.Clientset) {
	t.Helper()
	isController := true
	pod := func(name string, owner *metav1.OwnerReference) *corev1.Pod {
		p := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: types.UID("uid-" + name)},
			Spec:       corev1.PodSpec{NodeName: "node-1"},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		}
		if owner != nil {
			p.OwnerReferences = []metav1.OwnerReference{*owner}
		}
		return p
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}
	h, router := testAPIRouter(t, node,
		pod("web-1", &metav1.OwnerReference{Kind: "ReplicaSet", Name: "web", Controller: &isController}),
		pod("logs-1", &metav1.OwnerReference{Kind: "DaemonSet", Name: "logs", Controller: &isController}),
		pod("scratch", nil),
	)
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	// The fake client accepts evictions but doesn't delete the pod; do what
	// the API server does.
	cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetSubresource() != "eviction" {
			return false, nil, nil
		}
		name := a.(k8stesting.CreateAction).GetObject().(metav1.Object).GetName()
		return true, nil, cs.Tracker().Delete(schema.GroupVersionResource{Version: "v1", Resource: "pods"}, a.GetNamespace(), name)
	})
	// The fake ignores field selectors; keep the node's pods only.
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		list, err := cs.Tracker().List(schema.GroupVersionResource{Version: "v1", Resource: "pods"},
			schema.GroupVersionKind{Version: "v1", Kind: "Pod"}, "")
		return true, list, err
	})
	return h, router, cs
}

func waitForDrain(t *testing.T, router http.Handler) DrainStatus {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		rec := apiGet(t, router, "/api/v1/nodes/node-1/drain")
		requireStatus(t, rec, http.StatusOK)
		var resp struct {
			Data DrainStatus `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Data.State != "running" || time.Now().After(deadline) {
			return resp.Data
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestDrain_RefusesPodsThatWouldNotComeBack(t *testing.T) {
	t.Parallel()
	_, router, cs := drainFixture(t)

	rec := apiPost(t, router, "/api/v1/nodes/node-1/drain", "")
	requireStatus(t, rec, http.StatusConflict)
	node, _ := cs.CoreV1().Nodes().Get(context.Background(), "node-1", metav1.GetOptions{})
	if node.Spec.Unschedulable {
		t.Error("node was cordoned by a drain that refused to start")
	}
	// The refusal used to leave a record that answered "drain in progress"
	// until the server restarted.
	requireStatus(t, apiGet(t, router, "/api/v1/nodes/node-1/drain"), http.StatusNotFound)
}

func TestDrain_EvictsAndReports(t *testing.T) {
	t.Parallel()
	_, router, cs := drainFixture(t)

	rec := apiPost(t, router, "/api/v1/nodes/node-1/drain", `{"ignoreDaemonSets":true,"deleteEmptyDirData":true,"force":true}`)
	requireStatus(t, rec, http.StatusAccepted)
	s := waitForDrain(t, router)
	if s.State != "done" || len(s.Pods) != 2 {
		t.Fatalf("drain = %+v, want done with web-1 and scratch evicted (the DaemonSet pod stays)", s)
	}
	for _, p := range s.Pods {
		if p.State != drainPodEvicted {
			t.Errorf("pod %s state = %s, want evicted", p.Name, p.State)
		}
	}
	node, _ := cs.CoreV1().Nodes().Get(context.Background(), "node-1", metav1.GetOptions{})
	if !node.Spec.Unschedulable {
		t.Error("node not cordoned")
	}
	if _, err := cs.CoreV1().Pods("shop").Get(context.Background(), "logs-1", metav1.GetOptions{}); err != nil {
		t.Errorf("DaemonSet pod: %v, want it left on the node", err)
	}
}

func TestDrain_RetriesBudgetsAndCancels(t *testing.T) {
	t.Parallel()
	_, router, cs := drainFixture(t)
	cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetSubresource() != "eviction" {
			return false, nil, nil
		}
		return true, nil, apierrors.NewTooManyRequests("Cannot evict pod as it would violate the pod's disruption budget.", 10)
	})

	requireStatus(t, apiPost(t, router, "/api/v1/nodes/node-1/drain", `{"ignoreDaemonSets":true,"force":true}`), http.StatusAccepted)
	requireStatus(t, apiPost(t, router, "/api/v1/nodes/node-1/drain", `{"ignoreDaemonSets":true,"force":true}`), http.StatusConflict)
	time.Sleep(50 * time.Millisecond)
	requireStatus(t, apiDelete(t, router, "/api/v1/nodes/node-1/drain"), http.StatusOK)
	s := waitForDrain(t, router)
	if s.State != "canceled" {
		t.Fatalf("state = %s, want canceled", s.State)
	}
	for _, p := range s.Pods {
		if p.State != drainPodBlocked || p.Message == "" {
			t.Errorf("pod %s = %+v, want blocked with the budget's message", p.Name, p)
		}
	}
}

// Each cluster has its own drains: a drain of node-1 on one cluster is
// neither reported nor in the way on another cluster that has a node-1.
func TestDrain_IsPerCluster(t *testing.T) {
	t.Parallel()
	h, mux, cs := drainFixture(t)
	// Budgets keep the first cluster's drain running.
	cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetSubresource() != "eviction" {
			return false, nil, nil
		}
		return true, nil, apierrors.NewTooManyRequests("Cannot evict pod as it would violate the pod's disruption budget.", 10)
	})
	k8s.RegisterTestClusterClient(h.kubeManager, "other-context", fake.NewClientset(&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}), nil)
	router := ClientsMiddleware(h.kubeManager, nil)(mux)
	other := func(method, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api/v1/nodes/node-1/drain", strings.NewReader(body))
		req.Header.Set(middleware.HeaderCluster, "other-context")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	requireStatus(t, apiPost(t, router, "/api/v1/nodes/node-1/drain", `{"ignoreDaemonSets":true,"force":true}`), http.StatusAccepted)
	requireStatus(t, other(http.MethodGet, ""), http.StatusNotFound)
	requireStatus(t, other(http.MethodDelete, ""), http.StatusNotFound)
	requireStatus(t, other(http.MethodPost, `{"ignoreDaemonSets":true,"force":true}`), http.StatusAccepted)
	// The first cluster's drain is still its own, and still running.
	requireStatus(t, apiDelete(t, router, "/api/v1/nodes/node-1/drain"), http.StatusOK)
	if s := waitForDrain(t, router); s.State != "canceled" {
		t.Errorf("first cluster's drain = %s, want canceled", s.State)
	}
}

// A drain is its starter's: only they, and KubeGlass admins, see it and
// stop it. Its pods are ones the starter may list.
func TestDrain_OnlyItsStarterOrAnAdminSeesIt(t *testing.T) {
	t.Parallel()
	h, router, cs := drainFixture(t)
	h.config.AuthMode, h.config.AdminUsers = "oidc", "root"
	cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetSubresource() != "eviction" {
			return false, nil, nil
		}
		return true, nil, apierrors.NewTooManyRequests("Cannot evict pod as it would violate the pod's disruption budget.", 10)
	})
	as := func(user, method, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api/v1/nodes/node-1/drain", strings.NewReader(body))
		req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, user))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	requireStatus(t, as("alice", http.MethodPost, `{"ignoreDaemonSets":true,"force":true}`), http.StatusAccepted)
	if rec := as("bob", http.MethodGet, ""); rec.Code != http.StatusNotFound {
		t.Errorf("bob reading alice's drain = %d %s, want 404", rec.Code, rec.Body.String())
	}
	if rec := as("bob", http.MethodDelete, ""); rec.Code != http.StatusNotFound {
		t.Errorf("bob canceling alice's drain = %d, want 404", rec.Code)
	}
	requireStatus(t, as("alice", http.MethodGet, ""), http.StatusOK)
	requireStatus(t, as("root", http.MethodGet, ""), http.StatusOK)
	requireStatus(t, as("root", http.MethodDelete, ""), http.StatusOK)
}

// A drain gives each pod the grace period it asks for, as kubectl drain
// does by default (--grace-period=-1): a database that needs 300 s to stop
// gets them. A period is sent only when the request asks for one.
func TestDrain_GivesEachPodItsOwnGracePeriod(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, body string
		want       *int64
	}{
		{name: "no body", body: ""},
		{name: "options without a period", body: `{"ignoreDaemonSets":true,"deleteEmptyDirData":true,"force":true}`},
		{name: "a period asked for", body: `{"gracePeriodSeconds":45,"ignoreDaemonSets":true,"deleteEmptyDirData":true,"force":true}`, want: ptr.To[int64](45)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			isController := true
			db := &corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Name: "db-0", Namespace: "shop", UID: "uid-db",
					OwnerReferences: []metav1.OwnerReference{{Kind: "StatefulSet", Name: "db", Controller: &isController}},
				},
				Spec:   corev1.PodSpec{NodeName: "node-1", TerminationGracePeriodSeconds: ptr.To[int64](300)},
				Status: corev1.PodStatus{Phase: corev1.PodRunning},
			}
			h, router := testAPIRouter(t, &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}, db)
			cs := h.kubeManager.Clientset().(*fake.Clientset)
			var mu sync.Mutex
			var options []*metav1.DeleteOptions
			cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
				if a.GetSubresource() != "eviction" {
					return false, nil, nil
				}
				ev := a.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
				mu.Lock()
				options = append(options, ev.DeleteOptions)
				mu.Unlock()
				return true, nil, cs.Tracker().Delete(schema.GroupVersionResource{Version: "v1", Resource: "pods"}, a.GetNamespace(), ev.Name)
			})

			requireStatus(t, apiPost(t, router, "/api/v1/nodes/node-1/drain", tc.body), http.StatusAccepted)
			if s := waitForDrain(t, router); s.State != "done" {
				t.Fatalf("drain = %+v", s)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(options) != 1 {
				t.Fatalf("evictions = %d, want 1", len(options))
			}
			var got *int64
			if options[0] != nil {
				got = options[0].GracePeriodSeconds
			}
			if (got == nil) != (tc.want == nil) || (got != nil && *got != *tc.want) {
				t.Errorf("eviction grace period = %v, want %v", ptrString(got), ptrString(tc.want))
			}
		})
	}
}

func ptrString(p *int64) string {
	if p == nil {
		return "the pod's own"
	}
	return strconv.FormatInt(*p, 10)
}
