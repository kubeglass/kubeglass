// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/rs/zerolog"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// discoveryServer is an API server that answers only discovery: the
// groups and their versions, preferred first, and each group version's
// resources. hits counts the requests for each path.
type discoveryServer struct {
	groups map[string][]string
	lists  map[string][]metav1.APIResource
	hits   sync.Map
}

func (s *discoveryServer) hitsOf(path string) int64 {
	if n, ok := s.hits.Load(path); ok {
		return n.(*atomic.Int64).Load()
	}
	return 0
}

// discovery serves s and returns a ResourceDiscovery of it, refreshed.
func (s *discoveryServer) discovery(t *testing.T) *k8s.ResourceDiscovery {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := s.hits.LoadOrStore(r.URL.Path, new(atomic.Int64))
		n.(*atomic.Int64).Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api":
			_ = json.NewEncoder(w).Encode(metav1.APIVersions{TypeMeta: metav1.TypeMeta{Kind: "APIVersions"}, Versions: []string{"v1"}})
			return
		case "/apis":
			list := metav1.APIGroupList{TypeMeta: metav1.TypeMeta{Kind: "APIGroupList", APIVersion: "v1"}}
			for name, versions := range s.groups {
				g := metav1.APIGroup{Name: name}
				for _, v := range versions {
					g.Versions = append(g.Versions, metav1.GroupVersionForDiscovery{GroupVersion: name + "/" + v, Version: v})
				}
				g.PreferredVersion = g.Versions[0]
				list.Groups = append(list.Groups, g)
			}
			_ = json.NewEncoder(w).Encode(list)
			return
		}
		gv := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/apis/"), "/api/")
		res, ok := s.lists[gv]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(metav1.APIResourceList{TypeMeta: metav1.TypeMeta{Kind: "APIResourceList", APIVersion: "v1"}, GroupVersion: gv, APIResources: res})
	}))
	t.Cleanup(srv.Close)
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	d := k8s.NewResourceDiscovery(cs)
	if err := d.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	return d
}

var allVerbs = metav1.Verbs{"get", "list", "watch", "create", "update", "patch", "delete"}

// autoscalingCluster serves HorizontalPodAutoscalers at autoscaling/v2
// (preferred) and v1, as Kubernetes does since 1.23, and a CRD group
// whose kinds differ between its versions.
func autoscalingCluster() *discoveryServer {
	hpa := metav1.APIResource{Name: "horizontalpodautoscalers", Kind: "HorizontalPodAutoscaler", Namespaced: true, Verbs: allVerbs}
	return &discoveryServer{
		groups: map[string][]string{"autoscaling": {"v2", "v1"}, "example.com": {"v2", "v1"}},
		lists: map[string][]metav1.APIResource{
			"v1":             {{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: allVerbs}},
			"autoscaling/v2": {hpa},
			"autoscaling/v1": {hpa, {Name: "horizontalpodautoscalers/status", Kind: "HorizontalPodAutoscaler", Namespaced: true, Verbs: allVerbs}},
			"example.com/v2": {{Name: "gadgets", Kind: "Gadget", Namespaced: true, Verbs: allVerbs}},
			"example.com/v1": {{Name: "widgets", Kind: "Widget", Verbs: allVerbs}},
		},
	}
}

// versionsHandler is a Handler with discovery d and a dynamic client that
// records the resource of every apply.
func versionsHandler(t *testing.T, d *k8s.ResourceDiscovery) (*http.ServeMux, func() []string) {
	t.Helper()
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	dyn := fakedynamic.NewSimpleDynamicClient(scheme)
	var mu sync.Mutex
	var applied []string
	dyn.PrependReactor("patch", "*", func(a ktesting.Action) (bool, runtime.Object, error) {
		p := a.(ktesting.PatchActionImpl)
		mu.Lock()
		applied = append(applied, p.Resource.String())
		mu.Unlock()
		obj := &unstructured.Unstructured{}
		if err := json.Unmarshal(p.Patch, &obj.Object); err != nil {
			return true, nil, err
		}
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
	return mux, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), applied...)
	}
}

const hpaV1 = `apiVersion: autoscaling/v1
kind: HorizontalPodAutoscaler
metadata: {name: web%s}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: web}
  maxReplicas: 3
  targetCPUUtilizationPercentage: 80
`

// An apiVersion the cluster serves applies at that version, as kubectl
// apply does, though discovery keeps the kind at its preferred version.
func TestApplyServedVersionThatIsNotPreferred(t *testing.T) {
	t.Parallel()
	cluster := autoscalingCluster()
	mux, applied := versionsHandler(t, cluster.discovery(t))

	manifest := fmt.Sprintf(hpaV1, "") + "---\n" + fmt.Sprintf(hpaV1, "-2")
	code, resp := applyManifest(t, mux, "", "shop", manifest)
	if code != http.StatusOK {
		t.Fatalf("status %d: %+v", code, resp)
	}
	for _, r := range resp.Results {
		if r.Action != applyCreated {
			t.Errorf("%s %s: %s %q, want created", r.APIVersion, r.Name, r.Action, r.Message)
		}
		if r.Namespace != "shop" {
			t.Errorf("%s: namespace %q, want shop (the kind is namespaced)", r.Name, r.Namespace)
		}
	}
	want := []string{"autoscaling/v1, Resource=horizontalpodautoscalers", "autoscaling/v1, Resource=horizontalpodautoscalers"}
	if got := applied(); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("applied %v, want %v", got, want)
	}
	// One look at the group version for the whole manifest.
	if n := cluster.hitsOf("/apis/autoscaling/v1"); n != 2 {
		t.Errorf("autoscaling/v1 asked %d times, want 2 (the refresh and one lookup)", n)
	}
}

// A kind is looked up in the very group version asked for: a group can
// serve other kinds in its other versions.
func TestApplyKindOnlyInAnotherVersion(t *testing.T) {
	t.Parallel()
	mux, applied := versionsHandler(t, autoscalingCluster().discovery(t))
	code, resp := applyManifest(t, mux, "", "shop", "apiVersion: example.com/v2\nkind: Widget\nmetadata: {name: w}\n")
	if code != http.StatusUnprocessableEntity || len(resp.Results) != 1 {
		t.Fatalf("status %d: %+v", code, resp)
	}
	if msg := resp.Results[0].Message; !strings.Contains(msg, "install its CustomResourceDefinition") {
		t.Errorf("message %q, want the advice to install the kind", msg)
	}
	if got := applied(); len(got) != 0 {
		t.Errorf("applied %v, want nothing", got)
	}
}

// A version the group doesn't serve says which ones it does, instead of
// sending the user to install a CRD for a kind the cluster has.
func TestApplyVersionNotServedNamesTheServedOnes(t *testing.T) {
	t.Parallel()
	mux, _ := versionsHandler(t, autoscalingCluster().discovery(t))
	manifest := strings.Replace(fmt.Sprintf(hpaV1, ""), "autoscaling/v1", "autoscaling/v2beta2", 1)
	code, resp := applyManifest(t, mux, "", "shop", manifest)
	if code != http.StatusUnprocessableEntity || len(resp.Results) != 1 {
		t.Fatalf("status %d: %+v", code, resp)
	}
	msg := resp.Results[0].Message
	if strings.Contains(msg, "CustomResourceDefinition") || !strings.Contains(msg, "v2, v1") {
		t.Errorf("message %q, want the served versions v2, v1", msg)
	}
}
