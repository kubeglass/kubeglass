// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	"github.com/rs/zerolog"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// The labels and annotations of a custom resource are patched on its own
// kind when the request names its group: a plural that a built-in kind has
// too (Knative's services) patched the built-in object of that name.
func TestPatchMetadataOfACustomResourceByGroup(t *testing.T) {
	t.Parallel()
	d := (&discoveryServer{
		groups: map[string][]string{"helm.cattle.io": {"v1"}, "serving.knative.dev": {"v1"}},
		lists: map[string][]metav1.APIResource{
			"v1":                     {{Name: "services", Kind: "Service", Namespaced: true, Verbs: allVerbs}},
			"helm.cattle.io/v1":      {{Name: "helmchartconfigs", Kind: "HelmChartConfig", Namespaced: true, Verbs: allVerbs}},
			"serving.knative.dev/v1": {{Name: "services", Kind: "Service", Namespaced: true, Verbs: allVerbs}},
		},
	}).discovery(t)
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	dyn := fakedynamic.NewSimpleDynamicClient(scheme)
	var mu sync.Mutex
	var patched []string
	dyn.PrependReactor("patch", "*", func(a ktesting.Action) (bool, runtime.Object, error) {
		mu.Lock()
		patched = append(patched, a.GetResource().String())
		mu.Unlock()
		obj := &unstructured.Unstructured{}
		obj.SetName(a.(ktesting.PatchAction).GetName())
		return true, obj, nil
	})
	h := &Handler{
		kubeManager:      k8s.NewTestKubeManager(fake.NewSimpleClientset(), dyn),
		discovery:        d,
		config:           testConfig(),
		logger:           zerolog.Nop(),
		rbacCacheEntries: make(map[string]*rbacCacheEntry),
		stopCh:           make(chan struct{}),
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	body, _ := json.Marshal(PatchMetadataRequest{Labels: map[string]*string{"team": nil}})
	for _, tc := range []struct{ path, want string }{
		{"/api/v1/namespaces/shop/helmchartconfigs/a/metadata?group=helm.cattle.io", "helm.cattle.io/v1, Resource=helmchartconfigs"},
		{"/api/v1/namespaces/shop/services/a/metadata?group=serving.knative.dev", "serving.knative.dev/v1, Resource=services"},
		{"/api/v1/namespaces/shop/services/a/metadata", "/v1, Resource=services"},
	} {
		mu.Lock()
		patched = nil
		mu.Unlock()
		rec := apiPatch(t, mux, tc.path, string(body))
		requireStatus(t, rec, http.StatusOK)
		mu.Lock()
		if len(patched) != 1 || patched[0] != tc.want {
			t.Errorf("%s patched %v, want %s", tc.path, patched, tc.want)
		}
		mu.Unlock()
	}
	if rec := apiPatch(t, mux, "/api/v1/namespaces/shop/services/a/metadata?group=nope.example.com", string(body)); rec.Code != http.StatusBadRequest {
		t.Errorf("a group without the resource answered %d, want 400", rec.Code)
	}
}
