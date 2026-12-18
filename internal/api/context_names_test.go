// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// Names kubeconfig files really have, which KubeGlass refused: a space, a +
// or a ~ in them, or letters outside ASCII.
var unusualContextNames = []string{"my cluster", "dev+test", "~home", "本番", "café-prod", "prod (eu)"}

// encodedName is name as the UI sends it in a header it can't go in as it
// is: percent-encoded UTF-8 after UTF-8” (RFC 8187).
func encodedName(name string) string {
	return "UTF-8''" + url.PathEscape(name)
}

// withUnusualClusters is twoClusters with a cluster for each of
// unusualContextNames, each holding a ConfigMap default/web.
func withUnusualClusters(t *testing.T) (http.Handler, *Handler) {
	t.Helper()
	router, h, _, reg := twoClusters(t)
	reg.SetStartCheck(SessionStartCheck(h.kubeManager))
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	for _, name := range unusualContextNames {
		cm := &corev1.ConfigMap{
			TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"},
			ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "web"},
		}
		dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
			map[schema.GroupVersionResource]string{{Version: "v1", Resource: "configmaps"}: "ConfigMapList"}, cm)
		k8s.RegisterTestClusterClient(h.kubeManager, name, fake.NewClientset(cm), dyn)
	}
	return router, h
}

// A row of a cluster with such a name loads from that cluster, whether its
// header carries the name as it is or encoded.
func TestNamedCluster_AnyKubeconfigName(t *testing.T) {
	t.Parallel()
	router, _ := withUnusualClusters(t)
	for _, name := range unusualContextNames {
		for _, header := range []string{name, encodedName(name)} {
			req := namedRequest(http.MethodGet, "/api/v1/objects/_core/v1/configmaps?namespace=default", "tab-rows", header)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Header().Get("X-Test-Clients-For") != name {
				t.Errorf("header %q: HTTP %d on %q, want 200 on %q: %s", header, rec.Code, rec.Header().Get("X-Test-Clients-For"), name, rec.Body.String())
			}
		}
	}
}

// A tab that shows such a cluster comes back on it after a restart, and
// its requests, which say so in an encoded header, aren't refused as
// coming from a tab on another cluster.
func TestSessionStart_TabOnAnUnusualName(t *testing.T) {
	t.Parallel()
	router, _ := withUnusualClusters(t)
	for i, name := range unusualContextNames {
		sid := "tab-unusual-" + string(rune('a'+i))
		for range 2 {
			req := namedRequest(http.MethodGet, "/api/v1/objects/_core/v1/configmaps?namespace=default", sid, "")
			req.Header.Set(middleware.HeaderContext, encodedName(name))
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Header().Get("X-Test-Clients-For") != name {
				t.Errorf("tab on %q: HTTP %d on %q, want 200 on it: %s", name, rec.Code, rec.Header().Get("X-Test-Clients-For"), rec.Body.String())
			}
		}
	}
}

// A tab header that doesn't decode to a name, or decodes to a control
// character, is refused, not taken as a cluster.
func TestSessionContextMismatch_UndecodableTab(t *testing.T) {
	t.Parallel()
	router, _, _, _ := twoClusters(t)
	req := namedRequest(http.MethodGet, "/api/v1/objects/_core/v1/configmaps?namespace=default", "tab-bad", "")
	for _, tab := range []string{"UTF-8''%ZZ", "UTF-8''bad%0Aname"} {
		req.Header.Set(middleware.HeaderContext, tab)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("tab %q: HTTP %d, want 400: %s", tab, rec.Code, rec.Body.String())
		}
	}
}

// Switching is how a tab moves its session, also to a cluster whose name
// has a / in it, as an EKS ARN does: the address carries it as %2F.
func TestIsContextSwitch_NameWithASlash(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		method, path string
		want         bool
	}{
		{http.MethodPut, "/api/v1/contexts/minikube/switch", true},
		{http.MethodPut, "/api/v1/contexts/" + url.PathEscape("arn:aws:eks:us-east-1:123456789012:cluster/prod") + "/switch", true},
		{http.MethodPut, "/api/v1/contexts/" + url.PathEscape("本番") + "/switch", true},
		{http.MethodPut, "/api/v1/contexts/a/b/switch", false},
		{http.MethodGet, "/api/v1/contexts/minikube/switch", false},
		{http.MethodPut, "/api/v1/contexts//switch", false},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if got := isContextSwitch(req); got != tc.want {
			t.Errorf("%s %s: isContextSwitch = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}
