// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// driftCluster registers a cluster whose dynamic client lists objs.
func driftCluster(t *testing.T, h *Handler, name string, objs ...runtime.Object) *fakedynamic.FakeDynamicClient {
	t.Helper()
	scheme := runtime.NewScheme()
	_ = corev1.AddToScheme(scheme)
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{{Version: "v1", Resource: "configmaps"}: "ConfigMapList"}, objs...)
	k8s.RegisterTestClusterClient(h.kubeManager, name, fake.NewClientset(), dyn)
	return dyn
}

func appConfig(value string) *corev1.ConfigMap {
	return &corev1.ConfigMap{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"},
		ObjectMeta: metav1.ObjectMeta{Name: "app-config", Namespace: "shop"},
		Data:       map[string]string{"mode": value},
	}
}

func driftRequest(t *testing.T, h *Handler, body string) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	return apiPost(t, mux, "/api/v1/cross-cluster/drift", body)
}

// A target that lacks a reference object has it reported missing; one
// that didn't answer, or refused the list, is named with why, and nothing
// in it is reported missing.
func TestCrossClusterDrift_MissingObjectsAndTargetsThatGaveNothing(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	// A controller's object has a name of its own in each cluster.
	owned := appConfig("on")
	owned.Name = "web-7d9f"
	controller := true
	owned.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "u1", Controller: &controller}}
	driftCluster(t, h, "ref", appConfig("on"), owned)
	driftCluster(t, h, "empty")
	forbidden := driftCluster(t, h, "forbidden")
	forbidden.PrependReactor("list", "configmaps", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "configmaps"}, "", nil)
	})
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	cs, dyn := realClients(t, closed.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "dead", cs, dyn)

	for _, namespaces := range []string{``, `,"namespaces":["shop"]`} {
		rec := driftRequest(t, h, `{"referenceContext":"ref","targetContexts":["empty","forbidden","dead"],"resources":[{"group":"","version":"v1","resource":"configmaps"}]`+namespaces+`}`)
		requireStatus(t, rec, http.StatusOK)
		var res CrossClusterDriftResponse
		decodeAPIResponse(t, rec, &res)

		if len(res.DriftItems) != 1 {
			t.Fatalf("namespaces %q: drift items = %+v, want app-config missing in empty only", namespaces, res.DriftItems)
		}
		item := res.DriftItems[0]
		if item.TargetCluster != "empty" || item.Name != "app-config" || !item.MissingInTarget || item.Severity != "critical" {
			t.Errorf("namespaces %q: item = %+v, want app-config missing in empty, critical", namespaces, item)
		}
		reasons := map[string]string{}
		for _, e := range res.Errors {
			reasons[e.Cluster] = e.Reason
		}
		if reasons["forbidden"] != driftForbidden || reasons["dead"] != driftNoAnswer || len(res.Errors) != 2 {
			t.Errorf("namespaces %q: errors = %+v, want forbidden and dead with their reasons", namespaces, res.Errors)
		}
	}
}

// A reference that can't be read for a kind compares nothing of it, and
// says so; when it can read none of the kinds asked for, the request fails
// with the reason.
func TestCrossClusterDrift_ReferenceThatCantBeRead(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	ref := driftCluster(t, h, "ref")
	ref.PrependReactor("list", "configmaps", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "configmaps"}, "", nil)
	})
	driftCluster(t, h, "target", appConfig("on"))

	rec := driftRequest(t, h, `{"referenceContext":"ref","targetContexts":["target"],"resources":[{"group":"","version":"v1","resource":"configmaps"}]}`)
	requireStatus(t, rec, http.StatusForbidden)

	rec = driftRequest(t, h, `{"referenceContext":"ref","targetContexts":["target"],"resources":[{"group":"","version":"v1","resource":"configmaps"},{"group":"","version":"v1","resource":"secrets"}]}`)
	requireStatus(t, rec, http.StatusOK)
	var res CrossClusterDriftResponse
	decodeAPIResponse(t, rec, &res)
	found := false
	for _, e := range res.Errors {
		if e.Cluster == "ref" && e.Reference && e.Resource == "v1/configmaps" && e.Reason == driftForbidden {
			found = true
		}
	}
	if !found {
		t.Errorf("errors = %+v, want the reference's refused ConfigMaps list", res.Errors)
	}
}
