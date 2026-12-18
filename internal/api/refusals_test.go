// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Routes that answered a refusal from the API server as a 404 or 500, or as
// an empty list, answer 403 with the API server's words.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func fakeClientset(t *testing.T, h *Handler) *fake.Clientset {
	t.Helper()
	cs, ok := h.kubeManager.Request(context.Background()).Clientset.(*fake.Clientset)
	if !ok {
		t.Fatal("test handler has no fake clientset")
	}
	return cs
}

func forbid(cs *fake.Clientset, verb, resource string) {
	cs.PrependReactor(verb, resource, func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", nil)
	})
}

// requireReason fails unless the answer carries the API server's words.
func requireReason(t *testing.T, rec *httptest.ResponseRecorder, resource string) {
	t.Helper()
	if body := rec.Body.String(); !strings.Contains(body, resource+" is forbidden") {
		t.Errorf("the answer leaves out the API server's reason: %s", body)
	}
}

func imagePod(ns, name, image string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: image}}},
	}
}

func imageObjects() []runtime.Object {
	return []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-b"}},
		imagePod("team-a", "a-1", "nginx:1.27"),
		imagePod("team-b", "b-1", "redis:7"),
	}
}

func TestHandleImages_Refused(t *testing.T) {
	t.Parallel()

	t.Run("everywhere", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t, imageObjects()...)
		forbidPods(fakeClientset(t, h))
		rec := httptest.NewRecorder()
		h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images", nil))
		requireStatus(t, rec, http.StatusForbidden)
		requireReason(t, rec, "pods")
	})

	t.Run("in the namespace asked about", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t, imageObjects()...)
		forbidPods(fakeClientset(t, h))
		rec := httptest.NewRecorder()
		h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images?namespace=team-b", nil))
		requireStatus(t, rec, http.StatusForbidden)
		requireReason(t, rec, "pods")
	})

	t.Run("cluster-wide, with one namespace readable", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t, imageObjects()...)
		forbidPods(fakeClientset(t, h), "team-a")
		rec := httptest.NewRecorder()
		h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images", nil))
		requireStatus(t, rec, http.StatusOK)
		var body struct{ Data ImageResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		var images []string
		for _, img := range body.Data.Images {
			images = append(images, img.Image)
		}
		if !slices.Equal(images, []string{"nginx:1.27"}) || !slices.Equal(body.Data.SkippedNamespaces, []string{"team-b"}) {
			t.Errorf("images %v, skipped %v; want team-a's nginx:1.27 with team-b skipped", images, body.Data.SkippedNamespaces)
		}
	})

	t.Run("in the allowed namespaces", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t, imageObjects()...)
		cs := fakeClientset(t, h)
		forbidPods(cs, "team-a", "team-b")
		forbidNamespaces(cs)
		rec := httptest.NewRecorder()
		h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images?namespaces=team-a,team-b", nil))
		requireStatus(t, rec, http.StatusOK)
		var body struct{ Data ImageResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Data.Summary.TotalPods != 2 || body.Data.Summary.TotalImages != 2 {
			t.Errorf("summary %+v, want both namespaces' pods and images", body.Data.Summary)
		}
	})
}

func allocationRequest(node string) *http.Request {
	req := httptest.NewRequest(http.MethodGet, "/api/v1/nodes/"+node+"/allocation", nil)
	return withPathValues(req, map[string]string{"name": node})
}

func TestHandleNodeAllocation_Refused(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1"}}

	t.Run("reading the node", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t, node)
		forbid(fakeClientset(t, h), "get", "nodes")
		rec := httptest.NewRecorder()
		h.HandleNodeAllocation(rec, allocationRequest("n1"))
		requireStatus(t, rec, http.StatusForbidden)
		requireReason(t, rec, "nodes")
	})

	t.Run("listing the pods", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t, node)
		forbidPods(fakeClientset(t, h))
		rec := httptest.NewRecorder()
		h.HandleNodeAllocation(rec, allocationRequest("n1"))
		requireStatus(t, rec, http.StatusForbidden)
		requireReason(t, rec, "pods")
		if !strings.Contains(rec.Body.String(), "all namespaces") {
			t.Errorf("the answer doesn't say listing pods in all namespaces is needed: %s", rec.Body.String())
		}
	})

	t.Run("a node that isn't there", func(t *testing.T) {
		t.Parallel()
		h := testAPIHandler(t)
		rec := httptest.NewRecorder()
		h.HandleNodeAllocation(rec, allocationRequest("gone"))
		requireStatus(t, rec, http.StatusNotFound)
	})
}

func TestHandlePodEnv_Refused(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t, imagePod("team-a", "a-1", "nginx:1.27"))
	forbid(fakeClientset(t, h), "get", "pods")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/team-a/pods/a-1/env", nil)
	h.HandlePodEnv(rec, withPathValues(req, map[string]string{"namespace": "team-a", "name": "a-1"}))
	requireStatus(t, rec, http.StatusForbidden)
	requireReason(t, rec, "pods")
}

func rolloutListRouter(t *testing.T, listErr error) *http.ServeMux {
	t.Helper()
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		argoRolloutGVR:     "RolloutList",
		argoAnalysisRunGVR: "AnalysisRunList",
	})
	dyn.PrependReactor("list", "rollouts", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, listErr
	})
	router := http.NewServeMux()
	NewRolloutHandler(dyn).RegisterRoutes(router)
	return router
}

func TestHandleListRollouts_Refused(t *testing.T) {
	t.Parallel()
	rec := apiGet(t, rolloutListRouter(t, apierrors.NewForbidden(argoRolloutGVR.GroupResource(), "", nil)), "/api/v1/rollouts")
	requireStatus(t, rec, http.StatusForbidden)
	requireReason(t, rec, "rollouts.argoproj.io")
}

func TestHandleListRollouts_NoCRDIsEmpty(t *testing.T) {
	t.Parallel()
	rec := apiGet(t, rolloutListRouter(t, apierrors.NewNotFound(argoRolloutGVR.GroupResource(), "")), "/api/v1/rollouts")
	requireStatus(t, rec, http.StatusOK)
	var body RolloutResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Rollouts) != 0 {
		t.Errorf("rollouts = %v, want none", body.Rollouts)
	}
}

func rolloutObject(ns, name string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "argoproj.io/v1alpha1",
		"kind":       "Rollout",
		"metadata":   map[string]interface{}{"namespace": ns, "name": name},
		"spec":       map[string]interface{}{"strategy": map[string]interface{}{"canary": map[string]interface{}{}}},
	}}
}

// rolloutRouterReading lists Rollouts only in the namespaces readable.
func rolloutRouterReading(t *testing.T, readable ...string) *http.ServeMux {
	t.Helper()
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		argoRolloutGVR:     "RolloutList",
		argoAnalysisRunGVR: "AnalysisRunList",
	}, rolloutObject("shop", "payments"), rolloutObject("billing", "invoices"))
	dyn.PrependReactor("list", "rollouts", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if slices.Contains(readable, a.GetNamespace()) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(argoRolloutGVR.GroupResource(), "", nil)
	})
	router := http.NewServeMux()
	NewRolloutHandler(dyn).RegisterRoutes(router)
	return router
}

func TestHandleListRollouts_AllowedNamespaces(t *testing.T) {
	t.Parallel()

	t.Run("lists each, skipping those it may not", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, rolloutRouterReading(t, "shop"), "/api/v1/rollouts?namespaces=shop,billing")
		requireStatus(t, rec, http.StatusOK)
		var body RolloutResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, ro := range body.Rollouts {
			names = append(names, ro.Namespace+"/"+ro.Name)
		}
		if !slices.Equal(names, []string{"shop/payments"}) || !slices.Equal(body.SkippedNamespaces, []string{"billing"}) {
			t.Errorf("rollouts %v, skipped %v; want shop/payments with billing skipped", names, body.SkippedNamespaces)
		}
	})

	t.Run("refused in all of them", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, rolloutRouterReading(t), "/api/v1/rollouts?namespaces=shop,billing")
		requireStatus(t, rec, http.StatusForbidden)
		requireReason(t, rec, "rollouts.argoproj.io")
	})

	t.Run("a name that isn't a namespace", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, rolloutRouterReading(t, "shop"), "/api/v1/rollouts?namespaces=shop,Not_A_Namespace")
		requireStatus(t, rec, http.StatusBadRequest)
	})
}
