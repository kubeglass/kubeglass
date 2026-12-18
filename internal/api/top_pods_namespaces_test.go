// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// namespaceMetrics answers each namespace's pod usage, refuses kube-system
// as RBAC would, fails "broken", answers 401 for "expired", and counts what
// it was asked and how many at once. Across the cluster ("") it answers
// every namespace's pods when wide, as for an admin or from Prometheus,
// and refuses otherwise, as metrics-server does a limited user.
type namespaceMetrics struct {
	richMetricsProvider
	wide   bool
	source string
	mu     sync.Mutex
	asked  []string
	now    atomic.Int32
	most   atomic.Int32
}

func (p *namespaceMetrics) Source() string {
	if p.source != "" {
		return p.source
	}
	return "metrics-server"
}

func (p *namespaceMetrics) GetPodResourceUsage(_ context.Context, ns string) ([]metrics.PodResourceUsage, error) {
	n := p.now.Add(1)
	defer p.now.Add(-1)
	for m := p.most.Load(); n > m && !p.most.CompareAndSwap(m, n); m = p.most.Load() {
	}
	p.mu.Lock()
	p.asked = append(p.asked, ns)
	p.mu.Unlock()
	time.Sleep(5 * time.Millisecond)
	forbidden := apierrors.NewForbidden(schema.GroupResource{Group: "metrics.k8s.io", Resource: "pods"}, "", errors.New("RBAC: no"))
	switch ns {
	case "":
		if !p.wide {
			return nil, forbidden
		}
		return []metrics.PodResourceUsage{
			{Namespace: "team-00", PodName: "chatty", CPUCores: 0.002},
			{Namespace: "team-01", PodName: "chatty", CPUCores: 0.002},
			{Namespace: "kube-system", PodName: "coredns", CPUCores: 0.004},
		}, nil
	case "kube-system":
		return nil, forbidden
	case "broken":
		return nil, errors.New("metrics-server: no answer")
	case "expired":
		return nil, apierrors.NewUnauthorized("the token expired")
	}
	return []metrics.PodResourceUsage{{Namespace: ns, PodName: "chatty", CPUCores: 0.002, MemoryBytes: 680 * 1024}}, nil
}

type topPodsAnswer struct {
	Data []TopPodEntry `json:"data"`
	Meta struct {
		Refused []string `json:"refused"`
		Failed  []string `json:"failed"`
	} `json:"meta"`
}

// A user limited to some namespaces may not ask for pod usage across the
// cluster, and the web asked each allowed namespace on its own, every 10
// seconds, a refused one each time too. One request now reads them all as
// the user, a few at a time, and says which refused.
func TestTopPodsInNamespaces(t *testing.T) {
	t.Parallel()
	p := &namespaceMetrics{}
	h := testAPIHandler(t)
	h.metricsProvider = p
	var asked []string
	for i := range 20 {
		asked = append(asked, fmt.Sprintf("team-%02d", i))
	}
	asked = append(asked, "kube-system", "broken")
	rec := httptest.NewRecorder()
	h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?limit=5000&namespaces="+strings.Join(asked, ","), nil))
	requireStatus(t, rec, http.StatusOK)
	var got topPodsAnswer
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Data) != 20 || !slices.Equal(got.Meta.Refused, []string{"kube-system"}) || !slices.Equal(got.Meta.Failed, []string{"broken"}) {
		t.Errorf("%d pods, refused %v, failed %v; want 20, [kube-system], [broken]", len(got.Data), got.Meta.Refused, got.Meta.Failed)
	}
	// Across the cluster first, refused, then each namespace once.
	if len(p.asked) == 0 || p.asked[0] != "" {
		t.Fatalf("asked %q, want the cluster first", p.asked)
	}
	rest := slices.Clone(p.asked[1:])
	slices.Sort(rest)
	want := slices.Clone(asked)
	slices.Sort(want)
	if !slices.Equal(rest, want) {
		t.Errorf("asked %v, want each namespace once", p.asked)
	}
	if most := p.most.Load(); most > namespaceListsAtOnce {
		t.Errorf("%d namespaces at once, want at most %d", most, namespaceListsAtOnce)
	}
}

func TestTopPodsInNamespacesIsBounded(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.metricsProvider = &namespaceMetrics{}
	var asked []string
	for i := range maxAllowedNamespaces + 1 {
		asked = append(asked, fmt.Sprintf("ns-%03d", i))
	}
	for _, q := range []string{strings.Join(asked, ","), "ok,Not_Valid"} {
		rec := httptest.NewRecorder()
		h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespaces="+q, nil))
		requireStatus(t, rec, http.StatusBadRequest)
	}
}

// Every namespace failing otherwise is the failed query it is.
func TestTopPodsInNamespacesAllFailed(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.metricsProvider = &namespaceMetrics{}
	rec := httptest.NewRecorder()
	h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespaces=broken", nil))
	requireStatus(t, rec, http.StatusBadGateway)
}

// An admin who set allowed namespaces to narrow the lists reads usage once,
// kept to the namespaces asked for, not once across the cluster and then
// once per allowed namespace each poll (four PromQL queries each with
// Prometheus).
func TestTopPodsInNamespacesReadsOnceWhereTheClusterMayBeRead(t *testing.T) {
	t.Parallel()
	for _, source := range []string{"prometheus", "metrics-server"} {
		p := &namespaceMetrics{wide: true, source: source}
		h := testAPIHandler(t)
		h.metricsProvider = p
		rec := httptest.NewRecorder()
		h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespaces=team-00,team-01,team-02", nil))
		requireStatus(t, rec, http.StatusOK)
		var got topPodsAnswer
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(p.asked, []string{""}) {
			t.Errorf("%s: asked %q, want one read across the cluster", source, p.asked)
		}
		if len(got.Data) != 2 || len(got.Meta.Refused) != 0 {
			t.Errorf("%s: %+v, want team-00's and team-01's pods, kube-system's left out", source, got)
		}
	}
}

// A limited user's refusal across the cluster is remembered for a while:
// each poll would ask it again first.
func TestTopPodsInNamespacesRemembersTheClustersRefusal(t *testing.T) {
	t.Parallel()
	p := &namespaceMetrics{}
	h := testAPIHandler(t)
	h.metricsProvider = p
	for range 2 {
		rec := httptest.NewRecorder()
		h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespaces=team-00,team-01", nil))
		requireStatus(t, rec, http.StatusOK)
	}
	if n := slices.Index(p.asked[1:], ""); n >= 0 || len(p.asked) != 5 {
		t.Errorf("asked %q, want the cluster once, then the two namespaces twice", p.asked)
	}
}

// An expired token made every namespace "refused", a 200 with nothing,
// and the web then asked none of them for five minutes.
func TestTopPodsInNamespacesTellsA401FromARefusal(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.metricsProvider = &namespaceMetrics{}
	rec := httptest.NewRecorder()
	h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespaces=expired,team-00", nil))
	requireStatus(t, rec, http.StatusOK)
	var got topPodsAnswer
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Meta.Refused) != 0 || !slices.Equal(got.Meta.Failed, []string{"expired"}) {
		t.Errorf("refused %v, failed %v; want expired failed, not refused", got.Meta.Refused, got.Meta.Failed)
	}
}

// metrics-server down for a limited user: the API server refuses kube-system
// before it asks metrics-server, and the rest fail. Nothing was read, and
// not only for want of permission: the error, as across the cluster.
func TestTopPodsInNamespacesAnswersTheErrorWhenNothingWasRead(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.metricsProvider = &namespaceMetrics{}
	rec := httptest.NewRecorder()
	h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespaces=kube-system,broken", nil))
	requireStatus(t, rec, http.StatusBadGateway)
}
