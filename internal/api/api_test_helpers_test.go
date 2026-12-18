// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	clientgoscheme "k8s.io/client-go/kubernetes/scheme"

	"github.com/rs/zerolog"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv1 "k8s.io/api/autoscaling/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Shared test helpers for Handler integration tests.

// emulateScaleSubresource makes cs answer an update of a workload's scale
// subresource as the API server does: the replicas go on the stored
// Deployment, StatefulSet or ReplicaSet, and the answer is the Scale. The
// fake's own tracker would store the Scale in the workload's place.
func emulateScaleSubresource(cs *fake.Clientset) {
	cs.PrependReactor("update", "*", func(a ktesting.Action) (bool, runtime.Object, error) {
		u, ok := a.(ktesting.UpdateAction)
		if !ok || a.GetSubresource() != "scale" {
			return false, nil, nil
		}
		scale, ok := u.GetObject().(*autoscalingv1.Scale)
		if !ok {
			return false, nil, nil
		}
		gvr, ns := a.GetResource(), a.GetNamespace()
		stored, err := cs.Tracker().Get(gvr, ns, scale.Name)
		if err != nil {
			return true, nil, err
		}
		replicas := scale.Spec.Replicas
		switch o := stored.(type) {
		case *appsv1.Deployment:
			o = o.DeepCopy()
			o.Spec.Replicas = &replicas
			stored = o
		case *appsv1.StatefulSet:
			o = o.DeepCopy()
			o.Spec.Replicas = &replicas
			stored = o
		case *appsv1.ReplicaSet:
			o = o.DeepCopy()
			o.Spec.Replicas = &replicas
			stored = o
		default:
			return false, nil, nil
		}
		if err := cs.Tracker().Update(gvr, stored, ns); err != nil {
			return true, nil, err
		}
		return true, scale.DeepCopy(), nil
	})
}

// testAPIHandler creates an Handler suitable for unit/integration tests.
// It bypasses NewHandler (which starts background goroutines) and directly
// constructs the struct with only the fields required by the handler under test.
//
// The returned handler uses a fake Kubernetes clientset seeded with the given
// runtime objects, a nop logger, and a valid AppConfig.
func testAPIHandler(t testing.TB, objs ...runtime.Object) *Handler {
	t.Helper()

	fakeClientset := fake.NewSimpleClientset(objs...)
	emulateScaleSubresource(fakeClientset)
	// The dynamic client sees the same objects as the typed one.
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	fakeDynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "apps", Version: "v1", Resource: "deployments"}:                  "DeploymentList",
			{Group: "apps", Version: "v1", Resource: "statefulsets"}:                 "StatefulSetList",
			{Group: "apps", Version: "v1", Resource: "daemonsets"}:                   "DaemonSetList",
			{Group: "apps", Version: "v1", Resource: "replicasets"}:                  "ReplicaSetList",
			{Group: "", Version: "v1", Resource: "configmaps"}:                       "ConfigMapList",
			{Group: "", Version: "v1", Resource: "secrets"}:                          "SecretList",
			{Group: "", Version: "v1", Resource: "services"}:                         "ServiceList",
			{Group: "", Version: "v1", Resource: "pods"}:                             "PodList",
			{Group: "", Version: "v1", Resource: "namespaces"}:                       "NamespaceList",
			{Group: "batch", Version: "v1", Resource: "jobs"}:                        "JobList",
			{Group: "batch", Version: "v1", Resource: "cronjobs"}:                    "CronJobList",
			{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}:       "IngressList",
			{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}: "NetworkPolicyList",
		},
		objs...,
	)
	km := k8s.NewTestKubeManager(fakeClientset, fakeDynClient)
	cfg := testConfig()

	h := &Handler{
		kubeManager:         km,
		config:              cfg,
		logger:              zerolog.Nop(),
		portForwardRegistry: make(map[string]*activePortForward),
		rbacCacheEntries:    make(map[string]*rbacCacheEntry),
		stopCh:              make(chan struct{}),
	}
	// What search kept for these clients goes with them, so the caches
	// don't fill up with the entries of tests that have ended.
	first := km.Request(context.Background()).ID()
	t.Cleanup(func() { forgetSearchCaches(first, h.kubeManager.Request(context.Background()).ID()) })
	return h
}

// forgetSearchCaches drops what search keeps for the clients with these IDs.
func forgetSearchCaches(ids ...uint64) {
	for _, id := range ids {
		prefix := searchKeyPrefix(id)
		drop := func(key string) bool { return strings.HasPrefix(key, prefix) }
		searchRefusals.DeleteFunc(drop)
		searchNamespaceDocs.DeleteFunc(drop)
	}
}

// testAPIRouter creates an Handler and a mux.Router with all API routes
// registered. Use this for full integration tests that exercise the router.
func testAPIRouter(t *testing.T, objs ...runtime.Object) (*Handler, *http.ServeMux) {
	t.Helper()
	h := testAPIHandler(t, objs...)
	r := http.NewServeMux()
	api := r
	h.RegisterRoutes(api)
	return h, r
}

// testConfig returns a valid AppConfig for testing, matching the project's
// validConfig() convention.
func testConfig() *config.AppConfig {
	return &config.AppConfig{
		Environment:          "development",
		Port:                 8090,
		LogLevel:             "info",
		AuthMode:             "local",
		KubeQPS:              100,
		KubeBurst:            200,
		ListAllTimeout:       15 * time.Second,
		RateLimit:            100,
		RateBurst:            200,
		AuthCacheTTL:         1 * time.Minute,
		AuthCacheMax:         10_000,
		MaxRequestBodySize:   1 << 20,
		MaxDynamicBodySize:   5 << 20,
		DataDir:              "/tmp/kubeglass-test-data",
		DriftResultRetention: 30 * 24 * time.Hour,
		DriftPruneInterval:   1 * time.Hour,
	}
}

// apiGet is a convenience wrapper for GET requests in handler tests.
func apiGet(t *testing.T, router http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// apiPost is a convenience wrapper for POST requests in handler tests.
func apiPost(t *testing.T, router http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	var bodyReader io.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	req := httptest.NewRequest(http.MethodPost, path, bodyReader)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// apiPut is a convenience wrapper for PUT requests in handler tests.
func apiPut(t *testing.T, router http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	var bodyReader io.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	req := httptest.NewRequest(http.MethodPut, path, bodyReader)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// apiDelete is a convenience wrapper for DELETE requests in handler tests.
func apiDelete(t *testing.T, router http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodDelete, path, nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// apiPatch is a convenience wrapper for PATCH requests in handler tests.
func apiPatch(t *testing.T, router http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	var bodyReader io.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	req := httptest.NewRequest(http.MethodPatch, path, bodyReader)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// requireStatus fails the test if the response code doesn't match the expected value.
func requireStatus(t *testing.T, rec *httptest.ResponseRecorder, want int) {
	t.Helper()
	if rec.Code != want {
		t.Fatalf("status = %d, want %d; body = %s", rec.Code, want, rec.Body.String())
	}
}

// decodeAPIResponse decodes the standard Response envelope from the recorder.
func decodeAPIResponse(t *testing.T, rec *httptest.ResponseRecorder, target interface{}) {
	t.Helper()
	resp := struct {
		Data json.RawMessage `json:"data"`
		Meta *ResponseMeta   `json:"meta,omitempty"`
	}{}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode Response: %v; body = %s", err, rec.Body.String())
	}
	if target != nil {
		if err := json.Unmarshal(resp.Data, target); err != nil {
			t.Fatalf("unmarshal data: %v; raw = %s", err, string(resp.Data))
		}
	}
}
