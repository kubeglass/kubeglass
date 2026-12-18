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
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A user who may list namespaces but read pods in one of 300: Images
// listed pods in all 300, one at a time, on every load.
func TestHandleImages_FallbackIsBounded(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{imagePod("ns-000", "a-1", "nginx:1.27")}
	for i := range 300 {
		objs = append(objs, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("ns-%03d", i)}})
	}
	h := testAPIHandler(t, objs...)
	cs := fakeClientset(t, h)
	forbidPods(cs, "ns-000")
	var lists atomic.Int64
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		lists.Add(1)
		return false, nil, nil
	})
	rec := httptest.NewRecorder()
	h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images", nil))
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data ImageResponse }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if n := lists.Load(); n > 1+maxFallbackNamespaces {
		t.Errorf("one load sent %d pod lists, want at most %d (the cluster, then the first %d namespaces)", n, 1+maxFallbackNamespaces, maxFallbackNamespaces)
	}
	if body.Data.NamespacesLeftOut != 300-maxFallbackNamespaces || len(body.Data.SkippedNamespaces) != maxFallbackNamespaces-1 {
		t.Errorf("left out %d, skipped %d; want %d left out and %d skipped", body.Data.NamespacesLeftOut, len(body.Data.SkippedNamespaces), 300-maxFallbackNamespaces, maxFallbackNamespaces-1)
	}
	if body.Data.Summary.TotalImages != 1 {
		t.Errorf("images %+v, want ns-000's nginx", body.Data.Images)
	}
}

// The namespaces' lists run side by side, a few at a time: one after the
// other, a slow API server made a load take seconds.
func TestHandleImages_ListsNamespacesAFewAtATime(t *testing.T) {
	t.Parallel()
	var inFlight, most atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/namespaces":
			var items []string
			for i := range 40 {
				items = append(items, fmt.Sprintf(`{"metadata":{"name":"ns-%02d"}}`, i))
			}
			_, _ = fmt.Fprintf(w, `{"kind":"NamespaceList","apiVersion":"v1","metadata":{},"items":[%s]}`, strings.Join(items, ","))
		case "/api/v1/pods":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"pods is forbidden"}`))
		default:
			n := inFlight.Add(1)
			for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
			}
			time.Sleep(20 * time.Millisecond)
			inFlight.Add(-1)
			_, _ = w.Write([]byte(`{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[]}`))
		}
	}))
	t.Cleanup(srv.Close)
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL, QPS: 1000, Burst: 1000})
	if err != nil {
		t.Fatal(err)
	}
	h := testAPIHandler(t)
	h.kubeManager = k8s.NewTestKubeManager(cs, nil)
	rec := httptest.NewRecorder()
	h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images", nil))
	requireStatus(t, rec, http.StatusOK)
	if m := most.Load(); m < 2 || m > namespaceListsAtOnce {
		t.Errorf("at most %d lists ran at once, want 2 to %d", m, namespaceListsAtOnce)
	}
}

// Images and Rollouts take as many namespaces as the allowed namespaces
// setting holds, as search does.
func TestNamespacesParam_Bounded(t *testing.T) {
	t.Parallel()
	many := make([]string, maxAllowedNamespaces+1)
	for i := range many {
		many[i] = fmt.Sprintf("ns-%03d", i)
	}
	q := "?namespaces=" + strings.Join(many, ",")
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images"+q, nil))
	requireStatus(t, rec, http.StatusBadRequest)
	requireStatus(t, apiGet(t, rolloutRouterReading(t), "/api/v1/rollouts"+q), http.StatusBadRequest)
}

// The way forward names the place in the UI: Settings › Clusters.
func TestHandleImages_RefusalNamesTheSetting(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t, imageObjects()...)
	forbidPods(fakeClientset(t, h))
	rec := httptest.NewRecorder()
	h.HandleImages(rec, httptest.NewRequest(http.MethodGet, "/api/v1/images", nil))
	requireStatus(t, rec, http.StatusForbidden)
	if !strings.Contains(rec.Body.String(), "Settings › Clusters › Allowed namespaces") {
		t.Errorf("the 403 doesn't name Settings › Clusters › Allowed namespaces: %s", rec.Body)
	}
}

// The 25 namespaces Images reads come in the API server's order, so the
// kubeconfig context's namespace, the one the user most likely reads, was
// left out when it sorted after the first 25: it goes first, as the
// Timeline puts it.
func TestFirstVisibleNamespaces_ContextNamespaceFirst(t *testing.T) {
	t.Parallel()
	var objs []runtime.Object
	for i := range 30 {
		objs = append(objs, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("ns-%02d", i)}})
	}
	objs = append(objs, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "zz-mine"}})
	h := testAPIHandler(t, objs...)
	names, leftOut := firstVisibleNamespaces(context.Background(), fakeClientset(t, h), "zz-mine")
	if len(names) != maxFallbackNamespaces || names[0] != "zz-mine" || leftOut != 31-maxFallbackNamespaces {
		t.Errorf("names %v, %d left out; want zz-mine first of %d and %d left out", names, leftOut, maxFallbackNamespaces, 31-maxFallbackNamespaces)
	}
}
