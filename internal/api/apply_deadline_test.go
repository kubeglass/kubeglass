// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/dynamic"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A manifest too long to apply before the request's deadline answers with
// a result for every object, the late ones not applied and saying so,
// instead of the server's 503 with no word of what was applied. Objects of
// one kind go a few at a time.
func TestApplyAnswersBeforeItsDeadline(t *testing.T) {
	t.Parallel()
	h, mux := testAPIRouter(t)
	dyn := h.kubeManager.DynamicClient().(*fakedynamic.FakeDynamicClient)
	// A cluster 100 ms away.
	dyn.PrependReactor("patch", "configmaps", func(a ktesting.Action) (bool, runtime.Object, error) {
		time.Sleep(100 * time.Millisecond)
		obj := &unstructured.Unstructured{}
		if err := json.Unmarshal(a.(ktesting.PatchAction).GetPatch(), &obj.Object); err != nil {
			return true, nil, err
		}
		return true, obj, nil
	})
	const n = 400
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: cm-%d}\ndata: {k: v}\n", i)
	}
	body, _ := json.Marshal(ApplyResourceRequest{YAML: b.String(), Namespace: "shop"})
	// As the server bounds the route (withAPITimeouts).
	deadline := RouteTimeouts[applyPattern]
	if deadline == 0 {
		deadline = 30 * time.Second
	}
	deadline = min(deadline, 8*time.Second)
	srv := http.TimeoutHandler(mux, deadline, `{"error":"request_timeout"}`)
	rec := httptest.NewRecorder()
	start := time.Now()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/apply", strings.NewReader(string(body))))
	took := time.Since(start)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d after %s: %.200s", rec.Code, took, rec.Body)
	}
	var resp struct {
		Data ApplyResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	created, late := 0, 0
	for _, r := range resp.Data.Results {
		switch {
		case r.Action == applyCreated:
			created++
		case r.Action == applyError && strings.Contains(r.Message, "ran out of time"):
			late++
		default:
			t.Errorf("%s: %s %q", r.Name, r.Action, r.Message)
		}
	}
	// The fake client runs one call at a time.
	if len(resp.Data.Results) != n || created+late != n || late == 0 || created < 10 {
		t.Errorf("results %d: %d created, %d not applied in time; want all %d, some created, the rest said not applied", len(resp.Data.Results), created, late, n)
	}
	if took > deadline-answerMargin+time.Second {
		t.Errorf("answered after %s, want before the deadline less its margin", took)
	}
}

// Objects of one kind in a row go to the API server a few at a time, and
// a different kind waits for them, so a manifest's order between kinds
// still holds.
func TestApplySendsAKindsObjectsAFewAtATime(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	inFlight, most := 0, 0
	var order []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`)
			return
		}
		mu.Lock()
		inFlight++
		most = max(most, inFlight)
		order = append(order, path.Base(path.Dir(r.URL.Path)))
		mu.Unlock()
		time.Sleep(50 * time.Millisecond)
		mu.Lock()
		inFlight--
		mu.Unlock()
		body, _ := io.ReadAll(r.Body)
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	dyn, err := dynamic.NewForConfig(&rest.Config{Host: srv.URL, QPS: 1000, Burst: 1000})
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		kubeManager:      k8s.NewTestKubeManager(fake.NewSimpleClientset(), dyn),
		config:           testConfig(),
		logger:           zerolog.Nop(),
		rbacCacheEntries: make(map[string]*rbacCacheEntry),
		stopCh:           make(chan struct{}),
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	var b strings.Builder
	for i := range 20 {
		fmt.Fprintf(&b, "---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: cm-%d}\n", i)
	}
	b.WriteString("---\napiVersion: v1\nkind: Service\nmetadata: {name: web}\nspec: {ports: [{port: 80}]}\n")
	code, resp := applyManifest(t, mux, "", "shop", b.String())
	if code != http.StatusOK || resp.Failed != 0 {
		t.Fatalf("status %d: %+v", code, resp)
	}
	if most < 2 || most > applyAtOnce {
		t.Errorf("at most %d applies at once, want between 2 and %d", most, applyAtOnce)
	}
	if order[len(order)-1] != "services" {
		t.Errorf("the Service went before the ConfigMaps above it: %v", order)
	}
}

// The route may run as long as any, and the web app waits as long.
func TestApplyRouteHasTheLongestTimeout(t *testing.T) {
	t.Parallel()
	if got := RouteTimeouts[applyPattern]; got != LongestRouteTimeout {
		t.Errorf("RouteTimeouts[%q] = %s, want %s", applyPattern, got, LongestRouteTimeout)
	}
}
